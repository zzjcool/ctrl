import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  BLOCKED_WHY_LINE_MAX,
  completeFocus,
  focusPromptBlock,
  formatFocusLine,
  getFocus,
  listFocus,
  transitionFocus,
  upsertFocus,
  type FocusItem,
} from "../../src/memory/focus.ts"
import { FOCUS_PROMPT_HEADING, renderFocusPromptBlock, stripFocusPromptBlock } from "../../src/memory/focus-prompt.ts"
import { MAX_FOCUS_CHECKPOINT_LINE, MAX_FOCUS_STAGE_LABEL } from "../../src/memory/focus-types.ts"
import {
  FOCUS_OMISSION_MAX_IDS,
  composePromptTail,
  focusLineId,
  focusOmissionMark,
} from "../../src/memory/prompt-tail.ts"
import {
  FOCUS_LIST_DEFAULT_LIMIT,
  createFocusListTool,
  createFocusSetTool,
  focusSetReply,
} from "../../src/memory/tools.ts"

const CONTEXT = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

const NOW = new Date("2026-03-10T00:00:00.000Z")

function daysBefore(days: number): Date {
  return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000)
}

function rowsOf(output: string): string[] {
  return output.split("\n").filter((line) => line.startsWith("foc-"))
}

test("the focus_set reply tells a new item apart from one that was already there", () => {
  const item: FocusItem = { id: "foc-1", text: "改侧栏", state: "open", updatedAt: NOW.toISOString() }
  assert.equal(focusSetReply(item, "created"), "已新建：[open] foc-1 改侧栏")
  assert.equal(focusSetReply(item, "updated"), "[open] foc-1 改侧栏")
  assert.equal(
    focusSetReply({ ...item, key: "rail-nav" }, "reused-key"),
    "已有同 key 的 focus，没有新建，这一笔没有改动：[open] foc-1 改侧栏；要改它就带上这个 id。",
  )
  assert.equal(
    focusSetReply({ ...item, key: "rail-nav", state: "doing" }, "reused-key", ["state", "evidence"]),
    "已有同 key 的 focus，没有新建，这一笔改了 state、evidence：[doing] foc-1 改侧栏；要改它就带上这个 id。",
    "a hit that moved the row says what it changed",
  )
  assert.equal(
    focusSetReply(item, "reused-name"),
    "已有同名 focus，没有新建，这一笔没有改动：[open] foc-1 改侧栏；要改它就带上这个 id，或者给它一个 key 表明这是另一件事。",
  )
  assert.equal(
    focusSetReply({ ...item, state: "doing" }, "reused-name", ["state"]),
    "已有同名 focus，没有新建，这一笔改了 state：[doing] foc-1 改侧栏；要改它就带上这个 id，或者给它一个 key 表明这是另一件事。",
  )
})

test("focus_set says which fields this call changed, not only that the row was already there", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    const created = await tool.execute({ text: "改侧栏", title: "侧栏收口" }, CONTEXT)
    assert.match(String(created.output), /^已新建：/u, String(created.output))
    const same = await tool.execute({ text: "改侧栏" }, CONTEXT)
    assert.match(String(same.output), /没有新建，这一笔没有改动/u, String(same.output))
    const moved = await tool.execute({ text: "改侧栏", state: "review", evidence: ["npm test 全绿"] }, CONTEXT)
    assert.match(String(moved.output), /没有新建，这一笔改了 state、evidence/u, String(moved.output))
    assert.match(String(moved.output), /\[review\]/u, String(moved.output))
    const row = listFocus(db, { limit: "all" })[0]
    assert.equal(row?.state, "review", "the receipt describes the row it wrote")
    assert.deepEqual(row?.evidence, ["npm test 全绿"])
  } finally {
    db.close()
  }
})

test("focus_set offers key as the way to name one piece of work and reserves id for updates", () => {
  const tool = createFocusSetTool({ db: undefined })
  const properties = (tool.parameters as { properties: Record<string, { description?: string }> }).properties
  assert.ok("key" in properties, "the schema offers key")
  assert.match(properties.key?.description ?? "", /the same key means the same item/u)
  assert.match(properties.key?.description ?? "", /instead of opening a second one/u)
  assert.match(properties.id?.description ?? "", /call focus_set without an id/u, "id is announced as the update handle")
  assert.equal(/Id of an existing item to update\.$/u.test(properties.id?.description ?? ""), false)
  assert.match(tool.description, /says whether it opened a new item, reused the row your key named/u)
})

test("focus_set carries the key through to the stored row", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = await createFocusSetTool({ db }).execute({ text: "改侧栏导航", title: "侧栏导航", key: "Rail Nav" }, CONTEXT)
    const id = /\[open\] (\S+)/.exec(String(created.output))?.[1] as string
    assert.ok(id, String(created.output))
    assert.equal(getFocus(db, id)?.key, "rail-nav", "the key lands as the slug the rest of the code compares")
  } finally {
    db.close()
  }
})

test("a prompt line carries the key after the id", () => {
  const keyed: FocusItem = {
    id: "foc-k",
    text: "改侧栏",
    state: "doing",
    updatedAt: daysBefore(0).toISOString(),
    evidence: [],
    key: "rail-nav",
  }
  assert.equal(formatFocusLine(keyed, NOW), "- [doing] foc-k key=rail-nav 改侧栏（0-1d, no evidence）")
  const plain: FocusItem = { ...keyed, key: undefined }
  assert.equal(formatFocusLine(plain, NOW), "- [doing] foc-k 改侧栏（0-1d, no evidence）")
  const stale: FocusItem = { ...keyed, state: "open", updatedAt: daysBefore(5).toISOString() }
  assert.equal(
    formatFocusLine(stale, NOW),
    "- [stale 4-7d] open foc-k key=rail-nav 改侧栏（4-7d, no evidence）",
    "the key sits between the id and the text on a stale row too",
  )
})

test("a blocked prompt line carries why, squeezed to one line and capped", () => {
  const blocked: FocusItem = {
    id: "foc-b",
    text: "发版",
    state: "blocked",
    updatedAt: daysBefore(0).toISOString(),
    evidence: [],
    why: "依赖 job  2026 run\n等你确认",
  }
  assert.equal(
    formatFocusLine(blocked, NOW),
    "- [blocked] foc-b 发版（0-1d, no evidence） why=依赖 job 2026 run 等你确认",
    "the why reaches the prompt as a single line",
  )
  assert.equal(BLOCKED_WHY_LINE_MAX, 40, "the why is clipped at 40 characters, so the row count wins over the field")
  const long: FocusItem = { ...blocked, why: "等".repeat(BLOCKED_WHY_LINE_MAX + 20) }
  assert.ok(
    formatFocusLine(long, NOW).endsWith(` why=${"等".repeat(BLOCKED_WHY_LINE_MAX)}…`),
    formatFocusLine(long, NOW),
  )
  assert.equal(
    focusLineId(formatFocusLine(long, NOW)),
    "foc-b",
    "a clipped why still reads back as one focus row, so the omission line can name it",
  )
  const quiet: FocusItem = { ...blocked, why: undefined }
  assert.equal(formatFocusLine(quiet, NOW).includes("why="), false, "a blocked row with no why adds nothing")
  const working: FocusItem = { ...blocked, state: "doing" }
  assert.equal(formatFocusLine(working, NOW).includes("why="), false, "only a blocked row names its why")
})

test("the omission line names the ids the tail dropped, five at most", () => {
  assert.equal(focusOmissionMark(3, ["foc-a", "foc-b", "foc-c"]), "…(3 more focus items omitted: foc-a, foc-b, foc-c)")
  assert.equal(
    focusOmissionMark(9, ["a1", "a2", "a3", "a4", "a5", "a6"]),
    "…(9 more focus items omitted: a1, a2, a3, a4, a5, …)",
  )
  assert.equal(focusOmissionMark(2), "…(2 more focus items omitted)")
  assert.equal(FOCUS_OMISSION_MAX_IDS, 5)
  assert.equal(focusLineId("- [doing] foc-abc 写 README（0-1d, no evidence）"), "foc-abc")
  assert.equal(focusLineId("- [stale 4-7d] open foc-abc 收尾（4-7d, no evidence）"), "foc-abc")
})

test("a trimmed focus block still reverses to the words the person said", () => {
  const lines = Array.from({ length: 6 }, (_, index) => `- [doing] foc-${index} 第 ${index} 件事（0-1d, no evidence）`)
  const block = renderFocusPromptBlock(lines)
  const tail = composePromptTail([block], block.length - 120)
  const kept = tail.split("\n").filter((line) => line.startsWith("- ["))
  const dropped = lines.filter((line) => !kept.includes(line))
  assert.ok(dropped.length > 0, tail)
  assert.ok(dropped.length <= FOCUS_OMISSION_MAX_IDS, `the fixture drops ${dropped.length} rows: ${tail}`)
  const mark = tail.split("\n").at(-1) ?? ""
  assert.match(mark, new RegExp(`^…\\(${dropped.length} more focus items omitted: `, "u"), mark)
  for (const line of dropped) {
    assert.ok(mark.includes(focusLineId(line) as string), `the mark names ${focusLineId(line)}: ${mark}`)
  }
  assert.equal(stripFocusPromptBlock(`问题\n\n${tail}`), "问题", "the new omission line still reads as a focus block")
  assert.equal(stripFocusPromptBlock(tail), "")
  assert.ok(tail.includes(FOCUS_PROMPT_HEADING))
})

test("focus_list answers with the rows, the why and what each one waits on", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const settled = upsertFocus(db, { text: "已经做完的", state: "open", now: daysBefore(6) })
    completeFocus(db, settled.id, NOW)
    const doing = upsertFocus(db, {
      text: "改侧栏",
      state: "doing",
      key: "rail-nav",
      accept: "侧栏单层",
      now: daysBefore(2),
    })
    const blocked = transitionFocus(db, {
      id: "foc-blocked",
      text: "发版",
      state: "blocked",
      why: "等 job 跑完",
      blockedBy: [
        { kind: "focus", id: settled.id },
        { kind: "user", note: "要不要 force push" },
      ],
      now: NOW,
    })
    const tool = createFocusListTool({ db, now: () => NOW })

    const page = String((await tool.execute({}, CONTEXT)).output)
    const rows = rowsOf(page)
    assert.equal(rows.length, 2, page)
    assert.equal(
      rows[0],
      `${doing.id} key=rail-nav state=doing 改侧栏 age=2d accept=侧栏单层`,
      "the line carries id, key, state, text, age and accept",
    )
    assert.equal(
      rows[1],
      `${blocked.id} state=blocked 发版 age=0d why=等 job 跑完 ` +
        `blocked_by=focus:${settled.id} met=true state=done；user:要不要 force push met=false 要不要 force push`,
      "blocked_by spells out each ref with its kind, id, met and detail",
    )
    assert.equal(page.includes("已经做完的"), false, "a settled row stays out of the default page")

    const done = String((await tool.execute({ state: "done" }, CONTEXT)).output)
    assert.deepEqual(rowsOf(done), [`${settled.id} state=done 已经做完的 age=0d`], done)

    const keyed = String((await tool.execute({ key: "Rail Nav" }, CONTEXT)).output)
    assert.deepEqual(rowsOf(keyed), [rows[0]], "the key narrows to the one piece of work")
  } finally {
    db.close()
  }
})

test("focus_list caps the page and says how many rows it held back", async () => {
  const db = openMemoryDb(":memory:")
  try {
    for (let index = 0; index < 25; index += 1) upsertFocus(db, { text: `第 ${index} 条`, state: "open" })
    const tool = createFocusListTool({ db })
    const page = String((await tool.execute({}, CONTEXT)).output)
    assert.equal(rowsOf(page).length, FOCUS_LIST_DEFAULT_LIMIT)
    assert.match(page, /…\(5 more focus items held back: narrow with state or key, or raise limit\)/u)
    assert.equal(rowsOf(String((await tool.execute({ limit: 999 }, CONTEXT)).output)).length, 25, "50 is the ceiling")
    assert.equal(rowsOf(String((await tool.execute({ limit: 2 }, CONTEXT)).output)).length, 2)
  } finally {
    db.close()
  }
})

test("focus_list refuses a state it does not know and survives a closed database", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusListTool({ db })
    assert.match(String((await tool.execute({ state: "sleeping" }, CONTEXT)).output), /unknown state "sleeping"/u)
    assert.match(String((await tool.execute({}, CONTEXT)).output), /nothing on the list/u)
    const closed = createFocusListTool({ db: undefined })
    assert.match(String((await closed.execute({}, CONTEXT)).output), /focus_list is unavailable/u)
  } finally {
    db.close()
  }
})

const FIVE_STAGES = [
  { id: "read", title: "读现状" },
  { id: "collect", title: "收集证据" },
  { id: "fix", title: "改代码" },
  { id: "verify", title: "跑验证" },
  { id: "report", title: "写结论" },
]

test("a staged line names the stage it is on and where to pick up, and a row without a plan reads as before", () => {
  const staged: FocusItem = {
    id: "foc-s",
    text: "改侧栏",
    state: "doing",
    updatedAt: NOW.toISOString(),
    evidence: [],
    plan: [
      { id: "read", title: "读现状" },
      { id: "collect", title: "收集证据" },
      { id: "fix", title: "改代码" },
    ],
    stage: "collect",
    checkpoint: "下一步跑 npm test",
  }
  assert.equal(
    formatFocusLine(staged, NOW),
    "- [doing] foc-s 改侧栏（0-1d, no evidence） stage=2/3 收集证据 next=下一步跑 npm test",
    "the stage rides at the end of the line with the count in front of its title",
  )
  const plain: FocusItem = { ...staged, plan: undefined, stage: undefined, checkpoint: undefined }
  assert.equal(
    formatFocusLine(plain, NOW),
    "- [doing] foc-s 改侧栏（0-1d, no evidence）",
    "a row with no plan costs exactly what it always did",
  )
  const long = formatFocusLine({ ...staged, checkpoint: "断".repeat(200) }, NOW)
  assert.ok(long.endsWith(`next=${"断".repeat(MAX_FOCUS_CHECKPOINT_LINE)}…`), long)
  const ceiling = " stage=8/8 ".length + MAX_FOCUS_STAGE_LABEL + 1 + " next=".length + MAX_FOCUS_CHECKPOINT_LINE + 1
  assert.ok(
    long.length - formatFocusLine(plain, NOW).length <= ceiling,
    `the progress fields may cost at most ${ceiling} characters, which keeps the row count: ${long}`,
  )
  const longTitle = formatFocusLine(
    {
      ...staged,
      plan: [...FIVE_STAGES, { id: "handoff", title: "交接".repeat(30) }],
      stage: "handoff",
    },
    NOW,
  )
  assert.match(longTitle, new RegExp(` stage=6/6 .{${MAX_FOCUS_STAGE_LABEL}}…`, "u"), longTitle)
})

test("focus_list carries the same stage and next step the prompt line carries", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = upsertFocus(db, {
      text: "分阶段推进",
      plan: FIVE_STAGES,
      stage: "collect",
      checkpoint: "跑测试",
      now: NOW,
    })
    const tool = createFocusListTool({ db, now: () => NOW })
    const page = String((await tool.execute({}, CONTEXT)).output)
    assert.equal(rowsOf(page)[0], `${item.id} state=open 分阶段推进 age=0d stage=2/5 收集证据 next=跑测试`)
  } finally {
    db.close()
  }
})

test("a five stage focus reads its next step out of the prompt block alone", () => {
  const db = openMemoryDb(":memory:")
  try {
    const opened = upsertFocus(db, { text: "给 focus 加进度", accept: "测试全绿", plan: FIVE_STAGES, stage: "read", now: NOW })
    transitionFocus(db, { id: opened.id, stage: "collect", checkpoint: "先跑 tests/unit/focus-visible.test.ts" })
    const block = focusPromptBlock(db, { now: NOW })
    assert.match(block, /stage=2\/5 收集证据/u)
    assert.match(block, /next=先跑 tests\/unit\/focus-visible\.test\.ts/u)
    assert.equal(getFocus(db, opened.id)?.stage, "collect")
  } finally {
    db.close()
  }
})
