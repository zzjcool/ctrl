import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp, reply, requests, resetRequests, respondWith } from "./app-module.ts"

await loadApp()
const router = (await import(new URL("../../src/web/public/router.js", import.meta.url).href)) as Record<string, any>
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>

const FOCUS_ID = "foc-dedupe-1"
const base = "http://127.0.0.1/"

function hashOf(url: unknown): string {
  const text = String(url ?? "")
  const at = text.indexOf("#")
  return at < 0 ? "" : text.slice(at)
}

function focusItem(): Record<string, unknown> {
  return {
    id: FOCUS_ID,
    text: "只打开一次详情",
    title: "只打开一次详情",
    state: "open",
    updatedAt: "2026-12-15T03:00:00.000Z",
    parent: null,
    children: [],
    blockedBy: [],
    jobs: [],
    repo: "ctrl",
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleUntil(check: () => boolean): Promise<void> {
  for (let index = 0; index < 80; index += 1) {
    if (check()) return
    await settle()
  }
}

test("popstate and hashchange for one address run applyAddress once, and a new history depth replays it again", async () => {
  const scope = globalThis as unknown as Record<string, any>
  const win = scope.window
  const location = scope.location
  const listeners = new Map<string, Array<() => void>>()
  let currentState: Record<string, unknown> | null = { depth: 0 }
  const syncUrl = (url: unknown): void => {
    location.hash = hashOf(String(url ?? ""))
    location.href = `${base}${location.hash}`
  }
  const fakeHistory = {
    get state() {
      return currentState
    },
    replaceState(next: Record<string, unknown> | null, _title: string, url: string): void {
      currentState = next && typeof next === "object" ? next : null
      if (typeof url === "string" && url !== "") syncUrl(url)
    },
    pushState(next: Record<string, unknown> | null, _title: string, url: string): void {
      currentState = next && typeof next === "object" ? next : null
      if (typeof url === "string" && url !== "") syncUrl(url)
    },
    back(): void {},
  }
  scope.history = fakeHistory
  win.history = fakeHistory
  win.addEventListener = (type: string, handler: () => void): void => {
    const bucket = listeners.get(type) ?? []
    bucket.push(handler)
    listeners.set(type, bucket)
  }
  const dispatch = (type: string): void => {
    for (const handler of [...(listeners.get(type) ?? [])]) handler()
  }
  store.state.auth.locked = false
  store.state.focus = []
  store.state.answered = []
  store.state.focusLoaded = true
  store.state.focusError = false
  store.state.focusErrorText = ""
  respondWith((call: { path: string }) => {
    if (call.path === `/api/v1/focus/${FOCUS_ID}`) return reply({ item: focusItem() })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: [], total: 0, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [focusItem()], unreadCount: 0, finishedTotal: 0 })
    return reply({})
  })

  router.wireAddress()
  assert.equal(listeners.get("popstate")?.length, 1, "popstate is wired")
  assert.equal(listeners.get("hashchange")?.length, 1, "hashchange is wired")
  assert.equal(listeners.get("popstate")?.[0], listeners.get("hashchange")?.[0], "both events share one replay handler")
  currentState = { depth: 0 }
  syncUrl(`#/focus/${FOCUS_ID}`)
  resetRequests()
  dispatch("popstate")
  dispatch("hashchange")
  await settleUntil(() => requests.some((call) => call.path === `/api/v1/focus/${FOCUS_ID}`))
  await settle()
  const detailGets = () => requests.filter((call) => call.path === `/api/v1/focus/${FOCUS_ID}`).length
  assert.equal(detailGets(), 1, "one navigation produces one detail GET")
  assert.equal(drawer.isFocusDetailOpen(), true, "the detail opened from the first replay")

  await router.applyAddress()
  assert.equal(detailGets(), 1, "a same-address same-depth replay inside the window is ignored")

  assert.equal(router.replayKey("#/focus/x", 0), "#/focus/x|0")
  assert.notEqual(router.replayKey("#/focus/x", 0), router.replayKey("#/focus/x", 1))

  store.state.focusFetched = new Map()
  currentState = { depth: 1 }
  await router.applyAddress()
  assert.equal(detailGets(), 2, "the same hash replays once the history depth changed")
  assert.equal(work.addressState().id, FOCUS_ID)
  drawer.closeFocusDetail()
  work.closeWork()
})
