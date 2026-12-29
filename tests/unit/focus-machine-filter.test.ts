import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, requests, resetRequests, resetTimers, respondWith, type FakeElement } from "./app-module.ts"

const scope = globalThis as unknown as Record<string, any>
const app = await loadApp()
const win = scope.window as Record<string, any>
const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
const filter = await moduleOf("focus-machine-filter.js")
const search = await moduleOf("focus-search.js")

const NOW = "2026-12-20T09:00:00.000Z"
const GPU = "mach-e2e-gpu"
const MAC = "mach-e2e-mac"

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function fire(node: FakeElement, type: string): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, stopPropagation: () => undefined })
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleMany(count = 6): Promise<void> {
  for (let index = 0; index < count; index += 1) await settle()
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 80; index += 1) {
    if (check()) return
    await settle()
  }
  assert.fail(`timed out waiting for ${label}`)
}

function rows(id: string): string[] {
  return (nodes(id).children as FakeElement[]).filter((child) => child && child.dataset).map((child) => String(child.dataset.id))
}

function focusItem(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, text: `事项 ${id}`, title: `标题 ${id}`, state: "open", updatedAt: NOW, parent: null, children: [], ...extra }
}

function machinesReply(): Record<string, unknown> {
  const machine = (id: string, name: string) => ({ id, name, kind: "ssh", host: "127.0.0.1", port: 22, username: "root", tags: [], state: "unknown" })
  return reply({ machines: [machine(GPU, "GPU"), machine(MAC, "Mac")] })
}

test("stored machine filters ignore legacy local defaults and URL machine wins", () => {
  assert.equal(filter.parseStoredFocusMachineFilter("local"), null)
  assert.equal(filter.parseStoredFocusMachineFilter("all"), null)
  assert.equal(filter.parseStoredFocusMachineFilter("\"local\""), null)
  assert.equal(filter.parseStoredFocusMachineFilter("mach-legacy-remote"), "mach-legacy-remote")
  assert.equal(filter.parseStoredFocusMachineFilter(JSON.stringify({ v: 2, machine: "local" })), "local")
  assert.equal(filter.parseStoredFocusMachineFilter(JSON.stringify({ v: 2, machine: GPU })), GPU)
  assert.equal(filter.parseStoredFocusMachineFilter(""), null)
  assert.equal(filter.focusMachineFilterFromUrl("?machine=mach-1&q=x"), "mach-1")
  assert.equal(filter.focusMachineFilterFromUrl("?machine=all"), "")
  assert.equal(filter.focusMachineFilterFromUrl("?machine="), "")
  assert.equal(filter.focusMachineFilterFromUrl("?machine=local"), "local")
  assert.equal(filter.focusMachineFilterFromUrl("?q=x"), null)
  assert.equal(filter.focusMachineFilterFromUrl(""), null)
})

async function setupFilterFixture(): Promise<Record<string, any>> {
  resetTimers()
  win.localStorage.removeItem("ctrl-focus-machine-filter")
  store.state.focusMachineFilter = ""
  store.state.focus = []
  store.state.focusLoaded = false
  store.state.focusError = false
  store.state.focusQuery = ""
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneCursor = null
  store.state.focusDoneTotal = 0
  store.state.focusDoneLoaded = false
  store.state.focusDoneLoading = false
  store.state.focusDoneError = false
  for (const id of ["focus-list", "focus-run", "focus-unread", "focus-done-list"]) nodes(id).children.length = 0
  const select = nodes("focus-machine-filter")
  select.value = ""
  const localLive = focusItem("foc-local-live", { title: "本机 MQTT 任务" })
  const gpuLive = focusItem("foc-gpu-live", { title: "GPU MQTT 任务", state: "doing", machineId: GPU, machineName: "GPU" })
  const gpuUnread = focusItem("foc-gpu-unread", { title: "GPU MQTT 交付", state: "done", unread: true, deliveredAt: NOW, machineId: GPU, machineName: "GPU" })
  const localDone = focusItem("foc-local-done", { title: "本机 MQTT 完成", state: "done", unread: false })
  const gpuDone = focusItem("foc-gpu-done", { title: "GPU MQTT 完成", state: "done", unread: false, machineId: GPU, machineName: "GPU" })
  const finishedPaths: string[] = []
  respondWith((call) => {
    if (call.path === "/api/v1/focus?view=panel&finished=0") return reply({ items: [localLive, gpuLive, gpuUnread], unreadCount: 1, finishedTotal: 2, workQueueLimit: 50 })
    if (call.path.startsWith("/api/v1/focus?view=finished")) {
      finishedPaths.push(call.path)
      return reply({ items: [localDone, gpuDone], total: 2, nextCursor: null })
    }
    if (call.path === "/api/v1/machines") return machinesReply()
    if (call.path === "/api/v1/roles") return reply({ roles: [] })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({})
    return reply({})
  })
  resetRequests()
  assert.equal(await app.refreshFocus(), true)
  await settleMany()
  return { select, localLive, gpuLive, gpuUnread, localDone, gpuDone, finishedPaths }
}

test("default lists every machine, manual selects filter live unread done and search, and reset restores all", async () => {
  const fixture = await setupFilterFixture()
  const { select, localLive, gpuLive, gpuUnread, localDone, gpuDone, finishedPaths } = fixture
  assert.equal(select.value, "")
  assert.deepEqual(Array.from(select.children as FakeElement[]).map((item) => item.value), ["", "local", GPU, MAC])
  assert.deepEqual(rows("focus-list"), ["foc-local-live"])
  assert.deepEqual(rows("focus-run"), ["foc-gpu-live"])
  assert.deepEqual(rows("focus-unread"), ["foc-gpu-unread"])
  assert.equal(nodes("focus-done-title").textContent, "已完成 2")
  assert.equal(finishedPaths.length, 0, "the default all-machines view stays lazy until done opens")
  fire(nodes("focus-done-toggle"), "click")
  await waitFor(() => rows("focus-done-list").length === 2, "done list opens")
  assert.deepEqual(rows("focus-done-list").sort(), ["foc-gpu-done", "foc-local-done"])
  const urlCalls: unknown[][] = []
  const originalReplace = win.history.replaceState
  win.history.replaceState = (...args: unknown[]) => { urlCalls.push(args) }
  const pick = async (value: string, ready: () => boolean, label: string): Promise<void> => {
    select.value = value
    fire(select, "change")
    await waitFor(ready, label)
    await settleMany()
  }
  await pick(GPU, () => select.value === GPU && rows("focus-run").join() === "foc-gpu-live" && nodes("focus-done-title").textContent === "已完成 1", "GPU filter")
  assert.deepEqual(rows("focus-list"), [])
  assert.deepEqual(rows("focus-run"), ["foc-gpu-live"])
  assert.deepEqual(rows("focus-unread"), ["foc-gpu-unread"])
  assert.deepEqual(rows("focus-done-list"), ["foc-gpu-done"])
  assert.equal(win.localStorage.getItem("ctrl-focus-machine-filter"), JSON.stringify({ v: 2, machine: GPU }))
  assert.ok(urlCalls.some((args) => String(args[2]).includes(`machine=${GPU}`)), "manual selection updates the URL")
  assert.equal(focusSearchOnlyRemote(gpuLive, gpuUnread, localLive, localDone, gpuDone), true)
  await pick("local", () => select.value === "local" && rows("focus-list").join() === "foc-local-live" && rows("focus-done-list").join() === "foc-local-done", "local filter")
  assert.deepEqual(rows("focus-run"), [])
  assert.deepEqual(rows("focus-done-list"), ["foc-local-done"])
  assert.equal(nodes("focus-unread-head").hidden, true)
  await pick(MAC, () => select.value === MAC && nodes("focus-filter-empty").hidden === false, "empty machine filter")
  assert.equal(nodes("focus-empty").hidden, true)
  assert.deepEqual(rows("focus-list"), [])
  assert.deepEqual(rows("focus-run"), [])
  fire(nodes("focus-filter-empty-reset"), "click")
  await waitFor(() => select.value === "" && nodes("focus-filter-empty").hidden === true && rows("focus-list").join() === "foc-local-live" && rows("focus-run").join() === "foc-gpu-live", "reset to all")
  await settleMany()
  assert.equal(win.localStorage.getItem("ctrl-focus-machine-filter"), null)
  assert.equal(nodes("focus-done-title").textContent, "已完成 2")
  win.history.replaceState = originalReplace
  respondWith(null)
})

test("switching back to all while finished stays collapsed keeps the finished head and count", async () => {
  const fixture = await setupFilterFixture()
  const { select } = fixture
  assert.equal(nodes("focus-done-head").hidden, false)
  assert.equal(nodes("focus-done-title").textContent, "已完成 2")
  const pick = async (value: string, ready: () => boolean, label: string): Promise<void> => {
    select.value = value
    fire(select, "change")
    await waitFor(ready, label)
    await settleMany()
  }
  await pick(GPU, () => select.value === GPU && nodes("focus-done-title").textContent === "已完成 1", "GPU finished count")
  assert.equal(nodes("focus-done-head").hidden, false)
  await pick("", () => select.value === "" && nodes("focus-done-title").textContent === "已完成 2", "all finished count")
  assert.equal(nodes("focus-done-head").hidden, false)
  assert.equal(nodes("focus-done-list").hidden, true)
  respondWith(null)
})

function focusSearchOnlyRemote(
  gpuLive: Record<string, unknown>,
  gpuUnread: Record<string, unknown>,
  localLive: Record<string, unknown>,
  localDone: Record<string, unknown>,
  gpuDone: Record<string, unknown>,
): boolean {
  store.state.focusMachineFilter = GPU
  const view = search.focusSearchView({
    focusQuery: "MQTT",
    focus: [localLive, gpuLive, gpuUnread],
    focusSearchFinished: [localDone, gpuDone],
    focusSearchArchived: [],
  })
  store.state.focusMachineFilter = ""
  return view.live.length === 2 && view.live.every((item: any) => item.machineId === GPU) && view.finished.length === 1 && view.finished[0].id === "foc-gpu-done" && view.total === 3
}
