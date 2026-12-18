import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { moduleText } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const pollingPath = path.join(repoRoot, "src/web/public/polling.js")
const polling = moduleText("polling.js")
const app = moduleText("app.js")
const store = moduleText("store.js")
const lazy = moduleText("lazy-views.js").replace(/^import .*$/gmu, "")

const MOVE_NAMES = ["pollOnce", "refreshPanel", "refreshMemories"]

const BASELINE = new Map<string, number>([
  ["pollOnce", 2],
  ["refreshPanel", 3],
  ["refreshMemories", 6],
  ["memoriesBusy", 4],
])

const REPLAY = new Set(["refreshMemories"])

function occurrences(source: string, needle: string): number {
  return source.split(needle).length - 1
}

function functionBody(source: string, signature: string): string {
  const start = source.indexOf(signature)
  assert.ok(start >= 0, `the module is missing ${signature}`)
  const open = source.indexOf("{", start)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) {
      const text = source.slice(start, index + 1)
      return text.startsWith("export ") ? text.slice("export ".length) : text
    }
  }
  assert.fail(`${signature} never closes`)
}

function importLine(): string {
  const match = /import \{([^}]*)\} from "\.\/polling\.js"/.exec(app)
  assert.ok(match, "app.js imports the polling module")
  return match[1]
}

function importedNames(): string[] {
  return importLine()
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
}

type Resolve = (value: unknown) => void

interface Deferred {
  queue: Resolve[]
  calls: number
}

function deferred(): Deferred {
  return { queue: [], calls: 0 }
}

function pendingRequest(state: Deferred): (path: string) => Promise<unknown> {
  return () => {
    state.calls += 1
    return new Promise<unknown>((resolve) => state.queue.push(resolve))
  }
}

interface MemoriesState {
  drawerQuery: string
  drawerAll: boolean
  memories: { id: string }[]
  memoriesLoaded: boolean
  memoriesError: string
}

interface MemoriesView {
  refreshMemories: () => Promise<boolean>
}

function memoriesHarness(): (
  state: MemoriesState,
  request: (path: string) => Promise<unknown>,
  readMemories: (payload: unknown) => unknown,
  renderMemories: () => void,
  oneLine: (text: string) => string,
  messageOf: (error: unknown) => string,
  limit: number,
  api: string,
) => MemoriesView {
  const busy = "let memoriesBusy = false"
  const pending = "let memoriesPending = false"
  assert.ok(polling.includes(busy), "polling.js keeps the memories busy lock")
  assert.ok(polling.includes(pending), "polling.js keeps the dropped memories tick beside the refresh")
  const body = [busy, pending, functionBody(polling, "export async function refreshMemories()"), "return { refreshMemories }"].join("\n")
  return new Function("state", "request", "readMemories", "renderMemories", "oneLine", "messageOf", "MEMORY_LIMIT", "MEMORIES_API", body) as unknown as (
    state: MemoriesState,
    request: (path: string) => Promise<unknown>,
    readMemories: (payload: unknown) => unknown,
    renderMemories: () => void,
    oneLine: (text: string) => string,
    messageOf: (error: unknown) => string,
    limit: number,
    api: string,
  ) => MemoriesView
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

interface MemoryRowRead {
  id: string
  text: string
  kind: string
  createdAt: string
  importance: number | null
  state: string
  pinned: boolean
  intoId?: string
  reason?: Record<string, unknown>
}

function readMemoriesHarness(): (payload: unknown) => MemoryRowRead[] | null {
  const source = functionBody(polling, "function readMemories(data)")
  const factory = new Function("numberOf", `${source}\nreturn readMemories`) as (
    numberOf: (value: unknown) => number | null,
  ) => (payload: unknown) => MemoryRowRead[] | null
  return factory((value) => (typeof value === "number" && Number.isFinite(value) ? value : null))
}

test("polling.js is the module that owns the poll group", () => {
  assert.ok(existsSync(pollingPath), "src/web/public/polling.js exists")
  assert.match(polling, /import \{ state \} from "\.\/store\.js"/, "polling.js takes the shared state from the store instead of copying it")
  assert.match(polling, /export async function pollOnce\(\)/)
  assert.match(polling, /export function refreshPanel\(force\)/)
  assert.match(polling, /export async function refreshMemories\(\)/)
  assert.doesNotMatch(polling, /refreshQuestions/, "questions arrive with the focus reply, so the poll group has none of its own")
  assert.match(polling, /export function wirePolling\(deps\)/)
})

test("app.js imports the poll group instead of declaring it", () => {
  assert.match(app, /from "\.\/polling\.js"/)
  const names = importedNames()
  for (const name of [...MOVE_NAMES, "wirePolling"]) assert.ok(names.includes(name), `app.js imports ${name}`)
  for (const name of MOVE_NAMES) assert.doesNotMatch(app, new RegExp(`function ${name}\\(`))
  assert.doesNotMatch(app, /let memoriesBusy/)
  assert.match(app, /wirePolling\(\{/, "app.js hands the poll group its callbacks")
})

test("a busy memories refresh replays the dropped tick exactly once", async () => {
  const state: MemoriesState = { drawerQuery: "", drawerAll: false, memories: [], memoriesLoaded: false, memoriesError: "" }
  const requests = deferred()
  let renders = 0
  const view = memoriesHarness()(
    state,
    pendingRequest(requests),
    (payload) => (payload as { memories?: unknown }).memories,
    () => {
      renders += 1
    },
    (text) => text.trim(),
    (error) => String(error),
    50,
    "/api/memories",
  )
  const first = view.refreshMemories()
  assert.equal(await view.refreshMemories(), false, "the busy tick is remembered instead of dropped")
  assert.equal(requests.queue.length, 1)
  requests.queue.shift()?.({ memories: [{ id: "mem-1", text: "first" }] })
  assert.equal(await first, true)
  assert.equal(requests.queue.length, 1, "the remembered tick starts one more request once the first settles")
  requests.queue.shift()?.({ memories: [{ id: "mem-2", text: "second" }] })
  await settle()
  assert.deepEqual(
    state.memories.map((item) => item.id),
    ["mem-2"],
  )
  assert.equal(requests.calls, 2, "one dropped tick means one replay, never a loop")
  assert.equal(renders, 4, "each ask paints its waiting state and its answer, so the replay paints twice too")
})

test("an idle memories refresh asks once", async () => {
  const state: MemoriesState = { drawerQuery: "", drawerAll: false, memories: [], memoriesLoaded: false, memoriesError: "" }
  const requests = deferred()
  const view = memoriesHarness()(
    state,
    pendingRequest(requests),
    (payload) => (payload as { memories?: unknown }).memories,
    () => {},
    (text) => text.trim(),
    (error) => String(error),
    50,
    "/api/memories",
  )
  const first = view.refreshMemories()
  assert.equal(requests.queue.length, 1)
  requests.queue.shift()?.({ memories: [{ id: "mem-1", text: "first" }] })
  assert.equal(await first, true)
  await settle()
  assert.equal(requests.calls, 1)
})

test("a memory row arrives with its state and its pin, and a terse reply gets the defaults", () => {
  const read = readMemoriesHarness()
  const rows = read({
    memories: [
      { id: "mem-1", text: " 钉住的约束 ", kind: "decision", importance: 0.9, state: "live", pinned: true, createdAt: "2026-05-01T00:00:00.000Z" },
      { id: "mem-2", text: "普通一条" },
      { id: "mem-3", text: "已合并的一条", state: "merged", pinned: "yes" },
      { id: "", text: "没有 id 的行" },
    ],
  })
  assert.deepEqual(rows?.map((row) => row.id), ["mem-1", "mem-2", "mem-3"], "a row with no id can be neither pinned nor deleted, so it never reaches the list")
  assert.deepEqual(rows?.map((row) => row.state), ["live", "raw", "merged"], "a row the reply did not label is raw, which is what a fresh memory is")
  assert.deepEqual(rows?.map((row) => row.pinned), [true, false, false], "only the boolean true is a pin")
  assert.equal(rows?.[0].text, "钉住的约束", "the text arrives trimmed")
  assert.equal(rows?.[1].kind, "note", "a row with no kind still gets one")
  assert.equal(rows?.[1].importance, null, "a missing importance is not a number the row can print")
})

test("a memory row keeps its destination and its reason, and drops the shapes the drawer cannot print", () => {
  const read = readMemoriesHarness()
  const rows = read({
    memories: [
      { id: "mem-1", text: "已合并的一条", state: "merged", intoId: "mem-new", reason: { op: "merge", evidence: ["a"], note: "folded" } },
      { id: "mem-2", text: "空白去向", intoId: "   ", reason: null },
      { id: "mem-3", text: "脏形状", intoId: 42, reason: "supersede" },
      { id: "mem-4", text: "数组不是理由", intoId: { id: "mem-new" }, reason: ["op", "merge"] },
    ],
  })
  assert.deepEqual(rows?.[0].intoId, "mem-new", "a merged row says where it went")
  assert.deepEqual(rows?.[0].reason, { op: "merge", evidence: ["a"], note: "folded" }, "and keeps the reason object whole")
  assert.equal(rows?.[1].intoId, undefined, "a blank destination is no destination")
  assert.equal(rows?.[1].reason, undefined, "a null reason is no reason")
  assert.equal(rows?.[2].intoId, undefined, "a number is not an id")
  assert.equal(rows?.[2].reason, undefined, "a string is not a reason object")
  assert.equal(rows?.[3].intoId, undefined)
  assert.equal(rows?.[3].reason, undefined, "an array is not a reason object")
})

test("a reply that carries no memories list is not an empty drawer", () => {
  const read = readMemoriesHarness()
  assert.equal(read({}), null, "a reply without the key is a failed read")
  assert.equal(read(null), null)
  assert.deepEqual(read({ memories: [] }), [], "but a reply that says the list is empty is an empty drawer")
})

test("every reference the poll group had survives the move", () => {
  const names = importedNames()
  for (const [name, recorded] of BASELINE) {
    const measured = occurrences(app, name) + occurrences(polling, name) + occurrences(store, name) + occurrences(lazy, name)
    const expected = recorded + (names.includes(name) ? 1 : 0) + (REPLAY.has(name) ? 1 : 0)
    const split = `app.js=${occurrences(app, name)} polling.js=${occurrences(polling, name)} store.js=${occurrences(store, name)}`
    assert.equal(measured, expected, `${name} moved without losing a reference: baseline ${recorded}, ${split}`)
  }
})

test("the stuck threshold sits beyond a single request deadline", () => {
  const stuck = /POLL_STUCK_MS = ([\d_]+)/.exec(moduleText("constants.js"))
  const deadline = /REQUEST_TIMEOUT_MS = ([\d_]+)/.exec(moduleText("api.js"))
  assert.ok(stuck, "constants.js keeps the stuck threshold named")
  assert.ok(deadline, "api.js keeps its request deadline named")
  const stuckMs = Number(stuck[1].replaceAll("_", ""))
  const deadlineMs = Number(deadline[1].replaceAll("_", ""))
  assert.ok(stuckMs > deadlineMs, `a poll must outlive one request deadline before the watchdog calls it stuck (${stuckMs} <= ${deadlineMs} would misfire on a slow but healthy cycle)`)
})
