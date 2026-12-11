import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, isElement, loadApp, reply, requests, resetRequests, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

const app = await loadApp()
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, unknown>
const drawerUrl = new URL("../../src/web/public/memory-drawer.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as { wireMemoryDrawer: (host: Record<string, unknown>) => boolean }

function wire(): boolean {
  return drawer.wireMemoryDrawer({ refreshMemories: () => false, refreshPanel: () => false })
}

interface MemoryRow {
  id: string
  text: string
  kind: string
  createdAt: string
  importance: number
  state: string
  pinned: boolean
  intoId?: string
  reason?: Record<string, unknown>
}

interface DrawerState {
  memories: MemoryRow[]
  memoriesLoaded: boolean
  memoriesError: string
  drawerQuery: string
  drawerAll: boolean
}

function state(): DrawerState {
  return store.state as unknown as DrawerState
}

function memory(overrides: Partial<MemoryRow> = {}): MemoryRow {
  return {
    id: "mem-history-1",
    text: "the cache TTL is 300 seconds",
    kind: "fact",
    createdAt: "2026-12-08T09:00:00.000Z",
    importance: 0.5,
    state: "raw",
    pinned: false,
    ...overrides,
  }
}

const flat = flatText

function toastHost(): FakeElement {
  const host = element("toast")
  assert.ok(host, "index.html carries the toast live region")
  return host
}

function drainToasts(): void {
  for (let round = 0; round < 4 && toastHost().children.length > 0; round += 1) tick(4000)
}

function toastText(): string {
  const host = toastHost()
  return flat(host.lastElementChild)
}

function list(): FakeElement {
  const found = element("memory-list")
  assert.ok(found !== undefined, "index.html carries the memory list")
  return found
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function clickOn(target: FakeElement): void {
  const handlers = list().handlers.get("click") ?? []
  assert.ok(handlers.length > 0, "the memory list has a click handler")
  for (const handler of handlers) handler({ target })
}

function clickProposal(target: FakeElement): void {
  const host = element("memory-proposals")
  assert.ok(host !== undefined, "index.html carries the proposal block")
  const handlers = host.handlers.get("click") ?? []
  assert.ok(handlers.length > 0, "the proposal block has a click handler")
  for (const handler of handlers) handler({ target })
}

function rows(): FakeElement[] {
  return ((list().children ?? []) as unknown[]).filter(isElement)
}

function within(root: FakeElement, selector: string): FakeElement[] {
  return root.querySelectorAll(selector) as FakeElement[]
}

function reset(items: MemoryRow[]): void {
  drainToasts()
  app.__resetMemoryDrawerForTests()
  const current = state()
  current.memories = items
  current.memoriesLoaded = true
  current.memoriesError = ""
  resetRequests()
  assert.equal(wire(), true, "a reset drawer can be wired again")
  app.renderMemories()
}

test("every row carries its state word, and a row that moved on says where and why", () => {
  reset([
    memory({ id: "a", state: "raw" }),
    memory({
      id: "b",
      state: "superseded",
      intoId: "mem-new",
      reason: { op: "supersede", evidence: ["a"], note: "the new row covers it" },
    }),
  ])
  const [first, second] = rows()
  assert.equal(flat(within(first, ".memory-flag")[0]), "未整理", "raw says it is not folded yet")
  assert.equal(flat(within(second, ".memory-flag")[0]), "已被取代")
  const note = within(second, ".memory-note")[0]
  assert.ok(note !== undefined, "a row with a destination and a reason carries a note line")
  const text = flat(note)
  assert.match(text, /→ mem-new/u)
  assert.match(text, /supersede/u)
  assert.match(text, /the new row covers it/u)
  assert.match(text, /证据 a/u)
  assert.equal(within(first, ".memory-note").length, 0, "a fresh raw row has nothing to explain")
})

test("the history button asks for the ops of that row and lists them with their verdict", async () => {
  reset([memory({ id: "mem-history-1" })])
  respondWith(() =>
    reply({
      id: "mem-history-1",
      count: 2,
      ops: [
        { id: "mop-a", runId: "run-1", at: "2026-12-08T09:10:00.000Z", op: "keep", actor: "compactor", targets: ["mem-history-1"], createdId: null, accepted: true, rejectReason: null, rolledBackAt: null, rollbackable: true },
        { id: "mop-b", runId: "run-1", at: "2026-12-08T09:11:00.000Z", op: "merge", actor: "compactor", targets: ["mem-history-1"], createdId: null, accepted: false, rejectReason: "the new text drops number 300", rolledBackAt: null, rollbackable: false },
      ],
    }),
  )
  await app.toggleMemoryOps("mem-history-1")
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.path, "/api/v1/memories/mem-history-1/ops")
  assert.equal(requests[0]?.init.method, "GET")
  const ops = within(rows()[0], ".memory-op")
  assert.equal(ops.length, 2)
  assert.equal(flat(within(ops[0], ".memory-kind")[0]), "keep")
  assert.equal(within(ops[0], ".memory-op-rollback").length, 1, "an accepted op offers a rollback")
  assert.equal(within(ops[0], ".memory-op-rollback")[0]?.dataset.opId, "mop-a")
  assert.equal(within(ops[1], ".memory-op-rollback").length, 0, "a rejected op has nothing to undo")
  assert.match(flat(ops[1]), /被拒/u)
  assert.match(flat(ops[1]), /the new text drops number 300/u)
})

test("a rollback from the drawer posts to the human endpoint and says what it replayed", async () => {
  reset([memory({ id: "mem-history-1", state: "live" })])
  respondWith(() => reply({ rollback: { opId: "mop-a", ok: true, replayed: 1 } }))
  await app.rollbackMemoryOp("mem-history-1", "mop-a")
  const post = requests.find((call) => call.path.startsWith("/api/v1/memory-ops/"))
  assert.ok(post !== undefined, "the drawer calls the memory-ops endpoint")
  assert.equal(post.path, "/api/v1/memory-ops/mop-a/rollback")
  assert.equal(post.init.method, "POST")
  assert.equal(toastText(), "回滚完成：重放 1 个操作")
})

test("a refused rollback keeps the reason on the toast instead of pretending it worked", async () => {
  reset([memory({ id: "mem-history-1", state: "live" })])
  respondWith(() => reply({ error: "op mop-a was already rolled back at 2026-12-08T09:20:00.000Z" }, 409))
  await app.rollbackMemoryOp("mem-history-1", "mop-a")
  const toast = toastText()
  assert.match(toast, /回滚失败/u)
  assert.match(toast, /already rolled back/u)
})

test("pending proposals arrive with their paste text and a decision button each", async () => {
  app.__resetMemoryDrawerForTests()
  resetRequests()
  respondWith(() =>
    reply({
      count: 2,
      pending: 2,
      proposals: [
        { id: "mprop-1", runId: "run-1", at: "2026-12-08T09:30:00.000Z", op: "retire", actor: "compactor", targets: ["mem-x"], evidence: ["mem-y"], status: "pending", decidedAt: null, note: null, paste: null },
        { id: "mprop-2", runId: "run-1", at: "2026-12-08T09:31:00.000Z", op: "promote", actor: "compactor", targets: [], evidence: ["mem-z"], status: "pending", decidedAt: null, note: null, paste: { section: "部署", text: "先跑 npm test" } },
      ],
    }),
  )
  await app.refreshMemoryProposals()
  assert.equal(requests[0]?.path, "/api/v1/memory-proposals?status=pending")
  const host = element("memory-proposals")
  assert.ok(host !== undefined, "index.html carries the proposal block")
  assert.equal(host.hidden, false)
  const items = host.querySelectorAll(".memory-proposal") as FakeElement[]
  assert.equal(items.length, 2)
  assert.equal(flat(host).includes("先跑 npm test"), true, "the agents_md paste text is on screen, not hidden in a title")
  assert.equal(flat(host).includes("部署"), true, "and the section it belongs to")
  assert.equal((host.querySelectorAll(".memory-approve") as FakeElement[]).length, 2)
  assert.equal((host.querySelectorAll(".memory-reject") as FakeElement[]).length, 2)
})

test("approving an agents_md proposal repeats the paste block for the human", async () => {
  app.__resetMemoryDrawerForTests()
  resetRequests()
  respondWith(() =>
    reply({
      count: 1,
      pending: 1,
      proposals: [
        { id: "mprop-2", runId: null, at: "2026-12-08T09:31:00.000Z", op: "promote", actor: "compactor", targets: [], evidence: [], status: "pending", decidedAt: null, note: null, paste: { section: "部署", text: "先跑 npm test" } },
      ],
    }),
  )
  await app.refreshMemoryProposals()
  respondWith(() => reply({ proposal: { id: "mprop-2", status: "approved" }, result: null, paste: { section: "部署", text: "先跑 npm test" }, alreadyDecided: false }))
  await app.decideProposal("mprop-2", "approve")
  const post = requests.find((call) => call.path.includes("/approve"))
  assert.ok(post !== undefined, "the drawer calls the approve endpoint")
  assert.equal(post.path, "/api/v1/memory-proposals/mprop-2/approve")
  assert.equal(post.init.method, "POST")
  const host = element("memory-proposals")
  assert.ok(host !== undefined, "index.html carries the proposal block")
  const text = flat(host)
  assert.match(text, /已批准，把下面的内容手工粘进 AGENTS.md/u)
  assert.match(text, /先跑 npm test/u)
  assert.equal((host.querySelectorAll(".memory-proposal") as FakeElement[]).length, 0, "the decided proposal left the pending list")
})

test("clicking the history button on a row loads that row's ops, and the drawer paints them", async () => {
  reset([memory({ id: "mem-history-1" })])
  respondWith(() =>
    reply({
      id: "mem-history-1",
      count: 1,
      ops: [
        { id: "mop-a", runId: "run-1", at: "2026-12-08T09:10:00.000Z", op: "keep", actor: "compactor", targets: ["mem-history-1"], createdId: null, accepted: true, rejectReason: null, rolledBackAt: null, rollbackable: true },
      ],
    }),
  )
  const button = within(rows()[0], ".memory-history")[0]
  assert.ok(button !== undefined, "every row carries a history button")
  clickOn(button)
  await settle()
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.path, "/api/v1/memories/mem-history-1/ops")
  assert.equal(requests[0]?.init.method, "GET")
  const ops = within(rows()[0], ".memory-op")
  assert.equal(ops.length, 1, "the row now lists the op the click asked for")
  assert.equal(flat(within(ops[0], ".memory-kind")[0]), "keep")
})

test("the delete button arms on the first click and only the second one sends the DELETE", async () => {
  reset([memory({ id: "mem-history-1" })])
  respondWith(() => reply({ deleted: "mem-history-1", removed: true }))
  const armed = within(rows()[0] as FakeElement, ".memory-del")[0]
  assert.ok(armed !== undefined, "every row carries a delete button")
  clickOn(armed)
  await settle()
  assert.equal(requests.length, 0, "the first click only arms: nothing is deleted yet")
  assert.equal(flat(within(rows()[0] as FakeElement, ".memory-del")[0]), "确认删除")
  assert.match(toastText(), /永久删除，不能恢复/u)

  clickOn(within(rows()[0] as FakeElement, ".memory-del")[0] as FakeElement)
  await settle()
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.path, "/api/v1/memories/mem-history-1")
  assert.equal(requests[0]?.init.method, "DELETE")
  assert.deepEqual(rows(), [], "the row left the list")
})

test("clicking rollback on an op posts to the human endpoint and the toast says what was replayed", async () => {
  reset([memory({ id: "mem-history-1", state: "live" })])
  respondWith(() =>
    reply({
      id: "mem-history-1",
      count: 1,
      ops: [
        { id: "mop-a", runId: "run-1", at: "2026-12-08T09:10:00.000Z", op: "keep", actor: "compactor", targets: ["mem-history-1"], createdId: null, accepted: true, rejectReason: null, rolledBackAt: null, rollbackable: true },
      ],
    }),
  )
  await app.toggleMemoryOps("mem-history-1")
  resetRequests()
  const undo = within(rows()[0], ".memory-op-rollback")[0]
  assert.ok(undo !== undefined, "an accepted op offers a rollback button")
  respondWith(() => reply({ rollback: { opId: "mop-a", ok: true, replayed: 1 } }))
  clickOn(undo)
  await settle()
  const post = requests.find((call) => call.path.startsWith("/api/v1/memory-ops/"))
  assert.ok(post !== undefined, "the click reached the rollback endpoint")
  assert.equal(post.path, "/api/v1/memory-ops/mop-a/rollback")
  assert.equal(post.init.method, "POST")
  assert.equal(toastText(), "回滚完成：重放 1 个操作")
})

test("clicking approve on a proposal posts to that proposal and says it was approved", async () => {
  drainToasts()
  app.__resetMemoryDrawerForTests()
  resetRequests()
  respondWith(() =>
    reply({
      count: 1,
      pending: 1,
      proposals: [
        { id: "mprop-1", runId: null, at: "2026-12-08T09:30:00.000Z", op: "retire", actor: "compactor", targets: ["mem-x"], evidence: [], status: "pending", decidedAt: null, note: null, paste: null },
      ],
    }),
  )
  await app.refreshMemoryProposals()
  const host = element("memory-proposals")
  assert.ok(host !== undefined, "index.html carries the proposal block")
  assert.equal(wire(), true)
  const approve = (host.querySelectorAll(".memory-approve") as FakeElement[])[0]
  assert.ok(approve !== undefined, "the pending proposal carries an approve button")
  resetRequests()
  respondWith(() => reply({ proposal: { id: "mprop-1", status: "approved" }, result: null, paste: null, alreadyDecided: false }))
  clickProposal(approve)
  await settle()
  const post = requests.find((call) => call.path.includes("/approve"))
  assert.ok(post !== undefined, "the click reached the approve endpoint")
  assert.equal(post.path, "/api/v1/memory-proposals/mprop-1/approve")
  assert.equal(post.init.method, "POST")
  assert.equal(toastText(), "提案已批准")
})

test("a second approve says the proposal is already approved instead of claiming it was approved again", async () => {
  drainToasts()
  app.__resetMemoryDrawerForTests()
  resetRequests()
  respondWith(() => reply({ proposal: { id: "mprop-1", status: "approved" }, result: null, paste: null, alreadyDecided: true }))
  await app.decideProposal("mprop-1", "approve")
  assert.equal(toastText(), "提案已批准，没有重复执行")
})

test("a second reject says the proposal is already rejected instead of claiming it was approved", async () => {
  drainToasts()
  app.__resetMemoryDrawerForTests()
  resetRequests()
  respondWith(() => reply({ proposal: { id: "mprop-1", status: "rejected" }, result: null, paste: null, alreadyDecided: true }))
  await app.decideProposal("mprop-1", "reject")
  assert.equal(toastText(), "提案已拒绝，没有重复执行")
})

test("a rollback the server reports as half finished is a failure on the toast, with its reason", async () => {
  reset([memory({ id: "mem-history-1", state: "live" })])
  respondWith(() =>
    reply({ error: "1 profile write(s) failed after the database was already rolled back: run the rollback again" }, 500),
  )
  await app.rollbackMemoryOp("mem-history-1", "mop-a")
  const toast = toastText()
  assert.match(toast, /回滚失败/u)
  assert.match(toast, /profile write/u)
})

test("a 200 whose summary says it is not ok still never reads as a green check", async () => {
  reset([memory({ id: "mem-history-1", state: "live" })])
  respondWith(() =>
    reply({ rollback: { opId: "mop-a", ok: false, replayed: 1, reason: "the rollback itself could not be written to memory_ops" } }),
  )
  await app.rollbackMemoryOp("mem-history-1", "mop-a")
  const toast = toastText()
  assert.match(toast, /回滚只做了一半/u)
  assert.match(toast, /could not be written/u)
})
