import { refreshMemories, refreshPanel } from "./polling.js"
import { applySettingsTheme } from "./theme-mode.js"
import { closeDetail, detailOpen, detailPage, hideWorkLoading, isWorkLoading, setWorkViews, showWorkLoading, workPage } from "./work.js"
import { ensureViewCss } from "./view-css.js"

let pendingFocusId = ""

let focusDetailToken = 0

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

function withViewCss(names, load) {
  return Promise.all(names.map((name) => ensureViewCss(name))).then(load)
}

export function loadObserve() {
  return view("observe", () =>
    withViewCss(["work", "observe"], () =>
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
    ),
  )
}

export function loadFocusDetail() {
  return view("focus-detail", () => withViewCss(["work", "focus"], () => import("./focus-detail.js")))
}

export function loadFocusAgent() {
  return view("focus-agent", () => withViewCss(["work", "focus"], () => import("./focus-agent.js")))
}

export function loadJobDetail() {
  return view("job-detail", () => withViewCss(["work"], () => import("./job-detail.js")))
}

export function loadRolesDetail() {
  return view("roles-detail", () => withViewCss(["work", "focus"], () => import("./roles-detail.js")))
}

function loadRolesList() {
  return view("roles", () => withViewCss(["work", "focus"], () => import("./roles.js")))
}

export function loadCapabilitiesDetail() {
  return view("capabilities-detail", () => withViewCss(["work"], () => import("./capabilities-detail.js")))
}

export function loadCapabilitiesList() {
  return view("capabilities", () => withViewCss(["work"], () => import("./capabilities.js")))
}

export function loadTriggers() {
  return view("triggers", () => withViewCss(["work"], () => import("./triggers.js")))
}

export function loadMachines() {
  return view("machines", () => withViewCss(["work"], () => import("./machines.js")))
}

function loadMemory() {
  return view("memory", () =>
    withViewCss(["work"], () =>
      import("./memory-drawer.js").then((mod) => {
        mod.wireMemoryDrawer({ refreshMemories, refreshPanel })
        return mod
      }),
    ),
  )
}

let settingsHooked = false

function settingsView() {
  return view("settings", () =>
    withViewCss(["work"], () =>
      Promise.all([import("./settings.js"), import("./model-providers.js")]).then(([mod, providers]) => {
        if (!settingsHooked) {
          settingsHooked = true
          mod.onSettingsApplied(applySettingsTheme)
        }
        providers.wireModelProviders()
        return mod
      }),
    ),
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
  if (mod) {
    hideWorkLoading("observe")
    return mod.startObserve()
  }
  if (!observeStartQueued) {
    observeStartQueued = true
    void loadObserve()
      .then((loaded) => {
        observeStartQueued = false
        if (workPage() === "observe" && !detailOpen()) {
          hideWorkLoading("observe")
          loaded.startObserve()
        } else {
          hideWorkLoading("observe")
        }
      })
      .catch(() => {
        observeStartQueued = false
        hideWorkLoading("observe")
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
  if (mod) {
    hideWorkLoading("memory")
    mod.renderMemories()
    return
  }
  void loadMemory()
    .then((loaded) => {
      if (workPage() === "memory" && !detailOpen()) {
        hideWorkLoading("memory")
        loaded.renderMemories()
      } else {
        hideWorkLoading("memory")
      }
    })
    .catch(() => hideWorkLoading("memory"))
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

function openFocusDetailReady(mod, id) {
  const token = (focusDetailToken += 1)
  if (mod.openFocusDetail(id) === true) {
    pendingFocusId = ""
    return true
  }
  if (workPage() !== "focus") return false
  if (pendingFocusId === id && detailOpen()) return false
  pendingFocusId = id
  if (mod.openFocusDetailPending(id) !== true) {
    pendingFocusId = ""
    return false
  }
  void mod.fetchFocusDetail(id).then((item) => {
    if (token !== focusDetailToken) return
    if (pendingFocusId === id) pendingFocusId = ""
    if (workPage() !== "focus" || !detailOpen()) return
    if (item !== null) mod.openFocusDetail(id)
    else mod.closeFocusDetail()
  })
  return false
}

export function openFocusDetail(id) {
  const mod = loadedView("focus-detail")
  if (mod) {
    hideWorkLoading("focus-detail")
    return openFocusDetailReady(mod, id)
  }
  showWorkLoading("focus-detail")
  void loadFocusDetail()
    .then((loaded) => {
      if (workPage() !== "focus" || (detailOpen() && !isWorkLoading("focus-detail"))) {
        hideWorkLoading("focus-detail")
        return
      }
      hideWorkLoading("focus-detail")
      openFocusDetailReady(loaded, id)
    })
    .catch(() => {
      if (detailPage() === "focus") closeDetail()
      hideWorkLoading("focus-detail")
    })
  return false
}

export function fetchFocusDetail(id) {
  const mod = loadedView("focus-detail")
  return mod ? mod.fetchFocusDetail(id) : loadFocusDetail().then((loaded) => loaded.fetchFocusDetail(id))
}

export function openJobDetail(id, returnTo) {
  const mod = loadedView("job-detail")
  if (mod) {
    hideWorkLoading("job")
    return mod.openJobDetail(id, returnTo)
  }
  showWorkLoading("job")
  void loadJobDetail()
    .then((loaded) => {
      if (workPage() !== "job" || (detailOpen() && !isWorkLoading("job"))) {
        hideWorkLoading("job")
        return
      }
      hideWorkLoading("job")
      if (!loaded.openJobDetail(id, returnTo)) hideWorkLoading("job")
    })
    .catch(() => {
      if (detailPage() === "job") closeDetail()
      hideWorkLoading("job")
    })
  return false
}

export function closeJobDetail() {
  const mod = loadedView("job-detail")
  return mod ? mod.closeJobDetail() : false
}

function settingsPageOpen() {
  window.setTimeout(() => {
    if (workPage() !== "settings") return
    void import("./update.js").then((mod) => mod.loadUpdateStatus()).catch(() => undefined)
  }, 2500)
  const mod = loadedView("settings")
  if (mod) {
    hideWorkLoading("settings")
    mod.settingsPageOpen()
    return
  }
  void settingsView()
    .then((loaded) => {
      if (workPage() === "settings" && !detailOpen()) {
        hideWorkLoading("settings")
        loaded.settingsPageOpen()
      } else {
        hideWorkLoading("settings")
      }
    })
    .catch(() => hideWorkLoading("settings"))
}

function rolesPageOpen() {
  const mod = loadedView("roles")
  if (mod && loadedView("roles-detail")) {
    hideWorkLoading("roles")
    mod.rolesPageOpen()
    return
  }
  void Promise.all([loadRolesList(), loadRolesDetail()])
    .then(([loaded]) => {
      if (workPage() === "roles" && !detailOpen()) {
        hideWorkLoading("roles")
        loaded.rolesPageOpen()
      } else {
        hideWorkLoading("roles")
      }
    })
    .catch(() => hideWorkLoading("roles"))
}

function capabilitiesPageOpen() {
  const mod = loadedView("capabilities")
  if (mod && loadedView("capabilities-detail")) {
    hideWorkLoading("capabilities")
    mod.capabilitiesPageOpen()
    return
  }
  void Promise.all([loadCapabilitiesList(), loadCapabilitiesDetail()])
    .then(([loaded]) => {
      if (workPage() === "capabilities" && !detailOpen()) {
        hideWorkLoading("capabilities")
        loaded.capabilitiesPageOpen()
      } else {
        hideWorkLoading("capabilities")
      }
    })
    .catch(() => hideWorkLoading("capabilities"))
}

function machinesPageOpen() {
  const mod = loadedView("machines")
  if (mod) {
    hideWorkLoading("machines")
    mod.machinesPageOpen()
    return
  }
  void loadMachines()
    .then((loaded) => {
      if (workPage() === "machines" && !detailOpen()) {
        hideWorkLoading("machines")
        loaded.machinesPageOpen()
      } else {
        hideWorkLoading("machines")
      }
    })
    .catch(() => hideWorkLoading("machines"))
}

function triggersPageOpen() {
  const mod = loadedView("triggers")
  if (mod) {
    hideWorkLoading("triggers")
    mod.triggersPageOpen()
    return
  }
  void loadTriggers()
    .then((loaded) => {
      if (workPage() === "triggers" && !detailOpen()) {
        hideWorkLoading("triggers")
        loaded.triggersPageOpen()
      } else {
        hideWorkLoading("triggers")
      }
    })
    .catch(() => hideWorkLoading("triggers"))
}

export function refreshLocaleViews() {
  const page = workPage()
  const settings = loadedView("settings")
  if (settings) {
    try { settings.renderSettings() } catch {}
    if (page === "settings") { try { void settings.loadSettings() } catch {} }
  }
  if (page === "observe") {
    const observe = loadedView("observe")
    if (observe) {
      try { observe.renderObserve() } catch {}
      try { observe.renderHost() } catch {}
    }
  }
  if (page === "memory") {
    const memory = loadedView("memory")
    if (memory) {
      try { memory.renderMemories() } catch {}
      try { memory.renderMemoryWrites() } catch {}
    }
  }
  const lists = [
    ["focus", "focus"],
    ["roles", "roles"],
    ["capabilities", "capabilities"],
    ["triggers", "triggers"],
    ["machines", "machines"],
  ]
  const modules = { roles: "roles", capabilities: "capabilities", triggers: "triggers", machines: "machines" }
  const renderers = { roles: "renderRoles", capabilities: "renderCapabilities", triggers: "renderTriggers", machines: "renderMachines" }
  for (const [key, name] of lists) {
    if (key === "focus" || page !== key) continue
    const mod = loadedView(modules[name])
    if (!mod) continue
    const fn = mod[renderers[name]]
    if (typeof fn === "function") {
      try { fn() } catch {}
    }
  }
}

setWorkViews({
  startObserve,
  stopObserve,
  renderMemories,
  refreshMemoryWrites,
  clearArmedDelete,
  settingsPageOpen,
  rolesPageOpen,
  machinesPageOpen,
  capabilitiesPageOpen,
  triggersPageOpen,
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
    loadTriggers(),
    loadMachines(),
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
