import { refreshMemories, refreshPanel } from "./polling.js"
import { applySettingsTheme } from "./theme-mode.js"
import { detailOpen, setWorkViews, workPage } from "./work.js"

const pendingViews = new Map()

const loadedViews = new Map()

export let OBSERVE_API = ""

export let OBSERVE_POLL_MS = 0

export let HOST_API = ""

export let HOST_POLL_MS = 0

export let observeView = null

export let observeModules = null

export let hostView = null

function view(key, loader) {
  let promise = pendingViews.get(key)
  if (promise === undefined) {
    promise = loader()
      .then((mod) => {
        loadedViews.set(key, mod)
        return mod
      })
      .catch((error) => {
        pendingViews.delete(key)
        throw error
      })
    pendingViews.set(key, promise)
  }
  return promise
}

function loadedView(key) {
  return loadedViews.get(key) ?? null
}

export function loadObserve() {
  return view("observe", () =>
    import("./observe.js").then((mod) => {
      OBSERVE_API = mod.OBSERVE_API
      OBSERVE_POLL_MS = mod.OBSERVE_POLL_MS
      HOST_API = mod.HOST_API
      HOST_POLL_MS = mod.HOST_POLL_MS
      observeView = mod.observeView
      observeModules = mod.observeModules
      hostView = mod.hostView
      return mod
    }),
  )
}

export function loadFocusDetail() {
  return view("focus-detail", () => import("./focus-detail.js"))
}

export function loadFocusAgent() {
  return view("focus-agent", () => import("./focus-agent.js"))
}

export function loadJobDetail() {
  return view("job-detail", () => import("./job-detail.js"))
}

export function loadRolesDetail() {
  return view("roles-detail", () => import("./roles-detail.js"))
}

function loadRolesList() {
  return view("roles", () => import("./roles.js"))
}

export function loadCapabilitiesDetail() {
  return view("capabilities-detail", () => import("./capabilities-detail.js"))
}

export function loadCapabilitiesList() {
  return view("capabilities", () => import("./capabilities.js"))
}

function loadMemory() {
  return view("memory", () =>
    import("./memory-drawer.js").then((mod) => {
      mod.wireMemoryDrawer({ refreshMemories, refreshPanel })
      return mod
    }),
  )
}

let settingsHooked = false

function settingsView() {
  return view("settings", () =>
    import("./settings.js").then((mod) => {
      if (!settingsHooked) {
        settingsHooked = true
        mod.onSettingsApplied(applySettingsTheme)
      }
      return mod
    }),
  )
}

export function loadSettings() {
  return settingsView().then((mod) => mod.loadSettings())
}

function observeCall(name, args) {
  const mod = loadedView("observe")
  return mod ? mod[name](...args) : undefined
}

function memoryCall(name, args) {
  const mod = loadedView("memory")
  return mod ? mod[name](...args) : undefined
}

function memoryPromise(name, args) {
  const mod = loadedView("memory")
  return mod ? mod[name](...args) : loadMemory().then((loaded) => loaded[name](...args))
}

export function readObserve(payload) {
  return observeCall("readObserve", [payload])
}

export function renderObserve() {
  return observeCall("renderObserve", [])
}

export function refreshObserve(options) {
  const mod = loadedView("observe")
  return mod ? mod.refreshObserve(options) : loadObserve().then((loaded) => loaded.refreshObserve(options))
}

let observeStartQueued = false

export function startObserve() {
  const mod = loadedView("observe")
  if (mod) return mod.startObserve()
  if (!observeStartQueued) {
    observeStartQueued = true
    void loadObserve().then((loaded) => {
      observeStartQueued = false
      if (workPage() === "observe") loaded.startObserve()
    })
  }
  return true
}

export function stopObserve() {
  const mod = loadedView("observe")
  return mod ? mod.stopObserve() : false
}

export function readHost(payload) {
  return observeCall("readHost", [payload])
}

export function renderHost() {
  return observeCall("renderHost", [])
}

export function refreshHost() {
  const mod = loadedView("observe")
  return mod ? mod.refreshHost() : loadObserve().then((loaded) => loaded.refreshHost())
}

export function startHostLive() {
  const mod = loadedView("observe")
  return mod ? mod.startHostLive() : loadObserve().then((loaded) => loaded.startHostLive())
}

export function stopHostLive() {
  const mod = loadedView("observe")
  return mod ? mod.stopHostLive() : undefined
}

export function memoryStateText(name) {
  return memoryCall("memoryStateText", [name])
}

export function memoryItemEl(memory) {
  return memoryCall("memoryItemEl", [memory])
}

export function applyPinnedMemory(memory, data, pinned) {
  return memoryCall("applyPinnedMemory", [memory, data, pinned])
}

export function renderMemoryWrites() {
  return memoryCall("renderMemoryWrites", [])
}

export function __resetMemoryDrawerForTests() {
  return memoryCall("__resetMemoryDrawerForTests", [])
}

export function toggleMemoryPin(memory) {
  return memoryPromise("toggleMemoryPin", [memory])
}

export function toggleMemoryOps(id) {
  return memoryPromise("toggleMemoryOps", [id])
}

export function rollbackMemoryOp(memoryId, opId) {
  return memoryPromise("rollbackMemoryOp", [memoryId, opId])
}

export function renderMemories() {
  const mod = loadedView("memory")
  if (mod) return mod.renderMemories()
  void loadMemory().then((loaded) => {
    if (workPage() === "memory") loaded.renderMemories()
  })
  return undefined
}

export function refreshMemoryWrites() {
  const mod = loadedView("memory")
  if (mod) return mod.refreshMemoryWrites()
  return loadMemory().then((loaded) => {
    if (workPage() !== "memory") return false
    return loaded.refreshMemoryWrites()
  })
}

export function clearArmedDelete() {
  return memoryCall("clearArmedDelete", [])
}

export function openFocusDetail(id) {
  const mod = loadedView("focus-detail")
  if (mod) return mod.openFocusDetail(id)
  void loadFocusDetail().then((loaded) => {
    if (workPage() === "focus" && !detailOpen()) loaded.openFocusDetail(id)
  })
  return false
}

export function fetchFocusDetail(id) {
  const mod = loadedView("focus-detail")
  return mod ? mod.fetchFocusDetail(id) : loadFocusDetail().then((loaded) => loaded.fetchFocusDetail(id))
}

export function openJobDetail(id, returnTo) {
  const mod = loadedView("job-detail")
  if (mod) return mod.openJobDetail(id, returnTo)
  void loadJobDetail().then((loaded) => {
    if (workPage() === "job" && !detailOpen()) loaded.openJobDetail(id, returnTo)
  })
  return false
}

export function closeJobDetail() {
  const mod = loadedView("job-detail")
  return mod ? mod.closeJobDetail() : false
}

function settingsPageOpen() {
  const mod = loadedView("settings")
  if (mod) {
    mod.settingsPageOpen()
    return
  }
  void settingsView().then((loaded) => {
    if (workPage() === "settings") loaded.settingsPageOpen()
  })
}

function rolesPageOpen() {
  const mod = loadedView("roles")
  if (mod && loadedView("roles-detail")) {
    mod.rolesPageOpen()
    return
  }
  void Promise.all([loadRolesList(), loadRolesDetail()]).then(([loaded]) => {
    if (workPage() === "roles") loaded.rolesPageOpen()
  })
}

function capabilitiesPageOpen() {
  const mod = loadedView("capabilities")
  if (mod && loadedView("capabilities-detail")) {
    mod.capabilitiesPageOpen()
    return
  }
  void Promise.all([loadCapabilitiesList(), loadCapabilitiesDetail()]).then(([loaded]) => {
    if (workPage() === "capabilities") loaded.capabilitiesPageOpen()
  })
}

setWorkViews({
  startObserve,
  stopObserve,
  renderMemories,
  refreshMemoryWrites,
  clearArmedDelete,
  settingsPageOpen,
  rolesPageOpen,
  capabilitiesPageOpen,
})

function preloadViews() {
  return Promise.all([
    loadObserve(),
    loadFocusDetail(),
    loadFocusAgent(),
    settingsView(),
    loadRolesList(),
    loadRolesDetail(),
    loadCapabilitiesList(),
    loadCapabilitiesDetail(),
    loadMemory(),
    loadJobDetail(),
  ]).then(() => undefined)
}

let testReady = null

export const __testOnlyReady = {
  then(resolve, reject) {
    if (testReady === null) testReady = preloadViews()
    return testReady.then(resolve, reject)
  },
}
