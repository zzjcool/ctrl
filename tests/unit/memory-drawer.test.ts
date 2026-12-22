import assert from "node:assert/strict"
import { test } from "node:test"
import { flatText, loadApp, reply, requests, resetRequests, respondWith } from "./app-module.ts"

const app = await loadApp()
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, unknown>

interface DrawerState {
  memories: DrawerMemory[]
  memoriesLoaded: boolean
  memoriesError: string
  memoryCount: number | null
}

interface DrawerEls {
  drawerSum: { textContent: string }
}

function state(): DrawerState {
  return store.state as unknown as DrawerState
}

function els(): DrawerEls {
  return store.els as unknown as DrawerEls
}

interface DrawerMemory {
  id: string
  text: string
  kind: string
  createdAt: string
  importance: number
  state: string
  pinned: boolean
  note?: string
  refs?: number[]
  tags?: string[]
  pointer?: boolean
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
  const current = state()
  current.memories = []
  current.memoriesLoaded = false
  current.memoriesError = ""
  resetRequests()
}

test("the drawer requirement is that all six states read differently, raw and live included", () => {
  const states = ["raw", "live", "merged", "superseded", "retired", "deleted"]
  const labels = states.map((name) => app.memoryStateText(name) as string)
  assert.deepEqual(labels, ["未整理", "已整理", "已合并", "已被取代", "已退休", "已删除"])
  assert.equal(new Set(labels).size, states.length, "no two states share a label")
  assert.notEqual(labels[0], "", "raw is not an unlabelled row any more: the drawer has to show that it is not folded yet")
  assert.notEqual(labels[1], "", "live says it is folded instead of looking like raw")
  assert.equal(app.memoryStateText(""), "")
  assert.equal(app.memoryStateText(undefined), "")
  assert.equal(app.memoryStateText("somethingelse"), "somethingelse", "an unknown state is shown as it arrived")
})

test("the drawer count separates active rows from the rest and says when the list is capped", () => {
  reset()
  state().memoriesLoaded = true
  state().memories = [memory({ id: "a" }), memory({ id: "b", state: "deleted" })]
  app.renderMemories()
  assert.equal(els().drawerSum.textContent, "1 条 · 1 条非活跃", "a deleted row is not counted as a memory")
  state().memories = [memory({ id: "c" })]
  app.renderMemories()
  assert.equal(els().drawerSum.textContent, "1 条", "an all-active list prints one number")
})

test("a successful pin round trip flips the row and the count follows", async () => {
  reset()
  const item = memory()
  state().memories = [item]
  state().memoriesLoaded = true
  respondWith(() => reply({ memory: { ...item, pinned: true } }))
  await app.toggleMemoryPin(item)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.path, "/api/v1/memories/mem-drawer-1")
  assert.equal(requests[0]?.init.method, "PATCH")
  assert.equal(requests[0]?.init.body, JSON.stringify({ pinned: true }))
  assert.equal(item.pinned, true)
  assert.equal(state().memoriesError, "")
  assert.equal(els().drawerSum.textContent, "1 条")
})

test("a failed pin keeps the old value and puts the reason in the drawer", async () => {
  reset()
  const item = memory()
  state().memories = [item]
  state().memoriesLoaded = true
  respondWith(() => {
    throw new Error("network down")
  })
  await app.toggleMemoryPin(item)
  assert.equal(item.pinned, false, "a failed write does not pretend the row is pinned")
  assert.match(state().memoriesError, /置顶这条记忆失败/u)
  assert.match(state().memoriesError, /network down/u)
})

test("a pin round trip leaves a list error alone until the list itself comes back", async () => {
  reset()
  const item = memory()
  state().memoriesError = "拉不到记忆：server down"
  app.applyPinnedMemory(item, { memory: { pinned: true } }, true)
  assert.equal(item.pinned, true)
  assert.equal(state().memoriesError, "拉不到记忆：server down", "a pin reply is not a list read")
  respondWith(() => reply({ memories: [{ ...item, pinned: true }], count: 1 }))
  await app.refreshMemories()
  assert.equal(state().memoriesError, "")
})

test("a snapshot without a memory count shows no number, never a zero", () => {
  reset()
  state().memoryCount = 7
  app.applyMemoryMeta({ memory: { memories: null, focusOpen: 0 } })
  assert.equal(state().memoryCount, null, "an unknown count cannot keep the last number on screen")
  app.applyMemoryMeta({ memory: { memories: 3, focusOpen: 0 } })
  assert.equal(state().memoryCount, 3)
  app.applyMemoryMeta({ memory: { memories: "not a number", focusOpen: 0 } })
  assert.equal(state().memoryCount, null)
})

test("pointer rows keep note, refs and tags after the polling mapper", async () => {
  reset()
  const item = memory({
    id: "ptr-1",
    text: "一句话指针",
    kind: "pointer",
    state: "live",
    note: "一句话指针",
    refs: [14011],
    tags: ["verify"],
    pointer: true,
  })
  respondWith(() => reply({ memories: [item], count: 1 }))
  await app.refreshMemories()
  const row = state().memories[0]
  assert.equal(row?.kind, "pointer")
  assert.deepEqual(row?.refs, [14011])
  assert.deepEqual(row?.tags, ["verify"])
  assert.equal(row?.pointer, true)
  assert.equal(row?.note, "一句话指针")
  const renderedText = flatText(app.memoryItemEl(row))
  assert.match(renderedText, /14011/u)
  assert.match(renderedText, /verify/u)
  assert.doesNotMatch(renderedText, /refs: -/u)
})
