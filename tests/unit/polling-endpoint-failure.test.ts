import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const pollingJs = moduleText("polling.js")
const jobsJs = moduleText("jobs.js")
const webUtilsJs = moduleText("web-utils.js")

const JOB_ID = "20261209T005105Z-f79953"

class FakeEl {
  readonly tagName: string
  className = ""
  type = ""
  title = ""
  hidden = false
  owner: FakeEl | null = null
  private text = ""
  readonly children: FakeEl[] = []
  readonly dataset: Record<string, string> = {}
  readonly attributes: Record<string, string> = {}
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()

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

  get parentElement(): FakeEl | null {
    return this.owner
  }

  append(...nodes: FakeEl[]): void {
    for (const node of nodes) node.owner = this
    this.children.push(...nodes)
  }

  appendChild(node: FakeEl): FakeEl {
    this.append(node)
    return node
  }

  replaceChildren(...nodes: FakeEl[]): void {
    this.children.length = 0
    this.append(...nodes)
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
    for (const handler of this.listeners.get("click") ?? []) handler({ stopPropagation() {}, preventDefault() {} })
  }

  matches(className: string): boolean {
    return this.className.split(/\s+/).includes(className)
  }

  find(predicate: (node: FakeEl) => boolean): FakeEl | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const hit = child.find(predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
}

const fakeDocument = {
  createElement(tag: string) {
    return new FakeEl(tag)
  },
}

function functionBody(source: string, signature: string): string {
  const at = source.indexOf(signature)
  assert.ok(at >= 0, `the module is missing ${signature}`)
  const open = source.indexOf("{", at)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) {
      const text = source.slice(at, index + 1)
      return text.startsWith("export ") ? text.slice("export ".length) : text
    }
  }
  assert.fail(`${signature} never closes`)
}

function lineSource(source: string, head: string): string {
  const match = new RegExp(`^${head} = .*$`, "m").exec(source)
  assert.ok(match !== null, `the module is missing ${head}`)
  return match[0]
}

const POLL_ENV = [
  "api",
  "request",
  "setConnected",
  "startStream",
  "applyTurn",
  "appendEvents",
  "trimTimeline",
  "scheduleStickToBottom",
  "releasePartialHold",
  "numberOf",
  "applyDevMode",
  "applyAutonomy",
  "applyProposals",
  "noteProposalsFailure",
  "refreshPanel",
  "revealFlush",
  "flushQueue",
  "refreshHead",
  "updateHead",
  "updateEmpty",
  "syncRunPanel",
  "updateComposer",
  "renderFocusCards",
  "schedulePoll",
  "toast",
  "POLL_IDLE_MS",
  "POLL_RUNNING_MS",
  "POLL_CATCHUP_MS",
  "POLL_STUCK_MS",
  "JOBS_API",
  "PROPOSALS_API",
  "DEV_MODE_API",
  "AUTONOMY_API",
  "applyVersion",
  "VERSION_API",
  "VERSION_POLL_MS",
]

interface PollView {
  pollOnce: () => Promise<void>
}

const pollExtracts = [
  lineSource(pollingJs, "let polling"),
  lineSource(pollingJs, "let pollCycle"),
  lineSource(pollingJs, "let pollingSince"),
  lineSource(pollingJs, "let surfacedTurnError"),
  lineSource(pollingJs, "let versionCheckedAt"),
  lineSource(pollingJs, "const PARTIAL_SETTLE_GRACE_MS"),
  lineSource(pollingJs, "let partialSettleSince"),
  lineSource(pollingJs, "let partialSettlePolls"),
  functionBody(pollingJs, "function turnAborted"),
  functionBody(pollingJs, "function awaitingDurableMessage"),
  functionBody(pollingJs, "function settlePendingNow"),
  functionBody(pollingJs, "function pollStep"),
  functionBody(webUtilsJs, "function el"),
  functionBody(webUtilsJs, "function oneLine"),
  functionBody(webUtilsJs, "function retryButton"),
  functionBody(jobsJs, "function readJobs"),
  functionBody(jobsJs, "function workerCardSignature"),
  lineSource(jobsJs, "let lastWorkerCardSig"),
  functionBody(jobsJs, "function applyJobs"),
  functionBody(jobsJs, "function noteJobsFailure"),
  functionBody(pollingJs, "export async function pollOnce()"),
]

function pollView(env: Record<string, unknown>, state: Record<string, unknown>, els: Record<string, unknown>): PollView {
  const source = [
    `const { ${POLL_ENV.join(", ")} } = env`,
    ...pollExtracts,
    "return { pollOnce }",
  ].join("\n\n")
  const build = new Function(
    "document",
    "state",
    "els",
    "env",
    "applyJobToCard",
    "toDate",
    source,
  ) as (
    document: unknown,
    state: unknown,
    els: unknown,
    env: Record<string, unknown>,
    applyJobToCard: () => void,
    toDate: (value: unknown) => Date | null,
  ) => PollView
  return build(fakeDocument, state, els, env, () => {}, (value) => (typeof value === "string" ? new Date(value) : null))
}

const JOB = { id: JOB_ID, state: "running", task: "修登录", startedAt: "2026-12-09T00:51:05.000Z", elapsedMs: 3000 }

interface Reply {
  jobs?: unknown
  devMode?: unknown
  autonomy?: unknown
  version?: unknown
  events?: unknown
}

interface World {
  pollOnce: () => Promise<void>
  state: Record<string, unknown>
  els: Record<string, FakeEl>
  connections: boolean[]
  devModeApplied: unknown[]
  autonomyApplied: unknown[]
  versionApplied: unknown[]
  paths: string[]
  scheduled: number[]
}

function requests(reply: Reply, paths: string[]): (path: string) => Promise<unknown> {
  return async (path: string) => {
    paths.push(path)
    const table: Record<string, unknown> = {
      "/api/jobs": reply.jobs,
      "/api/dev-mode": reply.devMode,
      "/api/autonomy": reply.autonomy,
      "/api/version": reply.version,
    }
    if (!(path in table)) throw new Error(`unexpected path ${path}`)
    if (table[path] === undefined) throw new Error(`${path} down`)
    return table[path]
  }
}

function world(reply: Reply, eventsApi?: () => Promise<unknown>): World {
  const els: Record<string, FakeEl> = {}
  const state: Record<string, unknown> = {
    since: 0,
    errors: 0,
    eventCount: 0,
    stickToBottom: false,
    auth: { locked: false },
    turn: { running: false },
    workerCount: 0,
    workersLoaded: false,
    workerJobs: [],
    jobs: new Map(),
    jobsError: false,
  }
  const connections: boolean[] = [], scheduled: number[] = []
  const devModeApplied: unknown[] = []
  const autonomyApplied: unknown[] = []
  const versionApplied: unknown[] = []
  const paths: string[] = []
  const env: Record<string, unknown> = {
    api: async () => {
      if (eventsApi !== undefined) return eventsApi()
      if (reply.events === undefined) throw new Error("events down")
      return reply.events
    },
    request: requests(reply, paths),
    setConnected: (on: boolean) => connections.push(on),
    startStream: () => null,
    applyTurn: () => {},
    appendEvents: () => {},
    trimTimeline: () => {},
    scheduleStickToBottom: () => {},
    releasePartialHold: () => {},
    numberOf: (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null),
    applyDevMode: (data: unknown) => devModeApplied.push(data),
    applyAutonomy: (data: unknown) => autonomyApplied.push(data),
    applyVersion: (data: unknown) => versionApplied.push(data),
    refreshPanel: () => {},
    renderFocusCards: () => {},
    revealFlush: () => {},
    flushQueue: () => {},
    refreshHead: () => {},
    updateHead: () => {},
    updateEmpty: () => {},
    syncRunPanel: () => {},
    updateComposer: () => {},
    schedulePoll: (ms: number) => scheduled.push(ms),
    toast: () => {},
    POLL_IDLE_MS: 3000,
    POLL_RUNNING_MS: 1000,
    POLL_CATCHUP_MS: 500,
    POLL_STUCK_MS: 30_000,
    JOBS_API: "/api/jobs",
    DEV_MODE_API: "/api/dev-mode",
    AUTONOMY_API: "/api/autonomy",
    VERSION_API: "/api/version",
    VERSION_POLL_MS: 30_000,
  }
  const view = pollView(env, state, els)
  return {
    pollOnce: view.pollOnce,
    state,
    els,
    connections,
    devModeApplied,
    autonomyApplied,
    versionApplied,
    paths,
    scheduled,
  }
}

const LIVE = { turn: { running: false }, events: [], total: 0 }

test("a jobs read that fails flags the job list without turning the connection red", async () => {
  const w = world({ jobs: undefined, devMode: { devMode: false }, autonomy: { paused: false }, events: LIVE })
  await w.pollOnce()
  assert.equal(w.state.jobsError, true, "the jobs flag says the list could not be read")
  assert.deepEqual(w.connections, [true], "a broken side endpoint leaves the connection alone")
})

test("a jobs read that comes back takes the flag away and keeps the jobs", async () => {
  const w = world({ jobs: undefined, devMode: { devMode: false }, autonomy: { paused: false }, events: LIVE })
  await w.pollOnce()
  assert.equal(w.state.jobsError, true)
  const recovered = world({ jobs: { jobs: [JOB] }, devMode: { devMode: false }, autonomy: { paused: false }, events: LIVE })
  recovered.state.jobsError = true
  recovered.state.workerJobs = []
  await recovered.pollOnce()
  assert.equal(recovered.state.jobsError, false, "a good read clears the stale flag")
  const jobs = recovered.state.workerJobs as Array<Record<string, unknown>>
  assert.deepEqual(jobs.map((job) => job.id), [JOB_ID], "the cards read the fresh jobs list")
  assert.equal(recovered.state.workersLoaded, true)
})

test("all three side endpoints failing is still a live connection", async () => {
  const w = world({ events: LIVE })
  await w.pollOnce()
  assert.deepEqual(w.connections, [true], "the events stream answered, so the dot keeps saying connected")
  assert.equal(w.state.errors, 0, "a side endpoint's failure is not the connection's error count")
})

test("a failed events read is the connection, and it is the only channel that turns red", async () => {
  const w = world({ jobs: { jobs: [] }, devMode: { devMode: false }, autonomy: { paused: false }, events: undefined })
  await w.pollOnce()
  assert.deepEqual(w.connections, [false], "the events stream is what the dot reports, and it failed")
  assert.equal(w.state.errors, 1, "the poll's backoff counts the connection's own failures")
})

test("the two switches stay quiet, because reading them again is what acting on them does", async () => {
  const w = world({ jobs: { jobs: [] }, devMode: undefined, autonomy: undefined, events: LIVE })
  await w.pollOnce()
  assert.deepEqual(w.devModeApplied, [null], "a failed dev-mode read applies nothing, so the row keeps its last confirmed value")
  assert.deepEqual(w.autonomyApplied, [null], "and the autonomy switch keeps its last confirmed value the same way")
  assert.deepEqual(w.connections, [true])
})

test("a poll attempted while one is in flight re-arms the next tick instead of dropping it", async () => {
  const w = world({ jobs: { jobs: [] }, devMode: { devMode: false }, autonomy: { paused: false }, events: LIVE }, () => new Promise<never>(() => undefined))
  void w.pollOnce()
  await w.pollOnce()
  assert.deepEqual(w.scheduled, [3000], "the dropped attempt leaves a tick armed, so a stuck cycle cannot silence every later poll")
})

test("a poll that never settles stops holding the guard once the watchdog passes", async () => {
  let calls = 0
  const w = world({ jobs: { jobs: [] }, devMode: { devMode: false }, autonomy: { paused: false }, events: LIVE }, () => {
    calls += 1
    return calls === 1 ? new Promise<never>(() => undefined) : Promise.resolve(LIVE)
  })
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  try {
    void w.pollOnce()
    clock += 60_000
    await w.pollOnce()
    assert.equal(calls, 2, "the watchdog frees the guard, so a fresh cycle really runs")
    assert.deepEqual(w.connections, [true], "the recovered cycle answered")
  } finally {
    Date.now = realNow
  }
})

test("a locked panel stays quiet until an outside tick finds it unlocked", async () => {
  const w = world({ jobs: { jobs: [] }, devMode: { devMode: false }, autonomy: { paused: false }, events: LIVE })
  w.state.auth = { locked: true }
  await w.pollOnce()
  assert.deepEqual(w.scheduled, [], "locking the panel stops the poll loop instead of spinning an idle tick chain")
  assert.deepEqual(w.connections, [], "a locked attempt fetches nothing")
  w.state.auth = { locked: false }
  await w.pollOnce()
  assert.deepEqual(w.connections, [true], "the next outside tick after unlocking runs a real cycle")
})

test("a superseded cycle settling late does not touch the live cycle's lamp, error count or timer", async () => {
  let calls = 0
  const gate: { reject: ((error: unknown) => void) | null } = { reject: null }
  const w = world({ jobs: { jobs: [] }, devMode: { devMode: false }, autonomy: { paused: false }, events: LIVE }, () => {
    calls += 1
    if (calls === 1) {
      return new Promise<unknown>((_resolve, reject) => {
        gate.reject = reject
      })
    }
    return Promise.resolve(LIVE)
  })
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  try {
    const first = w.pollOnce()
    clock += 60_000
    await w.pollOnce()
    assert.deepEqual(w.connections, [true], "the live cycle answered")
    const scheduledAfterLive = w.scheduled.length
    assert.equal(w.state.errors, 0)
    gate.reject?.(new Error("late failure"))
    await first
    assert.deepEqual(w.connections, [true], "the stale cycle did not turn the lamp red over the live cycle")
    assert.equal(w.state.errors, 0, "the stale cycle did not charge the shared error count")
    assert.equal(w.scheduled.length, scheduledAfterLive, "the stale cycle did not re-arm the timer over the live cycle's tick")
  } finally {
    Date.now = realNow
  }
})

test("the poll reads the build version on its own slow cadence and hands it to the banner", async () => {
  const w = world({
    jobs: { jobs: [] },
    devMode: { devMode: false },
    autonomy: { paused: false },
    version: { build: "abc1234" },
    events: LIVE,
  })
  await w.pollOnce()
  assert.deepEqual(w.versionApplied, [{ build: "abc1234" }], "the first poll reads the build and offers it to the banner")
  assert.equal(w.paths.filter((entry) => entry === "/api/version").length, 1)
  await w.pollOnce()
  assert.equal(w.paths.filter((entry) => entry === "/api/version").length, 1, "a poll inside the 30s window skips the version read")
  assert.deepEqual(w.versionApplied, [{ build: "abc1234" }], "and does not re-apply a stale read")
})
