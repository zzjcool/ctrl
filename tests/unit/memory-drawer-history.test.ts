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
  loaded: boolean
}

function state(): DrawerState {
  return store.state as unknown as DrawerState
}

state().loaded = true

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

function rows(): FakeElement[] {
  return ((list().children ?? []) as unknown[]).filter(isElement)
}

function within(root: FakeElement, selector: string): FakeElement[] {
  return root.querySelectorAll(selector) as FakeElement[]
}

interface WriteRow {
  id: string
  at: string
  op: string
  actor: string
  targets: string[]
  createdId: string | null
  rolledBackAt: string | null
  rollbackable: boolean
  isRollback: boolean
  file: string | null
  diff: { added: string[]; removed: string[] } | null
  states: Array<{ id: string; from: string; to: string }>
}

function write(overrides: Partial<WriteRow> = {}): WriteRow {
  return {
    id: "mop-write-1",
    at: "2026-12-08T09:40:00.000Z",
    op: "promote",
    actor: "agent",
    targets: [],
    createdId: null,
    rolledBackAt: null,
    rollbackable: true,
    isRollback: false,
    file: "/root/.ctrl/agents/main/AGENTS.md",
    diff: { added: ["## 部署", "先跑 npm test"], removed: [] },
    states: [],
    ...overrides,
  }
}

function writesHost(): FakeElement {
  const found = element("memory-writes")
  assert.ok(found !== undefined, "index.html carries the recent writes block")
  return found
}

function clickWrites(target: FakeElement): void {
  const handlers = writesHost().handlers.get("click") ?? []
  assert.ok(handlers.length > 0, "the recent writes block has a click handler")
  for (const handler of handlers) handler({ target })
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

test("the recent writes block lists one line per write, with its target and its diff summary", async () => {
  reset([])
  respondWith(() => reply({ count: 1, ops: [write()] }))
  await app.refreshMemoryWrites()
  assert.equal(requests[0]?.path, "/api/v1/memory-ops?limit=20")
  const host = writesHost()
  assert.equal(host.hidden, false)
  const items = within(host, ".memory-write")
  assert.equal(items.length, 1)
  assert.equal(flat(within(items[0], ".memory-kind")[0]), "promote")
  assert.equal(flat(within(items[0], ".memory-write-target")[0]), "AGENTS.md", "the target is the file's basename")
  assert.match(flat(items[0]), /\+2 −0/u, "the diff summary counts the added lines")
  assert.equal(within(items[0], ".memory-diff").length, 0, "the diff stays folded until it is asked for")
  clickWrites(within(items[0], ".memory-write-toggle")[0] as FakeElement)
  await settle()
  const diff = within(writesHost(), ".memory-diff")[0]
  assert.ok(diff !== undefined, "看 diff unfolds the hunks")
  assert.equal(within(diff, ".memory-diff-add").length, 2)
  assert.equal(flat(within(diff, ".memory-diff-add")[0]), "+## 部署")
  assert.equal(within(diff, ".memory-diff-del").length, 0)
})

test("a state move is written out as id: from → to, and a rollback row is labelled as one", async () => {
  reset([])
  respondWith(() =>
    reply({
      count: 2,
      ops: [
        write({ id: "mop-retire", op: "retire", file: null, diff: null, targets: ["mem-x"], states: [{ id: "mem-x", from: "live", to: "retired" }] }),
        write({ id: "mop-undo", op: "rollback", file: null, diff: null, targets: ["mop-retire"], rollbackable: false, isRollback: true }),
      ],
    }),
  )
  await app.refreshMemoryWrites()
  const items = within(writesHost(), ".memory-write")
  assert.equal(items.length, 2)
  assert.match(flat(items[0]), /mem-x: live → retired/u, "a state move names both ends")
  assert.equal(flat(within(items[0], ".memory-write-target")[0]), "mem-x", "with no file the target is the memory id")
  assert.equal(within(items[0], ".memory-write-rollback").length, 1, "an accepted write offers a way back")
  assert.match(flat(items[1]), /撤回/u, "the rollback row says it is one")
  assert.equal(within(items[1], ".memory-write-rollback").length, 0, "a rollback row cannot be rolled back")
  assert.equal(within(items[1], ".memory-write-toggle").length, 0, "no diff, no fold")
})

test("撤回 on a write posts to that op's rollback, then reads the list again", async () => {
  reset([])
  respondWith(() => reply({ count: 1, ops: [write()] }))
  await app.refreshMemoryWrites()
  resetRequests()
  drainToasts()
  respondWith((call) => {
    if (call.path.endsWith("/rollback")) return reply({ rollback: { opId: "mop-write-1", ok: true, replayed: 1 } })
    return reply({ count: 0, ops: [] })
  })
  clickWrites(within(writesHost(), ".memory-write-rollback")[0] as FakeElement)
  await settle()
  await settle()
  const post = requests.find((call) => call.path === "/api/v1/memory-ops/mop-write-1/rollback")
  assert.ok(post !== undefined, "the click reached the rollback endpoint")
  assert.equal(post.init.method, "POST")
  assert.equal(post.init.body, "{}")
  assert.equal(toastText(), "撤回完成：重放 1 个操作")
  assert.equal(requests.filter((call) => call.path === "/api/v1/memory-ops?limit=20").length, 1, "the list is read again after the undo")
  assert.deepEqual(within(writesHost(), ".memory-write"), [], "the undone write left the list")
  assert.equal(writesHost().hidden, true, "an empty list hides the whole block")
})

test("a half finished undo never reads as a green check", async () => {
  reset([])
  respondWith(() => reply({ count: 1, ops: [write()] }))
  await app.refreshMemoryWrites()
  drainToasts()
  respondWith(() => reply({ rollback: { opId: "mop-write-1", ok: false, replayed: 1, reason: "AGENTS.md was edited since" } }))
  clickWrites(within(writesHost(), ".memory-write-rollback")[0] as FakeElement)
  await settle()
  await settle()
  const text = toastText()
  assert.match(text, /撤回只做了一半/u)
  assert.match(text, /AGENTS\.md was edited since/u)
})

test("the memory panel carries no approve and no reject button any more", async () => {
  reset([memory({ id: "mem-history-1", state: "live" })])
  respondWith(() => reply({ count: 1, ops: [write()] }))
  await app.refreshMemoryWrites()
  assert.deepEqual(within(writesHost(), ".memory-approve"), [])
  assert.deepEqual(within(writesHost(), ".memory-reject"), [])
  assert.deepEqual(within(list(), ".memory-approve"), [])
  assert.deepEqual(within(list(), ".memory-reject"), [])
  assert.equal(flat(writesHost()).includes("批准"), false, "the word is gone with the buttons")
})

test("deleting a memory only moves it into a tombstone, and both toasts say it can be undone", async () => {
  reset([memory({ id: "mem-history-1", state: "live" })])
  respondWith(() => reply({ deleted: "mem-history-1", removed: false, state: "deleted" }))
  drainToasts()
  resetRequests()
  const deletes = (): typeof requests => requests.filter((call) => call.path.startsWith("/api/v1/memories/mem-history-1"))
  clickOn(within(rows()[0] as FakeElement, ".memory-del")[0] as FakeElement)
  await settle()
  assert.deepEqual(deletes(), [], "the first click only arms")
  assert.equal(flat(within(rows()[0] as FakeElement, ".memory-del")[0]), "确认删除")
  const armed = toastText()
  assert.match(armed, /删成墓碑/u)
  assert.match(armed, /之后可以撤回/u)
  assert.equal(armed.includes("永久删除"), false, "nothing is called permanent any more")

  clickOn(within(rows()[0] as FakeElement, ".memory-del")[0] as FakeElement)
  await settle()
  assert.equal(deletes().length, 1)
  assert.equal(deletes()[0]?.path, "/api/v1/memories/mem-history-1")
  assert.equal(deletes()[0]?.init.method, "DELETE")
  assert.equal(rows().length, 1, "the tombstone row stays: the delete did not remove it from the list")
  assert.match(toastText(), /已移入墓碑，可以撤回/u)
})

test("a tombstoned row offers 彻底删除, and only the second click purges it", async () => {
  reset([memory({ id: "mem-gone", state: "deleted" })])
  respondWith(() => reply({ purged: "mem-gone", removed: true }))
  const del = within(rows()[0] as FakeElement, ".memory-del")[0] as FakeElement
  assert.equal(flat(del), "彻底删除", "a tombstone row offers the physical purge, not a plain delete")
  drainToasts()
  resetRequests()
  const purges = (): typeof requests => requests.filter((call) => call.path.startsWith("/api/v1/memories/mem-gone"))
  clickOn(del)
  await settle()
  assert.deepEqual(purges(), [], "the first click only arms")
  assert.equal(flat(within(rows()[0] as FakeElement, ".memory-del")[0]), "确认彻底删除")
  assert.match(toastText(), /撤回不了/u)
  clickOn(within(rows()[0] as FakeElement, ".memory-del")[0] as FakeElement)
  await settle()
  assert.equal(purges()[0]?.path, "/api/v1/memories/mem-gone/purge")
  assert.equal(purges()[0]?.init.method, "DELETE")
  assert.deepEqual(rows(), [], "a purged row is gone from the list")
})

test("a refused purge puts the server's reason on the toast", async () => {
  reset([memory({ id: "mem-gone", state: "deleted" })])
  respondWith(() => reply({ error: "memory mem-gone is still referenced by an active merge" }, 409))
  clickOn(within(rows()[0] as FakeElement, ".memory-del")[0] as FakeElement)
  await settle()
  clickOn(within(rows()[0] as FakeElement, ".memory-del")[0] as FakeElement)
  await settle()
  const text = toastText()
  assert.match(text, /彻底删除失败/u)
  assert.match(text, /still referenced by an active merge/u)
})

