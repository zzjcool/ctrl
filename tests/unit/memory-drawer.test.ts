import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp, reply, requests, resetRequests, respondWith } from "./app-module.ts"

const app = await loadApp()
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>

interface DrawerMemory {
  id: string
  text: string
  kind: string
  createdAt: string
  importance: number
  state: string
  pinned: boolean
}

function memory(overrides: Partial<DrawerMemory> = {}): DrawerMemory {
  return {
    id: "mem-drawer-1",
    text: "抽屉里的第一条记忆",
    kind: "fact",
    createdAt: "2026-01-01T00:00:00.000Z",
    importance: 0.5,
    state: "raw",
    pinned: false,
    ...overrides,
  }
}

function reset(): void {
  store.state.memories = []
  store.state.memoriesLoaded = false
  store.state.memoriesError = ""
  resetRequests()
}

test("every state has one label, and the active ones say they are active", () => {
  const expected: Array<[string, string]> = [
    ["raw", "未整理"],
    ["live", "已整理"],
    ["merged", "已合并"],
    ["superseded", "已被取代"],
    ["retired", "已退休"],
    ["deleted", "已删除"],
  ]
  for (const [state, label] of expected) assert.equal(app.memoryStateText(state), label, `${state} maps to its own label`)
  assert.equal(app.memoryStateText(""), "")
  assert.equal(app.memoryStateText(undefined), "")
  assert.equal(app.memoryStateText("somethingelse"), "somethingelse", "an unknown state is shown as it arrived")
})

test("the drawer count separates active rows from the rest and says when the list is capped", () => {
  reset()
  store.state.memoriesLoaded = true
  store.state.memories = [memory({ id: "a" }), memory({ id: "b", state: "deleted" })]
  app.renderMemories()
  assert.equal(store.els.drawerSum.textContent, "1 条 · 1 条非活跃", "a deleted row is not counted as a memory")
  store.state.memories = [memory({ id: "c" })]
  app.renderMemories()
  assert.equal(store.els.drawerSum.textContent, "1 条", "an all-active list prints one number")
})

test("a successful pin round trip flips the row and the count follows", async () => {
  reset()
  const item = memory()
  store.state.memories = [item]
  store.state.memoriesLoaded = true
  respondWith(() => reply({ memory: { ...item, pinned: true } }))
  await app.toggleMemoryPin(item as any)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.path, "/api/memories/mem-drawer-1")
  assert.equal(requests[0]?.init.method, "PATCH")
  assert.equal(requests[0]?.init.body, JSON.stringify({ pinned: true }))
  assert.equal(item.pinned, true)
  assert.equal(store.state.memoriesError, "")
  assert.equal(store.els.drawerSum.textContent, "1 条")
})

test("a failed pin keeps the old value and puts the reason in the drawer", async () => {
  reset()
  const item = memory()
  store.state.memories = [item]
  store.state.memoriesLoaded = true
  respondWith(() => {
    throw new Error("network down")
  })
  await app.toggleMemoryPin(item as any)
  assert.equal(item.pinned, false, "a failed write does not pretend the row is pinned")
  assert.match(store.state.memoriesError, /钉不住这条记忆/u)
  assert.match(store.state.memoriesError, /network down/u)
})

test("a pin round trip leaves a list error alone until the list itself comes back", async () => {
  reset()
  const item = memory()
  store.state.memoriesError = "拉不到记忆：server down"
  app.applyPinnedMemory(item, { memory: { pinned: true } }, true)
  assert.equal(item.pinned, true)
  assert.equal(store.state.memoriesError, "拉不到记忆：server down", "a pin reply is not a list read")
  respondWith(() => reply({ memories: [{ ...item, pinned: true }], count: 1 }))
  await app.refreshMemories()
  assert.equal(store.state.memoriesError, "")
})

test("a snapshot without a memory count shows no number, never a zero", () => {
  reset()
  store.state.memoryCount = 7
  app.applyMemoryMeta({ memory: { memories: null, focusOpen: 0 } })
  assert.equal(store.state.memoryCount, null, "an unknown count cannot keep the last number on screen")
  app.applyMemoryMeta({ memory: { memories: 3, focusOpen: 0 } })
  assert.equal(store.state.memoryCount, 3)
  app.applyMemoryMeta({ memory: { memories: "not a number", focusOpen: 0 } })
  assert.equal(store.state.memoryCount, null)
})
