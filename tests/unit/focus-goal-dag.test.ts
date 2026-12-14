import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  getFocus,
  goalChildProgress,
  listSchedulableFocus,
  reconcileTickets,
  resolveRef,
  transitionFocus,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import type { BlockedRef, FocusItem, ResolvedRef } from "../../src/memory/focus.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import {
  createScheduler,
  goalsHeldByChildren,
  pickNext,
  schedulerAttemptKey,
  schedulerBudgetState,
  schedulerDispatchKey,
  schedulerWorkerTask,
} from "../../src/server/scheduler.ts"
import type { SchedulerDeps, SchedulerDispatchPath } from "../../src/server/scheduler.ts"
import { appSources } from "./app-source.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = Date.parse("2026-11-26T09:00:00.000Z")

const CONTEXT = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "focus-goal-dag-"))
}

function goal(db: DatabaseSync, id: string, text: string): FocusItem {
  return upsertFocusStrict(db, { id, text, accept: "子任务全清", kind: "goal", state: "open" })
}

function child(db: DatabaseSync, id: string, parent: string, extra: Record<string, unknown> = {}): FocusItem {
  return upsertFocusStrict(db, { id, text: `子任务 ${id}`, accept: "做完", parent, ...extra })
}

interface Pumped {
  focusId: string
  task: string
  path?: SchedulerDispatchPath
}

interface Pump {
  scheduler: ReturnType<typeof createScheduler>
  clock: { now: number }
  dispatches: Pumped[]
  live: Set<string>
  finish(): void
  tick(): boolean
}

function pump(db: DatabaseSync, dir: string): Pump {
  const clock = { now: NOW }
  const dispatches: Pumped[] = []
  const live = new Set<string>()
  const attempts = new Map<string, number>()
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => listSchedulableFocus(db),
    resolveRef: (ref) => resolveRef(db, ref, clock.now),
    budget: () => schedulerBudgetState(0, 0, 0),
    settleDependencies: () => {
      reconcileTickets({ db, agentHome: dir, now: new Date(clock.now) })
    },
    dispatch: (focusId, task, dispatchPath) => {
      dispatches.push({ focusId, task, ...(dispatchPath === undefined ? {} : { path: dispatchPath }) })
      const jobId = `job-${dispatches.length}`
      live.add(jobId)
      return jobId
    },
    jobAlive: (jobId) => live.has(jobId),
    log: () => {},
    readAttempts: (id, day) => attempts.get(schedulerAttemptKey(id, day)) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(schedulerAttemptKey(id, day), n)
    },
    markExhausted: () => {},
    slots: () => ({ running: 0, max: 2 }),
    readFailures: (id, day) => 0,
    writeFailures: (id, day, n) => {},
    readDispatches: (id, day) => 0,
    writeDispatches: (id, day, n) => {},
    clearExhausted: () => {},
  }
  const scheduler = createScheduler(deps, { tickMs: 0, cooldownMs: 0, debounceMs: 0 })
  return {
    scheduler,
    clock,
    dispatches,
    live,
    finish() {
      live.clear()
      clock.now += 1_000
    },
    tick() {
      return scheduler.tick()
    },
  }
}

function resolver(db: DatabaseSync): (ref: BlockedRef) => ResolvedRef {
  return (ref) => resolveRef(db, ref, NOW)
}

function fakeRequest(body: unknown): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

interface Reply {
  status: number
  json: Record<string, any>
}

async function call(db: DatabaseSync, dir: string, method: string, segments: string[], body?: unknown): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const ctx = { agentHome: dir, memory: { handle: () => db } } as unknown as AppContext
  const url = new URL(`http://127.0.0.1/${segments.filter((part) => part !== "").join("/")}`)
  await handleMemoryRoutes(fakeRequest(body), response, ctx, url, method, segments)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

test("kind and schedule are optional columns, so every old item keeps its exact shape", () => {
  const db = openMemoryDb(":memory:")
  try {
    upsertFocusStrict(db, { id: "foc-plain", text: "一条普通任务", accept: "看完" })
    const plain = getFocus(db, "foc-plain") as FocusItem
    assert.equal("kind" in plain, false, "an unset kind is not an empty field")
    assert.equal("schedule" in plain, false, "an unset schedule is not an empty field")

    goal(db, "foc-goal", "把面板拆成三步")
    upsertFocusStrict(db, {
      id: "foc-nightly",
      text: "每晚九点跑一次",
      accept: "跑完",
      schedule: "0 21 * * *",
    })
    assert.equal((getFocus(db, "foc-goal") as FocusItem).kind, "goal")
    assert.equal((getFocus(db, "foc-nightly") as FocusItem).schedule, "0 21 * * *")

    transitionFocus(db, { id: "foc-nightly", state: "doing", evidence: ["开始跑"], kind: "task", system: true, systemKind: "internal-migration", systemReason: "probe" })
    const moved = getFocus(db, "foc-nightly") as FocusItem
    assert.equal(moved.kind, "task")
    assert.equal(moved.schedule, "0 21 * * *", "a state move keeps the schedule")

    transitionFocus(db, { id: "foc-nightly", clearSchedule: true, system: true, systemKind: "internal-migration", systemReason: "stop repeating" })
    assert.equal("schedule" in (getFocus(db, "foc-nightly") as FocusItem), false, "clear_schedule drops the column")
  } finally {
    db.close()
  }
})

test("the focus_set tool carries kind and schedule and rejects a schedule it cannot parse", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    const created = await tool.execute(
      { text: "目标：把 DAG 拆出来", title: "DAG 拆出来", accept: "子任务全清", kind: "goal", schedule: "every 30m" },
      CONTEXT,
    )
    assert.match(String(created.output), /^已新建：\[open\] /u)
    const id = String(created.output).split(" ")[1] as string
    const stored = getFocus(db, id) as FocusItem
    assert.equal(stored.kind, "goal")
    assert.equal(stored.schedule, "every 30m")

    const rejected = await tool.execute({ id, schedule: "61 * * * *" }, CONTEXT)
    assert.match(String(rejected.output), /unknown schedule/u)
    assert.equal((getFocus(db, id) as FocusItem).schedule, "every 30m", "a rejected schedule changes nothing")

    const wrongKind = await tool.execute({ id, kind: "epic" }, CONTEXT)
    assert.match(String(wrongKind.output), /unknown kind/u)

    const cleared = await tool.execute({ id, clear_schedule: true }, CONTEXT)
    assert.match(String(cleared.output), /^\[open\] /u)
    assert.equal("schedule" in (getFocus(db, id) as FocusItem), false)
  } finally {
    db.close()
  }
})

test("a goal stores no blockedBy of its own and counts its children", () => {
  const db = openMemoryDb(":memory:")
  try {
    const held = goal(db, "foc-goal", "目标容器")
    assert.equal(held.blockedBy, undefined, "a goal does not point at its children")
    child(db, "foc-a", "foc-goal")
    child(db, "foc-b", "foc-goal")
    child(db, "foc-c", "foc-goal")
    transitionFocus(db, { id: "foc-a", state: "done", evidence: ["做完 A"], system: true, systemKind: "internal-migration", systemReason: "probe" })
    transitionFocus(db, { id: "foc-b", state: "dropped", reason: "不做 B", system: true, systemKind: "internal-migration", systemReason: "probe" })
    assert.deepEqual(goalChildProgress(db, "foc-goal"), { total: 3, done: 1, dropped: 1, active: 1 })
  } finally {
    db.close()
  }
})

test("the scheduler holds a goal while a child is unsettled and dispatches the ready child first", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    goal(db, "foc-goal", "目标：三个子任务接力落地")
    child(db, "foc-a", "foc-goal")
    child(db, "foc-b", "foc-goal", { blockedBy: [{ kind: "focus", id: "foc-a" }] })

    assert.deepEqual([...goalsHeldByChildren(listSchedulableFocus(db))], ["foc-goal"])

    const p = pump(db, dir)
    try {
      assert.equal(p.tick(), true)
      assert.deepEqual(
        p.dispatches.map((entry) => entry.focusId),
        ["foc-a"],
        "the goal itself is never dispatched while a child is open",
      )
      assert.match(p.dispatches[0]?.task ?? "", /所属目标：目标：三个子任务接力落地/u)

      p.finish()
      transitionFocus(db, {
        id: "foc-a",
        state: "done",
        evidence: ["A 改完了"],
        system: true,
        systemKind: "worker-settle",
        systemReason: "worker reported",
      })
      assert.deepEqual([...goalsHeldByChildren(listSchedulableFocus(db))], ["foc-goal"])
      assert.equal(p.tick(), true)
      assert.deepEqual(
        p.dispatches.map((entry) => entry.focusId),
        ["foc-a", "foc-b"],
        "the blocked child is dispatched only once its dependency lands",
      )

      p.finish()
      transitionFocus(db, {
        id: "foc-b",
        state: "done",
        evidence: ["B 改完了"],
        system: true,
        systemKind: "worker-settle",
        systemReason: "worker reported",
      })
      assert.deepEqual([...goalsHeldByChildren(listSchedulableFocus(db))], [], "a settled goal stops holding")
      p.tick()
      assert.equal(
        getFocus(db, "foc-goal")?.state,
        "done",
        "the settled goal converges instead of staying an open worker task",
      )
      assert.equal(
        p.dispatches.filter((entry) => entry.focusId === "foc-goal").length,
        0,
        "a converged goal is done, so it never comes back as a worker task",
      )
    } finally {
      p.scheduler.stop()
    }
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a goal whose children are all done converges to done with the child evidence", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    goal(db, "foc-goal", "目标：全部子任务落地")
    child(db, "foc-a", "foc-goal")
    child(db, "foc-b", "foc-goal")
    transitionFocus(db, { id: "foc-a", state: "done", evidence: ["A 落地"], system: true, systemKind: "internal-migration", systemReason: "probe" })
    transitionFocus(db, { id: "foc-b", state: "done", evidence: ["B 落地"], system: true, systemKind: "internal-migration", systemReason: "probe" })
    const waiting = upsertFocusStrict(db, {
      id: "foc-next",
      text: "目标之后的下一步",
      accept: "目标收敛后能做",
      state: "blocked",
      why: "等目标收敛",
      blockedBy: [{ kind: "focus", id: "foc-goal" }],
    })
    assert.equal(resolveRef(db, assertFocusRef(waiting), NOW).met, false, "a live goal holds its downstream")

    const result = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    const settled = result.changed.find((entry) => entry.id === "foc-goal")
    assert.deepEqual(settled, { id: "foc-goal", rule: "goal-settled", from: "open", to: "done" })

    const converged = getFocus(db, "foc-goal") as FocusItem
    assert.equal(converged.state, "done", "done is the state a goal converges into")
    assert.deepEqual(converged.evidence, ["children 2/2 done"])
    assert.equal(converged.blockedBy, undefined, "a converged goal waits on nothing")

    assert.equal(resolveRef(db, { kind: "focus", id: "foc-goal" }, NOW).met, true, "the converged goal unlocks the downstream")
    assert.equal((getFocus(db, "foc-next") as FocusItem).state, "open", "the waiting focus reopens")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a goal whose children are all dropped parks blocked instead of looking finished", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    goal(db, "foc-goal", "目标：方向作废")
    child(db, "foc-a", "foc-goal")
    child(db, "foc-b", "foc-goal", { blockedBy: [{ kind: "focus", id: "foc-a" }] })
    transitionFocus(db, { id: "foc-a", state: "dropped", reason: "不做了", system: true, systemKind: "internal-migration", systemReason: "probe" })
    transitionFocus(db, { id: "foc-b", state: "dropped", reason: "也不做了", system: true, systemKind: "internal-migration", systemReason: "probe" })

    const first = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    assert.deepEqual(
      first.changed.filter((entry) => entry.id === "foc-goal"),
      [{ id: "foc-goal", rule: "goal-settled", from: "open", to: "blocked" }],
    )
    const parked = getFocus(db, "foc-goal") as FocusItem
    assert.equal(parked.state, "blocked")
    assert.equal(parked.why, "所有子任务已放弃")
    assert.deepEqual(parked.blockedBy, [{ kind: "user", note: "all child tasks dropped" }])
    assert.equal(resolveRef(db, (parked.blockedBy ?? [])[0] as BlockedRef, NOW).met, false, "a parked goal still holds its downstream")

    const second = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    assert.deepEqual(
      second.changed.filter((entry) => entry.id === "foc-goal"),
      [],
      "the same parked goal is not rewritten on every tick",
    )
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a plain follow-up chain keeps its old meaning: the parent is not held and not blocked", () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    upsertFocusStrict(db, { id: "foc-root", text: "普通链的根", accept: "根做完" })
    child(db, "foc-follow", "foc-root")
    assert.deepEqual([...goalsHeldByChildren(listSchedulableFocus(db))], [], "only an explicit goal is held")
    const root = getFocus(db, "foc-root") as FocusItem
    assert.equal(root.blockedBy, undefined, "a follow-up never blocks its parent")
    assert.equal(
      pickNext(listSchedulableFocus(db), resolver(db), () => 0, 3) !== undefined,
      true,
      "without kind the whole chain stays dispatchable",
    )
    assert.deepEqual([...goalsHeldByChildren([])], [])

    transitionFocus(db, {
      id: "foc-follow",
      state: "done",
      evidence: ["后续做完了"],
      system: true,
      systemKind: "worker-settle",
      systemReason: "worker reported",
    })
    const result = reconcileTickets({ db, agentHome: dir, now: new Date(NOW) })
    assert.equal(
      result.changed.some((entry) => entry.id === "foc-root"),
      false,
      "a plain parent is never converged by its follow-ups",
    )
    assert.equal((getFocus(db, "foc-root") as FocusItem).state, "open")
    assert.equal((getFocus(db, "foc-follow") as FocusItem).parent, "foc-root", "the chain link survives the settle")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a worker task names the goal it belongs to only when there is one", () => {
  const db = openMemoryDb(":memory:")
  try {
    goal(db, "foc-goal", "目标：把父意图写进任务书")
    const kid = child(db, "foc-a", "foc-goal")
    const parent = getFocus(db, "foc-goal")
    const withGoal = schedulerWorkerTask(kid, [], parent)
    assert.match(withGoal, /所属目标：目标：把父意图写进任务书/u)
    assert.match(withGoal, /要做什么：做完/u)
    assert.match(withGoal, /背景（[^\n]*）：\n子任务 foc-a/u)
    const alone = schedulerWorkerTask(kid, [])
    assert.equal(alone.includes("所属目标："), false, "a chain head adds no empty section")
  } finally {
    db.close()
  }
})

test("the panel reports kind, schedule and child progress only where they exist", async () => {
  const dir = home()
  const db = openMemoryDb(":memory:")
  try {
    const plain = await call(db, dir, "POST", ["", "focus"], { text: "普通一条", title: "普通一条", accept: "看完" })
    assert.equal(plain.status, 200, JSON.stringify(plain.json))
    assert.equal("kind" in plain.json.item, false)
    assert.equal("schedule" in plain.json.item, false)
    assert.equal("childProgress" in plain.json.item, false)

    const created = await call(db, dir, "POST", ["", "focus"], {
      text: "目标容器",
      title: "目标容器",
      accept: "子任务全清",
      kind: "goal",
      schedule: "0 9 * * 1",
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    assert.equal(created.json.item.kind, "goal")
    assert.equal(created.json.item.schedule, "0 9 * * 1")
    const goalId = created.json.item.id as string

    await call(db, dir, "POST", ["", "focus"], { text: "子任务", title: "子任务", accept: "做完", parent: goalId })
    const listed = await call(db, dir, "GET", ["", "focus"], undefined)
    assert.equal(listed.status, 200, JSON.stringify(listed.json))
    const row = (listed.json.items as Array<Record<string, any>>).find((entry) => entry.id === goalId)
    assert.ok(row !== undefined)
    assert.deepEqual(row.childProgress, { total: 1, done: 0, dropped: 0, active: 1 })
    assert.equal(row.kind, "goal")

    await assert.rejects(
      () => call(db, dir, "POST", ["", "focus"], { text: "坏的定时", title: "坏的定时", schedule: "every never" }),
      /schedule must be/u,
    )
    await assert.rejects(
      () => call(db, dir, "POST", ["", "focus"], { text: "坏的种类", title: "坏的种类", kind: "epic" }),
      /kind must be one of/u,
    )
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

function assertFocusRef(item: FocusItem): BlockedRef {
  assert.ok(item.blockedBy !== undefined && item.blockedBy.length > 0, `${item.id} must carry a blocked_by`)
  const ref = item.blockedBy[0] as BlockedRef
  assert.equal(ref.kind, "focus")
  return ref
}

const appJs = appSources()

function constSource(head: string): string {
  const match = new RegExp(`^${head} = .*$`, "m").exec(appJs)
  assert.ok(match !== null, `app.js is missing ${head}`)
  return match[0]
}

function functionSource(name: string): string {
  const start = appJs.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  const open = appJs.indexOf("{", start)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  return assert.fail(`function ${name} never closes`)
}

class FakeNode {
  readonly tagName: string
  className = ""
  hidden = false
  title = ""
  type = ""
  readonly dataset: Record<string, string> = {}
  readonly children: FakeNode[] = []
  readonly attributes: Record<string, string> = {}
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  private text = ""

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get textContent(): string {
    return this.text
  }

  set textContent(value: string) {
    this.text = String(value)
    this.children.length = 0
  }

  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes)
  }

  appendChild(node: FakeNode): FakeNode {
    this.children.push(node)
    return node
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  click(): void {
    for (const handler of this.listeners.get("click") ?? []) handler({ stopPropagation() {} })
  }

  find(predicate: (node: FakeNode) => boolean): FakeNode | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const hit = child.find(predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
}

function fakeNode(tag: string): FakeNode {
  return new FakeNode(tag)
}

interface Panel {
  renderFocus: () => void
  readFocus: (data: unknown) => Array<Record<string, unknown>> | null
  state: Record<string, any>
  els: Record<string, FakeNode>
}

function panel(): Panel {
  const els: Record<string, FakeNode> = {
    focusList: fakeNode("ul"),
    focusRun: fakeNode("ul"),
    focusRunHead: fakeNode("p"),
    focusMore: fakeNode("p"),
    focusEmpty: fakeNode("p"),
    focusError: fakeNode("p"),
    focusCount: fakeNode("span"),
  }
  const state: Record<string, any> = { focus: [], focusLoaded: true, focusError: false, focusOpen: null }
  const source = [
    "const FOCUS_RANK = { doing: 0, open: 1, blocked: 2, done: 3, dropped: 4 }",
    "const FOCUS_NEXT = { open: 'doing', doing: 'done', blocked: 'doing', done: 'open', dropped: 'open' }",
    "const FOCUS_FINISHED = { done: '已完成', dropped: '已放弃' }",
    "const FOCUS_MAX = 10",
    "const FOCUS_CHAIN_DEPTH = 3",
    "const WORKER_TASK_CHARS = 40",
    "const expandedFocusJobs = new Set()",
    "const focusDrafts = new Map()",
    constSource("const countText"),
    functionSource("el"),
    functionSource("oneLine"),
    functionSource("numberOf"),
    functionSource("toDate"),
    functionSource("isFocusFinished"),
    functionSource("normalizeFocusState"),
    functionSource("readFocusJobs"),
    functionSource("readFocusParent"),
    functionSource("readFocusIds"),
    functionSource("readFocusLedger"),
    functionSource("readFocusRevisions"),
    functionSource("readFocusBlocked"),
    functionSource("readFocus"),
    functionSource("readFocusTexts"),
    functionSource("shortJobId"),
    functionSource("shortTask"),
    functionSource("focusJobsEl"),
    functionSource("focusStageEl"),
    functionSource("readStages"),
    functionSource("focusItemEl"),
    functionSource("focusChainMoreEl"),
    functionSource("focusChainRows"),
    functionSource("focusChainNode"),
    functionSource("drawFocusGroup"),
    functionSource("focusBucketRows"),
    functionSource("focusedDraftId"),
  functionSource("focusDraftInput"),
  functionSource("renderFocus"),
    "return { readFocus, renderFocus }",
  ].join("\n\n")
  const document = { createElement: (tag: string) => fakeNode(tag) }
  const build = new Function("document", "state", "els", "createChip", "createDisclosure", "paintMarkdownInline", source) as (
    document: unknown,
    state: unknown,
    els: unknown,
    createChip: unknown,
    createDisclosure: unknown,
    paintMarkdownInline: unknown,
  ) => { readFocus: Panel["readFocus"]; renderFocus: Panel["renderFocus"] }
  const built = build(document, state, els, createChip, createDisclosure, paintMarkdownInline)
  return { ...built, state, els }
}

function ids(list: FakeNode): string[] {
  return list.children.map((child) => child.dataset.id ?? child.textContent)
}

test("the panel draws a goal as a collapsed-by-choice subtree with its own progress", () => {
  const built = panel()
  const items = built.readFocus({
    items: [
      {
        id: "foc-goal",
        text: "目标容器",
        state: "open",
        updatedAt: "2026-11-26T10:00:00.000Z",
        parent: null,
        children: ["foc-a", "foc-b"],
        kind: "goal",
        schedule: "0 9 * * 1",
        childProgress: { total: 2, done: 1, dropped: 0, active: 1 },
        blockedBy: [],
        jobs: [],
        proposals: [],
      },
      { id: "foc-a", text: "子 A", state: "done", parent: "foc-goal", children: [] },
      {
        id: "foc-b",
        text: "子 B",
        state: "blocked",
        parent: "foc-goal",
        children: [],
        blockedBy: [{ kind: "condition", id: "ci-green", met: false }],
      },
    ],
  })
  assert.ok(items !== null)
  built.state.focus = items
  built.renderFocus()
  const list = built.els.focusList as FakeNode
  assert.deepEqual(ids(list), ["foc-goal", "foc-a", "foc-b"], "a goal starts expanded so nothing hides by default")

  const goalRow = list.children[0] as FakeNode
  const count = goalRow.find((node) => node.className === "focus-goal-count")
  assert.equal(count?.textContent, "1/2", "the goal card counts its children by state")
  const toggle = goalRow.find((node) => node.className === "focus-chain-toggle")
  assert.ok(toggle !== undefined, "a goal with children carries a fold control")
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  assert.equal(toggle.textContent, "收起")

  const schedule = (list.children[0] as FakeNode).find((node) => node.className === "focus-schedule")
  assert.equal(schedule?.textContent, "定时 0 9 * * 1", "the schedule is a quiet meta line on the card")
  const waiting = (list.children[2] as FakeNode).find((node) => node.className === "focus-blocked")
  assert.equal(waiting?.textContent, "等 条件 green", "a condition reads as a waiting line, not as a job")

  toggle.click()
  assert.deepEqual(ids(list), ["foc-goal"], "folding the goal hides its whole subtree")
  const folded = list.children[0] as FakeNode
  const reopen = folded.find((node) => node.className === "focus-chain-toggle")
  assert.equal(reopen?.textContent, "展开")
  assert.equal(reopen?.getAttribute("aria-expanded"), "false")
  reopen?.click()
  assert.deepEqual(ids(list), ["foc-goal", "foc-a", "foc-b"], "unfolding brings the subtree back")
  assert.equal(built.state.focusCollapsed.has("foc-goal"), false)
})
