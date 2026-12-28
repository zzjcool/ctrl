import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { pruneTimeline } from "../../src/web/public/timeline-window.js"
import { appSources, moduleText, webModuleSource } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const arrivalSource = webModuleSource("arrival.js")
const timelineWindowJs = readFileSync(path.join(repoRoot, "src/web/public/timeline-window.js"), "utf8")

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const open = appJs.indexOf("{", at)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(at, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

const appendEventsSource = [
  webModuleSource("timeline-order.js"),
  functionSource("appendEvents"),
  functionSource("timelineRowsOf"),
  functionSource("timelineIsSep"),
  functionSource("timelineRowKey"),
  functionSource("timelineSeqOf"),
  functionSource("timelineStreamAnchor"),
  functionSource("timelineAppendNode"),
  functionSource("lastTimelineDay"),
  functionSource("rebuildTimelineSeparators"),
  functionSource("placeTimelineRow"),
  functionSource("insertTimelineRow"),
].join("\n\n")

interface Classes {
  contains: (name: string) => boolean
  add: (name: string) => void
  remove: (name: string) => void
}

interface FakeNode {
  tag: string
  className: string
  dataset: Record<string, string>
  textContent: string
  title: string
  children: FakeNode[]
  parent: FakeNode | null
  fragment: boolean
  classList: Classes
  appendChild: (node: FakeNode) => FakeNode
  insertBefore: (node: FakeNode, anchor: FakeNode | null) => FakeNode
  remove: () => void
  readonly parentNode: FakeNode | null
  readonly lastElementChild: FakeNode | null
  readonly nextElementSibling: FakeNode | null
}

function fake(tag: string): FakeNode {
  const node = {
    tag,
    className: "",
    dataset: {} as Record<string, string>,
    textContent: "",
    title: "",
    children: [] as FakeNode[],
    parent: null as FakeNode | null,
    fragment: false,
    classList: {
      contains: (name: string) => node.className.split(/\s+/).filter(Boolean).includes(name),
      add: (name: string) => {
        if (node.classList.contains(name)) return
        node.className = [node.className, name].filter(Boolean).join(" ")
      },
      remove: (name: string) => {
        node.className = node.className
          .split(/\s+/)
          .filter((item) => item && item !== name)
          .join(" ")
      },
    },
    appendChild(child: FakeNode): FakeNode {
      if (child.fragment) {
        for (const item of child.children.splice(0)) {
          item.remove()
          item.parent = node
          node.children.push(item)
        }
        return child
      }
      child.remove()
      child.parent = node
      node.children.push(child)
      return child
    },
    insertBefore(child: FakeNode, anchor: FakeNode | null): FakeNode {
      if (anchor !== null && anchor.parent === node) {
        child.remove()
        child.parent = node
        node.children.splice(node.children.indexOf(anchor), 0, child)
        return child
      }
      return node.appendChild(child)
    },
    remove(): void {
      const parent = node.parent
      if (parent === null) return
      const at = parent.children.indexOf(node)
      if (at >= 0) parent.children.splice(at, 1)
      node.parent = null
    },
    get parentNode(): FakeNode | null {
      return node.parent
    },
    get lastElementChild(): FakeNode | null {
      return node.children[node.children.length - 1] ?? null
    },
    get nextElementSibling(): FakeNode | null {
      const parent = node.parent
      if (parent === null) return null
      const at = parent.children.indexOf(node)
      return at < 0 ? null : (parent.children[at + 1] ?? null)
    },
  } as FakeNode
  return node
}

type Row = {
  seq?: number | undefined
  date: string
  day: string
  el: FakeNode
  callIds?: string[]
}

type Entry = { text: string; clientMessageId?: string; record: Row; sep: FakeNode | null; timer: number; unconfirmed: boolean }

type Event = { seq?: number; type?: string; data?: { text?: string; clientMessageId?: string } }

interface Ui {
  node: FakeNode
  host: FakeNode
  state: {
    rows: Row[]
    pendingEl: FakeNode | null
    partialEl: { row: FakeNode } | null
    optimisticRows: Entry[]
  }
  insert: (text: string, clientMessageId?: string) => Entry | null
  drop: (entry: Entry | null) => boolean
  append: (events: Event[]) => void
  claim: (event: Event, record: Row) => boolean
  pillRowCount: () => number
  builtTexts: string[]
  classes: () => string[]
  elapse: (ms: number) => void
  queued: () => number
}

function ui(): Ui {
  const rows = fake("div")
  const composerBox = fake("div")
  const state = {
    rows: [] as Row[],
    pendingEl: null as FakeNode | null,
    partialEl: null as { row: FakeNode } | null,
    optimisticRows: [] as Entry[],
  }
  const els = { rows, composerBox, jumpPill: null, jumpPillCount: null }
  const timers = new Map<number, { at: number; handler: () => void }>()
  let clock = 0
  let nextTimer = 1
  const fakeWindow = {
    setTimeout: (handler: () => void, ms: number) => {
      const id = nextTimer
      nextTimer += 1
      timers.set(id, { at: clock + ms, handler })
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
  }
  const document = {
    createDocumentFragment: () => {
      const node = fake("#fragment")
      node.fragment = true
      return node
    },
  }
  const builtTexts: string[] = []
  const buildRow = (event: Event): Row => {
    const text = String(event.data?.text ?? "")
    builtTexts.push(text)
    const node = fake("div")
    node.className = "row row-user"
    node.dataset.type = "user_message"
    node.dataset.text = text
    return { seq: undefined, date: "2026-11-21", day: "2026-11-21", el: node }
  }
  const separator = (date: string, day: string) => {
    const node = fake("div")
    node.className = "sep"
    node.dataset.sep = day
    node.dataset.date = date
    return node
  }
  const recordOf = (event: Event): Row | null => {
    const text = String(event.data?.text ?? "")
    const node = fake("div")
    node.className = text.startsWith("[ctrl]") ? "row row-system" : "row row-user"
    node.dataset.type = String(event.type ?? "")
    node.dataset.text = text
    node.dataset.seq = String(event.seq ?? "")
    return { seq: event.seq, date: "2026-11-21", day: "2026-11-21", el: node }
  }
  const body = [
    functionSource("optimisticUserRows"), functionSource("optimisticText"),
    functionSource("insertOptimisticUser"),
    functionSource("dropOptimisticUser"),
    functionSource("claimOptimisticUser"),
    appendEventsSource,
    functionSource("pillRowCount"),
    `${functionSource("markUnconfirmedUser")}\n${arrivalSource}\nconst partialHold = { text: () => "" }\nreturn { insertOptimisticUser, dropOptimisticUser, claimOptimisticUser, appendEvents, pillRowCount }`,
  ].join("\n\n")
  const build = new Function(
    "state",
    "els",
    "window",
    "document",
    "buildRow",
    "separator",
    "recordOf",
    "noteCursors",
    "clearPartial",
    "invalidatePillAnchor",
    "updateJumpPill",
    "scheduleTaskMeasure",
    "scheduleStickToBottom",
    "OPTIMISTIC_USER_TTL_MS",
    body,
  ) as (
    state: unknown,
    els: unknown,
    window: unknown,
    document: unknown,
    buildRow: unknown,
    separator: unknown,
    recordOf: unknown,
    noteCursors: unknown,
    clearPartial: unknown,
    invalidatePillAnchor: unknown,
    updateJumpPill: unknown,
    scheduleTaskMeasure: unknown,
    scheduleStickToBottom: unknown,
    ttl: number,
  ) => {
    insertOptimisticUser: (text: string, clientMessageId?: string) => Entry | null
    dropOptimisticUser: (entry: Entry | null) => boolean
    claimOptimisticUser: (event: Event, record: Row) => boolean
    appendEvents: (events: Event[]) => void
    pillRowCount: () => number
  }
  const api = build(
    state,
    els,
    fakeWindow,
    document,
    buildRow,
    separator,
    recordOf,
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    60_000,
  )
  return {
    node: rows,
    host: composerBox,
    state,
    insert: api.insertOptimisticUser,
    drop: api.dropOptimisticUser,
    append: api.appendEvents,
    claim: api.claimOptimisticUser,
    pillRowCount: api.pillRowCount,
    builtTexts,
    classes: () => rows.children.map((node) => node.className),
    queued: () => state.optimisticRows.length,
    elapse: (ms: number) => {
      const target = clock + ms
      for (;;) {
        let due: [number, { at: number; handler: () => void }] | null = null
        for (const item of timers) {
          if (item[1].at > target) continue
          if (due === null || item[1].at < due[1].at) due = item
        }
        if (due === null) break
        timers.delete(due[0])
        clock = due[1].at
        due[1].handler()
      }
      clock = target
    },
  }
}

test("a sent message is already on the timeline before the server copy exists", () => {
  const page = ui()
  const entry = page.insert("把这句话先画出来")

  assert.ok(entry, "a send has to hand back the optimistic entry so the caller can roll it back")
  assert.deepEqual(page.builtTexts, ["把这句话先画出来"], "the optimistic row is built from the text that was just sent")
  assert.deepEqual(
    page.classes(),
    ["sep", "row row-user row-optimistic"],
    "the sent line is in the timeline, marked as not yet confirmed, before any event arrives",
  )
  assert.equal(page.state.rows.length, 1, "the optimistic row is part of the timeline model, not just the DOM")
  assert.equal(page.queued(), 1)
})

test("the server copy replaces the optimistic row instead of adding a second one", () => {
  const page = ui()
  page.insert("只留一条")
  const drawn = page.node.children[1]
  page.append([{ seq: 7, type: "user_message", data: { text: "只留一条" } }])

  assert.equal(page.node.children[1], drawn, "the confirmed copy keeps the drawn row node, so row-in is never replayed")
  assert.deepEqual(page.classes(), ["sep", "row row-user"], "one sent line stays one line once the log carries it")
  assert.equal(page.node.children[1]?.dataset.seq, "7", "the row left in place is the confirmed one")
  assert.equal(page.queued(), 0, "a reconciled entry may not stay queued and wait to eat a later message")
  assert.equal(page.state.rows.length, 1)
  assert.equal(page.state.rows[0]?.seq, 7)
})

test("a system line whose type is also user_message never eats an optimistic row", () => {
  const page = ui()
  page.insert("普通消息")
  page.append([{ seq: 8, type: "user_message", data: { text: "[ctrl] 系统行" } }])

  assert.deepEqual(page.classes(), ["sep", "row row-user row-optimistic", "row row-system"], "the ctrl line renders as its own row")
  assert.equal(page.queued(), 1, "a different text leaves the entry queued for the copy that is still coming")

  const systemRow = fake("div")
  systemRow.className = "row row-system"
  systemRow.dataset.type = "user_message"
  assert.equal(
    page.claim({ seq: 9, type: "user_message", data: { text: "普通消息" } }, { seq: 9, date: "2026-11-21", day: "2026-11-21", el: systemRow }),
    false,
    "a row whose class says system may not claim the sent line, because dataset.type alone is user_message for both",
  )
  assert.equal(page.queued(), 1, "the entry survives a row that is not a user row")
})

test("identical texts are reconciled oldest first, never by scanning the whole timeline", () => {
  const page = ui()
  page.insert("同一句")
  page.insert("同一句")
  assert.equal(page.queued(), 2)

  page.append([{ seq: 11, type: "user_message", data: { text: "同一句" } }])
  assert.equal(page.queued(), 1)
  assert.deepEqual(
    page.classes(),
    ["sep", "row row-user", "row row-user row-optimistic"],
    "the first copy is confirmed first, because the log appends in the order the server wrote it",
  )
  assert.equal(page.node.children[1]?.dataset.seq, "11")

  page.append([{ seq: 12, type: "user_message", data: { text: "同一句" } }])
  assert.equal(page.queued(), 0)
  assert.deepEqual(page.classes(), ["sep", "row row-user", "row row-user"])
  assert.equal(page.node.children[2]?.dataset.seq, "12")
})

test("the optimistic row lands where the answer will land, never under the running line", () => {
  const page = ui()
  const pending = fake("div")
  pending.className = "row row-pending"
  page.host.appendChild(pending)
  page.state.pendingEl = pending

  page.insert("先画我")

  assert.deepEqual(page.classes(), ["sep", "row row-user row-optimistic"], "the timeline holds the unconfirmed row")
  assert.equal(pending.parentNode, page.host, "the running line keeps floating outside it")
  assert.equal(page.pillRowCount(), 0, "an unconfirmed row is not one of the N new messages the pill counts")
})

test("the unconfirmed mark is styled on the row, not only in its title", () => {
  assert.match(moduleText("styles.css"), /\.row-optimistic\[data-unconfirmed="true"\]/, "an unconfirmed row must look unconfirmed at a glance; a hover title reads as a stall")
})

test("a send that never comes back stays on screen as unconfirmed instead of vanishing", () => {
  const page = ui()
  page.insert("发丢了")
  page.elapse(60_000)

  assert.deepEqual(
    page.classes(),
    ["sep", "row row-user row-optimistic"],
    "nothing redraws the timeline wholesale, so a timeout may not take the line away without a word",
  )
  assert.equal(page.node.children[1]?.dataset.unconfirmed, "true", "the row carries the state a later pass reads")
  assert.match(page.node.children[1]?.title ?? "", /未确认/, "the row says what happened when the reader stops on it")
  assert.equal(page.queued(), 1, "the entry stays queued so a late copy can still take the row over")
  assert.equal(page.state.rows.length, 1)
})

test("a late copy clears the unconfirmed mark instead of leaving a second row", () => {
  const page = ui()
  page.insert("迟到的确认")
  page.elapse(60_000)
  page.append([{ seq: 42, type: "user_message", data: { text: "迟到的确认" } }])

  assert.deepEqual(page.classes(), ["sep", "row row-user"], "the server copy takes the stale row's place")
  assert.equal(page.node.children[1]?.dataset.unconfirmed, undefined, "a confirmed row carries no unconfirmed state")
  assert.equal(page.queued(), 0)
  assert.equal(page.state.rows.length, 1)
})

test("a stale row leaves once the log proves its copy never came", () => {
  const page = ui()
  page.insert("发丢了")
  page.elapse(60_000)
  page.append([{ seq: 41, type: "user_message", data: { text: "后来这条" } }])

  assert.deepEqual(page.classes(), ["sep", "row row-user"], "a confirmed row behind it means the log moved past it, so the stale line goes")
  assert.equal(page.node.children[1]?.dataset.seq, "41")
  assert.equal(page.queued(), 0)
  assert.equal(page.state.rows.length, 1)
})

test("a rolled back send takes its row with it and keeps the queue clean", () => {
  const page = ui()
  const entry = page.insert("被 409 挡下")
  assert.equal(page.drop(entry), true)

  assert.deepEqual(page.classes(), [], "a message the server refused is not in the log, so it may not stay on screen")
  assert.equal(page.queued(), 0)
  assert.equal(page.drop(entry), false, "dropping twice is a no-op rather than a second splice")
  assert.equal(page.drop(null), false)
})

test("a copy that arrives after the drawn row is gone is still appended once", () => {
  const page = ui()
  const entry = page.insert("迟到的确认")
  assert.ok(entry)
  entry.record.el.remove()

  page.append([{ seq: 21, type: "user_message", data: { text: "迟到的确认" } }])

  assert.deepEqual(page.classes(), ["sep", "row row-user"], "the log stays the only source of truth when the drawn row is no longer on screen")
  assert.equal(page.node.children[1]?.dataset.seq, "21")
  assert.equal(page.state.rows.length, 1, "the stale model row is dropped instead of leaving a second copy behind")
  assert.equal(page.queued(), 0)
})

test("dropping an unconfirmed row keeps the day header that still heads the rows after it", () => {
  const page = ui()
  const entry = page.insert("孤零零")
  page.append([{ seq: 31, type: "assistant_message", data: { text: "在" } }])
  assert.equal(page.drop(entry), true)

  assert.deepEqual(page.classes(), ["sep", "row row-user"], "the header belongs to the day, not to the row that happened to open it")
  assert.equal(page.state.rows.length, 1)
})

test("a trimmed server copy claims the optimistic row even when the draft had surrounding whitespace", () => {
  const page = ui()
  const entry = page.insert("\n代码块那么这一块是干嘛的\n", "web-1")
  assert.ok(entry)
  assert.deepEqual(page.builtTexts, ["代码块那么这一块是干嘛的"], "the optimistic row carries the same trimmed text the server stores")
  page.append([{ seq: 51, type: "user_message", data: { text: "代码块那么这一块是干嘛的", clientMessageId: "web-1" } }])
  assert.deepEqual(page.classes(), ["sep", "row row-user"])
  assert.equal(page.node.children[1]?.dataset.clientMessageId, "web-1")
  assert.equal(page.queued(), 0)
  assert.equal(page.state.rows.length, 1)
})

test("a client message id claims its own optimistic row even if the text was normalised on the server", () => {
  const page = ui()
  page.insert("发送时的文本", "web-2")
  page.append([{ seq: 52, type: "user_message", data: { text: "服务端规范化后的文本", clientMessageId: "web-2" } }])
  assert.deepEqual(page.classes(), ["sep", "row row-user"])
  assert.equal(page.node.children[1]?.dataset.seq, "52")
  assert.equal(page.state.rows.length, 1)
  assert.equal(page.queued(), 0)
})

test("two identical messages stay two rows because their client message ids differ", () => {
  const page = ui()
  page.insert("同一句", "web-a")
  page.insert("同一句", "web-b")
  page.append([{ seq: 53, type: "user_message", data: { text: "同一句", clientMessageId: "web-b" } }])
  assert.deepEqual(page.classes(), ["sep", "row row-user row-optimistic", "row row-user"])
  assert.equal(page.node.children[1]?.dataset.seq, undefined)
  assert.equal(page.node.children[2]?.dataset.seq, "53")
  assert.equal(page.node.children[2]?.dataset.clientMessageId, "web-b")
  page.append([{ seq: 54, type: "user_message", data: { text: "同一句", clientMessageId: "web-a" } }])
  assert.deepEqual(page.classes(), ["sep", "row row-user", "row row-user"])
  assert.equal(page.queued(), 0)
  assert.equal(page.state.rows.length, 2)
})

test("a client message id from another sender never steals an optimistic row", () => {
  const page = ui()
  page.insert("同一句", "web-mine")
  page.append([{ seq: 55, type: "user_message", data: { text: "同一句", clientMessageId: "web-other" } }])
  assert.deepEqual(page.classes(), ["sep", "row row-user row-optimistic", "row row-user"])
  assert.equal(page.queued(), 1)
  page.append([{ seq: 56, type: "user_message", data: { text: "同一句", clientMessageId: "web-mine" } }])
  assert.deepEqual(page.classes(), ["sep", "row row-user", "row row-user"])
  assert.equal(page.queued(), 0)
})

test("the send path draws the row before it awaits the server and rolls it back on every failure", () => {
  const send = functionSource("sendMessage")
  const drawn = send.indexOf("insertOptimisticUser(text, key)")
  const sent = send.indexOf('await api("/messages"')
  const pending = send.indexOf("syncRunPanel()")
  const rollback = send.indexOf("dropOptimisticUser(optimistic)")

  assert.ok(drawn > 0, "sendMessage has to draw the sent line")
  assert.ok(drawn < sent, "the line is drawn before the POST, otherwise a slow POST is the same blank timeline as a lost message")
  assert.ok(drawn < pending, "a row added after syncPending would read as running-then-my-message instead of my-message-then-running")
  assert.ok(rollback > 0, "a failed send has to take its row back")
  assert.equal(send.includes("409"), false, "the server accepts a send in every turn state, so there is no 409 branch to fall back to")
})

test("a send while the turn is running stays in the queue area instead of drawing a timeline row", () => {
  const send = functionSource("sendMessage")
  const guard = send.indexOf("state.turn && state.turn.running")
  const drawn = send.indexOf("insertOptimisticUser(text, key)")
  assert.ok(guard > 0, "the send path checks whether the turn is already running")
  assert.ok(guard < drawn, "the running check comes before the optimistic row is drawn")
  assert.match(send, /queuedSend \|\| hasConfirmedUserMessage\(key\) \? null : insertOptimisticUser\(text, key\)/)
  assert.match(send, /if \(accepted && \(accepted\.running === true \|\| \(accepted\.deduped === true && hasConfirmedUserMessage\(key\)\)\)\) dropOptimisticUser\(optimistic\)/, "a server-side queue answer removes the optimistic copy")
})

test("an optimistic row without a seq cannot poison the paging cursor", () => {
  const rows: Array<{ seq?: number; day: string; callIds: string[]; el: object }> = [
    { seq: undefined, day: "2026-11-21", callIds: [], el: {} },
  ]
  for (let seq = 12; seq <= 412; seq += 1) {
    rows.push({ seq, day: "2026-11-21", callIds: [], el: {} })
  }
  const state = { rows, seen: new Set<number>(), tools: new Map<string, unknown>(), oldest: null as number | null, exhausted: false }
  pruneTimeline(state, 400)

  assert.equal(state.oldest, 13, "the cursor must stay a real seq; undefined would make the pager ask for a window it cannot name")
  assert.match(
    timelineWindowJs,
    /typeof first\.seq === "number"/,
    "the cleared window takes its cursor only from a numeric seq, because the row left at the front may be one the client drew itself",
  )
})
