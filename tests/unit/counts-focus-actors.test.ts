import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import {
  createActorFocus,
  updateActorFocusProgress,
  updateActorFocusState,
  updateActorFocusStatus,
} from "../../src/memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { apiRequest } from "../support/http-gateway.ts"
import { rmTree } from "../support/scratch.ts"
import { element, loadApp, resetTimers, type FakeElement } from "./app-module.ts"

const AGENT = "counts-focus-actors"

const RUNNING_ID = "foc-counts-running"
const IDLE_ID = "foc-counts-idle"
const DONE_ID = "foc-counts-done"

let running: RunningServer

let root = ""

let workspace = ""

function seedRunning(input: { id: string; title: string; repo?: string; stageSummary?: string }): ActorFocusRecord {
  const db = running.ctx.memory.handle()
  assert.ok(db, "memory database is open")
  const record = createActorFocus(db, {
    id: input.id,
    title: input.title,
    goal: `${input.title} goal`,
    ...(input.repo === undefined ? {} : { repo: input.repo }),
    cwd: workspace,
    sessionDir: path.join(workspace, "focus", input.id),
  })
  updateActorFocusStatus(db, input.id, "running")
  if (input.stageSummary !== undefined) {
    updateActorFocusProgress(db, input.id, { stageSummary: input.stageSummary })
  }
  return record
}

function seedIdle(id: string, title: string): ActorFocusRecord {
  const db = running.ctx.memory.handle()
  assert.ok(db, "memory database is open")
  return createActorFocus(db, {
    id,
    title,
    goal: `${title} goal`,
    cwd: workspace,
    sessionDir: path.join(workspace, "focus", id),
  })
}

function seedDone(id: string, title: string): void {
  const db = running.ctx.memory.handle()
  assert.ok(db, "memory database is open")
  createActorFocus(db, {
    id,
    title,
    goal: `${title} goal`,
    cwd: workspace,
    sessionDir: path.join(workspace, "focus", id),
  })
  updateActorFocusStatus(db, id, "running")
  assert.ok(updateActorFocusState(db, id, "done"), "the done actor stays in the ledger")
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-counts-focus-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-counts-focus-work-"))
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    focusRuntime: new FakeFocusActorRuntime(),
  })
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

test("a running focus actor counts as one worker while no leaf job runs", async () => {
  const empty = await apiRequest(running.port, "GET", "/api/v1/counts")
  assert.equal(empty.status, 200, empty.text)
  assert.deepEqual(empty.json.workers, { count: 0, known: true })

  seedRunning({ id: RUNNING_ID, title: "修好登录页", repo: "ctrl", stageSummary: "正在改输入框" })
  const reply = await apiRequest(running.port, "GET", "/api/v1/counts")
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(reply.json.workers, { count: 1, known: true })
})

test("idle and done focus actors never count toward workers", async () => {
  seedIdle(IDLE_ID, "等着人回答的 focus")
  seedDone(DONE_ID, "已经收口的 focus")
  const reply = await apiRequest(running.port, "GET", "/api/v1/counts")
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(reply.json.workers, { count: 1, known: true })
})

test("the jobs list carries a summary for each running focus actor", async () => {
  const reply = await apiRequest(running.port, "GET", "/api/v1/jobs")
  assert.equal(reply.status, 200, reply.text)
  assert.ok(Array.isArray(reply.json.jobs), "the jobs array stays in place")
  const actors = reply.json.focusActors as Array<Record<string, unknown>>
  assert.ok(Array.isArray(actors), "the reply carries focusActors")
  assert.equal(actors.length, 1, "only the running focus actor is listed")
  assert.deepEqual(Object.keys(actors[0]).sort(), [
    "focusId",
    "kind",
    "repo",
    "stageSummary",
    "status",
    "title",
    "updatedAt",
    "usage",
  ])
  assert.equal(actors[0].focusId, RUNNING_ID)
  assert.equal(actors[0].title, "修好登录页")
  assert.equal(actors[0].status, "running")
  assert.equal(actors[0].stageSummary, "正在改输入框")
  assert.equal(actors[0].repo, "ctrl")
  assert.equal(actors[0].kind, "focus_actor")
  assert.equal(typeof actors[0].usage, "object")
  assert.equal(typeof actors[0].updatedAt, "string")
})

test("the worker panel renders a running focus agent root and its title opens the focus", async () => {
  await loadApp()
  const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
  const jobs = (await import(new URL("../../src/web/public/jobs.js", import.meta.url).href)) as Record<string, any>
  const workers = (await import(new URL("../../src/web/public/workers.js", import.meta.url).href)) as Record<string, any>
  const state = store.state as Record<string, any>
  const list = element("worker-list") as FakeElement
  const empty = element("worker-empty") as FakeElement
  const opened: string[] = []
  resetTimers()
  list.replaceChildren()
  workers.wireWorkers({ openFocus: (id: string) => opened.push(id) })
  jobs.applyJobs({
    jobs: [],
    focusActors: [
      {
        focusId: RUNNING_ID,
        title: "修好登录页",
        status: "running",
        stageSummary: "正在改输入框",
        repo: "ctrl",
        usage: { steps: 3, promptTokens: 8_000_000, completionTokens: 1_600_000 },
        updatedAt: "2026-12-14T03:18:16.000Z",
        kind: "focus_actor",
      },
    ],
  })
  assert.equal(state.focusActors.length, 1)
  assert.equal(state.workerCount, 1)
  const rows = list.children.filter((child): child is FakeElement => typeof child === "object" && child !== null)
  assert.equal(rows.length, 1)
  assert.equal(empty.hidden, true, "a running focus actor is not an empty panel")
  const branch = rows[0]
  assert.equal(branch.className, "worker-branch")
  const root = branch.querySelector(".worker-root") as FakeElement
  assert.equal(root.querySelector(".worker-root-label")?.textContent, "focus agent")
  assert.equal(root.querySelector(".worker-root-state")?.textContent, "doing")
  assert.equal(root.querySelector(".worker-root-count")?.textContent, "0 个 worker agent")
  assert.equal(root.querySelector(".worker-root-title")?.textContent, "修好登录页")
  assert.equal(root.querySelector(".worker-root-summary")?.textContent, "正在改输入框")
  const usage = root.querySelector(".worker-root-usage") as FakeElement
  assert.deepEqual(usage.children.map((child) => (child as FakeElement).textContent), ["3 步", "9.6M Token", "ctrl"])
  assert.equal(branch.querySelector(".worker-twigs-empty"), null, "a group with no worker paints no placeholder line")
  assert.equal(root.dataset.focusId, RUNNING_ID)
  assert.equal(branch.querySelector(".worker-root-toggle")?.getAttribute("aria-expanded"), "true")
  for (const handler of (root.handlers.get("click") ?? []) as Array<(event: unknown) => void>) {
    handler({ stopPropagation: () => undefined })
  }
  assert.deepEqual(opened, [RUNNING_ID])
})

test("the worker empty line returns only when jobs and focus actors are both empty", async () => {
  const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
  const jobs = (await import(new URL("../../src/web/public/jobs.js", import.meta.url).href)) as Record<string, any>
  const workers = (await import(new URL("../../src/web/public/workers.js", import.meta.url).href)) as Record<string, any>
  const state = store.state as Record<string, any>
  const list = element("worker-list") as FakeElement
  const empty = element("worker-empty") as FakeElement
  state.focus = []
  resetTimers()
  list.replaceChildren()
  jobs.applyJobs({ jobs: [], focusActors: [] })
  assert.equal(list.children.length, 0)
  assert.equal(empty.hidden, false)
  jobs.applyJobs({
    jobs: [{ id: "job-1", state: "running", task: "干点活", startedAt: "2026-12-14T03:18:16.000Z", elapsedMs: 1 }],
    focusActors: [],
  })
  assert.equal(state.workerCount, 1)
  assert.equal(empty.hidden, true)
  assert.equal(list.children.length, 1)
  workers.renderWorkers([])
})
