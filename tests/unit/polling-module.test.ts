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

const MOVE_NAMES = ["pollOnce", "refreshPanel", "refreshQuestions", "refreshMemories"]

const BASELINE = new Map<string, number>([
  ["pollOnce", 2],
  ["refreshPanel", 3],
  ["refreshQuestions", 3],
  ["refreshMemories", 6],
  ["memoriesBusy", 4],
  ["questionsBusy", 4],
])

const REPLAY = new Set(["refreshQuestions", "refreshMemories"])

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

interface QuestionsState {
  questionsBusy: boolean
  questions: { id: string }[]
  questionsLoaded: boolean
  questionsError: boolean
}

interface QuestionsView {
  refreshQuestions: () => Promise<boolean>
}

function questionsHarness(): (
  state: QuestionsState,
  request: (path: string) => Promise<unknown>,
  readQuestions: (payload: unknown) => unknown,
  renderQuestions: () => void,
  api: string,
) => QuestionsView {
  const pending = "let questionsPending = false"
  assert.ok(polling.includes(pending), "polling.js keeps the dropped questions tick beside the refresh")
  const body = [pending, functionBody(polling, "export async function refreshQuestions()"), "return { refreshQuestions }"].join("\n")
  return new Function("state", "request", "readQuestions", "renderQuestions", "QUESTIONS_API", body) as unknown as (
    state: QuestionsState,
    request: (path: string) => Promise<unknown>,
    readQuestions: (payload: unknown) => unknown,
    renderQuestions: () => void,
    api: string,
  ) => QuestionsView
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

test("polling.js is the module that owns the poll group", () => {
  assert.ok(existsSync(pollingPath), "src/web/public/polling.js exists")
  assert.match(polling, /import \{ state \} from "\.\/store\.js"/, "polling.js takes the shared state from the store instead of copying it")
  assert.match(polling, /export async function pollOnce\(\)/)
  assert.match(polling, /export function refreshPanel\(force\)/)
  assert.match(polling, /export async function refreshQuestions\(\)/)
  assert.match(polling, /export async function refreshMemories\(\)/)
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

test("a busy questions refresh replays the dropped tick exactly once", async () => {
  const state: QuestionsState = { questionsBusy: false, questions: [], questionsLoaded: false, questionsError: false }
  const requests = deferred()
  const view = questionsHarness()(state, pendingRequest(requests), (payload) => (payload as { open?: unknown }).open, () => {}, "/api/questions")
  const first = view.refreshQuestions()
  assert.equal(await view.refreshQuestions(), false, "the busy tick is remembered instead of dropped")
  assert.equal(requests.queue.length, 1, "the busy tick sends no parallel request")
  requests.queue.shift()?.({ open: [{ id: "ask-1" }] })
  assert.equal(await first, true)
  assert.equal(requests.queue.length, 1, "the remembered tick starts one more request once the first settles")
  requests.queue.shift()?.({ open: [{ id: "ask-2" }] })
  await settle()
  assert.deepEqual(
    state.questions.map((item) => item.id),
    ["ask-2"],
  )
  assert.equal(requests.calls, 2, "one dropped tick means one replay, never a loop")
  assert.equal(state.questionsBusy, false)
})

test("an idle questions refresh asks once", async () => {
  const state: QuestionsState = { questionsBusy: false, questions: [], questionsLoaded: false, questionsError: false }
  const requests = deferred()
  const view = questionsHarness()(state, pendingRequest(requests), (payload) => (payload as { open?: unknown }).open, () => {}, "/api/questions")
  const first = view.refreshQuestions()
  assert.equal(requests.queue.length, 1)
  requests.queue.shift()?.({ open: [{ id: "ask-1" }] })
  assert.equal(await first, true)
  await settle()
  assert.equal(requests.calls, 1)
  assert.equal(state.questionsBusy, false)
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
  assert.equal(renders, 2)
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

test("every reference the poll group had survives the move", () => {
  const names = importedNames()
  for (const [name, recorded] of BASELINE) {
    const measured = occurrences(app, name) + occurrences(polling, name) + occurrences(store, name)
    const expected = recorded + (names.includes(name) ? 1 : 0) + (REPLAY.has(name) ? 1 : 0)
    const split = `app.js=${occurrences(app, name)} polling.js=${occurrences(polling, name)} store.js=${occurrences(store, name)}`
    assert.equal(measured, expected, `${name} moved without losing a reference: baseline ${recorded}, ${split}`)
  }
})
