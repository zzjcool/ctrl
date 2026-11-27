import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { READ_ONLY_WINDOW_CHARS, checkDelegateDeclaration, delegateWorkKind } from "../../src/jobs/write-guard.ts"

interface DelegateHistoryEntry {
  id: string
  head: string
}

interface DelegateHistory {
  source: string
  windowChars: number
  entries: DelegateHistoryEntry[]
}

interface GateBaseline {
  source: string
  windowChars: number
  historySha256: string
  admitted: string[]
}

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")

const historyPath = path.join(fixtures, "delegate-history.json")

const history = JSON.parse(readFileSync(historyPath, "utf8")) as DelegateHistory

const baseline = JSON.parse(
  readFileSync(path.join(fixtures, "delegate-gate-baseline.json"), "utf8"),
) as GateBaseline

const admittedBefore = new Set(baseline.admitted)

const LEGACY_HEAD_300 = /只读|纯只读|不要修改|绝不修改|不改任何|read-only/i

const DECLARED_READ_ONLY =
  /只读|read[-\s]?only|readonly|不(?:要|许|准|得|会|应)?(?:再)?(?:改|写|动|改动|修改|编辑)(?:任何)?(?:文件|代码|源码|源文件|仓库文件|东西|内容)|(?:(?:不要|绝不|禁止|不许|不准|不得|不能)(?:再)?修改)|do\s+not\s+(?:modify|edit|write|change)|don['’]t\s+(?:modify|edit|write|change)|no\s+(?:file\s+)?(?:edits?|writes?|changes?)|never\s+(?:modify|edit|write|change)/i

function refusalReason(task: string): string {
  const result = checkDelegateDeclaration(task)
  if (result.ok) assert.fail(`expected a refusal for: ${task}`)
  return result.reason
}

test("只读 at the start of a task is enough to be admitted", () => {
  assert.deepEqual(checkDelegateDeclaration("只读调查：量一下 390 宽度下正文的字号"), {
    ok: true,
    kind: "read-only",
  })
})

test("the historical top case 不要修改任何文件 is admitted", () => {
  assert.deepEqual(
    checkDelegateDeclaration("**只读调查，60 秒。绝不修改任何文件、不 git 写、不 restart。**"),
    { ok: true, kind: "read-only" },
  )
})

test("a task with no declaration is refused with all three routes in the reason", () => {
  const reason = refusalReason("在 src 目录下统计所有 .ts 文件的数量，只输出这个数字")
  assert.match(reason, /只读/)
  assert.match(reason, /手工合并/)
  assert.match(reason, /self_edit/)
})

test("an empty or whitespace-only task is refused", () => {
  assert.equal(checkDelegateDeclaration("").ok, false)
  assert.equal(checkDelegateDeclaration("   \n\t ").ok, false)
})

test("each required declaration is admitted", () => {
  const declarations = [
    "只读",
    "不要修改",
    "绝不修改",
    "禁止修改",
    "不改任何文件",
    "不写文件",
    "read-only",
    "readonly",
    "do not modify",
    "don't modify",
    "no file edits",
    "no writes",
  ]
  for (const declaration of declarations) {
    assert.equal(checkDelegateDeclaration(`${declaration}：check the job list`).ok, true, declaration)
  }
})

test("the read-only declaration is an opening rule: just inside the window passes, just outside refuses", () => {
  assert.equal(READ_ONLY_WINDOW_CHARS, 400)
  const inside = `${"a".repeat(READ_ONLY_WINDOW_CHARS - 2)}只读`
  const outside = `${"a".repeat(READ_ONLY_WINDOW_CHARS)}只读`
  assert.equal(inside.length, READ_ONLY_WINDOW_CHARS)
  assert.equal(checkDelegateDeclaration(inside).ok, true)
  assert.equal(checkDelegateDeclaration(outside).ok, false)
  assert.equal(checkDelegateDeclaration(outside).kind, "rejected")
})

test("a declaration deep inside the body does not count as an opening declaration", () => {
  const late = `${"a".repeat(2_000)}只读`
  assert.equal(checkDelegateDeclaration(late).ok, false)
  const early = `${"a".repeat(300)}只读`
  assert.equal(checkDelegateDeclaration(early).ok, true)
})

test("negation is never parsed, so 不是只读 still counts as a declaration", () => {
  assert.deepEqual(checkDelegateDeclaration("不是只读任务，但先把文件列表列出来"), {
    ok: true,
    kind: "read-only",
  })
})

test("the no-modification declarations used by historical smoke and probe tasks are admitted", () => {
  const declarations = [
    "不要改仓库文件、不要 git 写、不要重启服务",
    "不改文件、不 git、不重启",
    "不要改任何东西：只执行 echo 并贴出输出",
    "只做调研，不写代码、不改文件、不重启",
    "不改任何源码，代码一行不改",
  ]
  for (const declaration of declarations) {
    assert.equal(checkDelegateDeclaration(`${declaration}。`).ok, true, declaration)
  }
})

test("a task that opens with 手工合并 is admitted as a manual merge", () => {
  assert.deepEqual(
    checkDelegateDeclaration(
      "手工合并：把 self/20261127-x 用 git merge --no-ff 合进 main，补一条审计记录并回写提案行。",
    ),
    { ok: true, kind: "manual-merge" },
  )
})

test("the other manual-merge declarations, Chinese and English, are admitted", () => {
  const declarations = [
    "手工合并",
    "受保护路径合并",
    "外层人工合并",
    "manual merge",
    "manual  merge",
    "protected-path merge",
    "protected path merge",
    "PROTECTED-PATH MERGE",
  ]
  for (const declaration of declarations) {
    assert.deepEqual(
      checkDelegateDeclaration(`${declaration}: land the proposal on main`),
      { ok: true, kind: "manual-merge" },
      declaration,
    )
  }
})

test("the code-side labels manual-merge and manual_merged are not manual-merge declarations", () => {
  const labels = ["manual-merge", "manual_merged", "manual_merge"]
  for (const label of labels) {
    const result = checkDelegateDeclaration(`把 ${label} 分支的审计日志改一行`)
    assert.equal(result.ok, false, label)
    assert.equal(result.kind, "rejected", label)
  }
})

test("a task that opens with 只读 stays read-only, never a manual merge", () => {
  assert.deepEqual(checkDelegateDeclaration("只读：统计 src 目录下所有 .ts 文件的数量"), {
    ok: true,
    kind: "read-only",
  })
})

test("read-only wins when both classes are declared, so a read-only check of a mergeable proposal is not reclassified", () => {
  assert.deepEqual(
    checkDelegateDeclaration("只读核查分支 self/20261122-055324 是否可安全手工合并，绝不修改任何文件"),
    { ok: true, kind: "read-only" },
  )
  assert.deepEqual(checkDelegateDeclaration("manual merge review only, read-only"), {
    ok: true,
    kind: "read-only",
  })
})

test("a task that mentions git merge without declaring a manual merge is still refused", () => {
  const tasks = [
    "解释 git merge --no-ff 和 rebase 的区别，把结论写在回复里",
    "读一下 git merge 的文档，说明它会不会改写历史",
    "统计仓库里 git merge 出现在多少条任务书里",
  ]
  for (const task of tasks) {
    const result = checkDelegateDeclaration(task)
    assert.equal(result.ok, false, task)
    assert.equal(result.kind, "rejected", task)
    assert.match(refusalReason(task), /手工合并/, task)
  }
})

test("the manual-merge declaration is an opening rule too: just inside the window passes, just outside refuses", () => {
  const inside = `${"a".repeat(READ_ONLY_WINDOW_CHARS - 4)}手工合并`
  const outside = `${"a".repeat(READ_ONLY_WINDOW_CHARS)}手工合并`
  assert.equal(inside.length, READ_ONLY_WINDOW_CHARS)
  assert.equal(checkDelegateDeclaration(inside).kind, "manual-merge")
  assert.equal(checkDelegateDeclaration(outside).ok, false)
  assert.equal(checkDelegateDeclaration(outside).kind, "rejected")
})

test("the snapshot is the 760-task corpus that produced the 592/168 measurement", () => {
  assert.equal(history.windowChars, READ_ONLY_WINDOW_CHARS)
  assert.equal(history.entries.length, 760)
  const legacyAdmitted = history.entries.filter((entry) => LEGACY_HEAD_300.test(entry.head.slice(0, 300)))
  assert.equal(legacyAdmitted.length, 592)
  assert.equal(history.entries.length - legacyAdmitted.length, 168)
})

test("the pre-change baseline froze the 651 tasks the read-only gate admitted", () => {
  assert.equal(baseline.windowChars, READ_ONLY_WINDOW_CHARS)
  assert.equal(baseline.admitted.length, 651)
  assert.match(baseline.source, /before the manual-merge declaration class existed/)
  assert.equal(baseline.historySha256, createHash("sha256").update(readFileSync(historyPath)).digest("hex"))
  const known = new Set(history.entries.map((entry) => entry.id))
  assert.deepEqual(baseline.admitted.filter((id) => !known.has(id)), [])
})

test("no historical delegate task admitted before this change is refused now", () => {
  const regressions = history.entries.filter(
    (entry) => admittedBefore.has(entry.id) && !checkDelegateDeclaration(entry.head).ok,
  )
  assert.deepEqual(regressions.map((entry) => entry.id), [])
})

test("the read-only class admits exactly the pre-change admitted set, task by task", () => {
  const readOnly = history.entries
    .filter((entry) => checkDelegateDeclaration(entry.head).kind === "read-only")
    .map((entry) => entry.id)
  assert.deepEqual([...readOnly].sort(), [...baseline.admitted].sort())
})

test("the manual-merge class adds exactly the one historical task that declares it", () => {
  const added = history.entries.filter(
    (entry) => checkDelegateDeclaration(entry.head).ok && !admittedBefore.has(entry.id),
  )
  assert.deepEqual(
    added.map((entry) => entry.id),
    ["20261126T221940Z-01db34"],
  )
  for (const entry of added) {
    assert.equal(checkDelegateDeclaration(entry.head).kind, "manual-merge", entry.id)
    assert.match(entry.head, /手工合并/, entry.id)
  }
})

test("the shipped gate admits 652 historical delegate tasks and refuses 108", () => {
  const decisions = history.entries.map((entry) => ({ entry, result: checkDelegateDeclaration(entry.head) }))
  const admitted = decisions.filter((decision) => decision.result.ok)
  const refused = decisions.filter((decision) => !decision.result.ok)
  assert.equal(admitted.length, 652)
  assert.equal(refused.length, 108)
  for (const decision of refused) {
    assert.match(refusalReason(decision.entry.head), /self_edit/, decision.entry.id)
  }
})

test("no historical task that declares read-only in its opening is permanently refused", () => {
  const declared = history.entries.filter((entry) => DECLARED_READ_ONLY.test(entry.head))
  assert.equal(declared.length, 651)
  const blocked = declared.filter((entry) => !checkDelegateDeclaration(entry.head).ok)
  assert.deepEqual(blocked.map((entry) => entry.id), [])
})

test("every historical task whose first line opens with 只读 is admitted", () => {
  const opening = history.entries.filter((entry) => /只读/.test(entry.head.split("\n")[0] ?? ""))
  assert.equal(opening.length, 551)
  const blocked = opening.filter((entry) => !checkDelegateDeclaration(entry.head).ok)
  assert.deepEqual(blocked.map((entry) => entry.id), [])
})

test("a task with no declaration is code work, and code work is what needs the gate", () => {
  assert.equal(delegateWorkKind("把 pump 派单改成走 self_edit"), "code")
  assert.equal(delegateWorkKind(""), "code")
  assert.deepEqual(checkDelegateDeclaration("把 pump 派单改成走 self_edit").ok, false)
})

test("a declared read-only or manual merge task is not code work", () => {
  assert.equal(delegateWorkKind("只读：量一下 390 宽度下正文的字号"), "read-only")
  assert.equal(delegateWorkKind("不要修改任何文件，只核一下日志"), "read-only")
  assert.equal(delegateWorkKind("手工合并：核一遍 self/20261128-025053"), "manual-merge")
  assert.equal(delegateWorkKind("manual merge review only"), "manual-merge")
})

test("the work kind of every historical task matches the gate decision", () => {
  const mismatched = history.entries.filter((entry) => {
    const declaration = checkDelegateDeclaration(entry.head)
    const kind = delegateWorkKind(entry.head)
    return declaration.ok ? kind !== declaration.kind : kind !== "code"
  })
  assert.deepEqual(mismatched.map((entry) => entry.id), [])
  const code = history.entries.filter((entry) => delegateWorkKind(entry.head) === "code")
  assert.equal(code.length, 108, "the 108 tasks the gate refuses are exactly the ones that change code")
})
