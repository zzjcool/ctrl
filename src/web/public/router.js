import { t, onLocaleChange } from "./i18n.js"
import { refreshAnswered, refreshFocus } from "./focus.js"
import { toast } from "./api.js"
import { loadCapabilitiesDetail, loadFocusAgent, loadFocusDetail, loadJobDetail, loadMachines, loadRolesDetail, loadTriggers } from "./lazy-views.js"
import { legacyHash, parseHash } from "./route.js"
import { state } from "./store.js"
import { addressState, adoptHistory, closeDetail, closeWork, detailOpen, ensureWorkCss, hideWorkLoading, holdAddress, openWork, routeNote, settleAddress, showWorkLoading, workOpen } from "./work.js"

let ADDRESS_UNKNOWN = t("router.unrecognized-address-returned-to-the-list")
onLocaleChange(() => { ADDRESS_UNKNOWN = t("router.unrecognized-address-returned-to-the-list") })
let ADDRESS_FOCUS_GONE = t("router.the-focus-could-not-be-found-it-may-have-bee")
onLocaleChange(() => { ADDRESS_FOCUS_GONE = t("router.the-focus-could-not-be-found-it-may-have-bee") })
let ADDRESS_FOCUS_OFFLINE = t("router.failed-to-load-focus-list-your-current-addre")
onLocaleChange(() => { ADDRESS_FOCUS_OFFLINE = t("router.failed-to-load-focus-list-your-current-addre") })
let ADDRESS_JOB_GONE = t("router.the-job-could-not-be-found-it-may-have-been")
onLocaleChange(() => { ADDRESS_JOB_GONE = t("router.the-job-could-not-be-found-it-may-have-been") })
let ADDRESS_TRIGGER_GONE = t("router.trigger-not-found-returned-to-list")
onLocaleChange(() => { ADDRESS_TRIGGER_GONE = t("router.trigger-not-found-returned-to-list") })
let ADDRESS_MACHINE_GONE = t("router.machine-not-found-returned-to-the-list")
onLocaleChange(() => { ADDRESS_MACHINE_GONE = t("router.machine-not-found-returned-to-the-list") })
const FOCUS_SETTLE_MS = 2000
const FOCUS_SETTLE_STEP_MS = 60
const REPLAY_DEDUPE_MS = 1200
let addressWired = false
let lastReplay = { key: "", at: 0 }
const replayInFlight = new Set()

export function replayKey(hash, depth) {
  const target = typeof hash === "string" ? hash : typeof location === "undefined" ? "" : location.hash
  const level = Number.isFinite(depth) ? Math.trunc(depth) : 0
  return `${target}|${level}`
}

function addressMatches(route) {
  const now = addressState()
  return (
    now.page === (route.page ?? "") &&
    (now.id ?? null) === (route.id ?? null) &&
    (now.sub ?? null) === (route.sub ?? null)
  )
}

function claimReplay(key, route, now = Date.now()) {
  if (replayInFlight.has(key)) return false
  if (lastReplay.key === key && now >= lastReplay.at && now - lastReplay.at < REPLAY_DEDUPE_MS && addressMatches(route)) return false
  lastReplay = { key, at: now }
  replayInFlight.add(key)
  return true
}

function currentRoute() {
  return parseHash(typeof location === "undefined" ? "" : location.hash)
}

function stillWanted(route) {
  const now = currentRoute()
  return now.page === route.page && now.id === route.id && (now.sub ?? null) === (route.sub ?? null)
}

function heldDo(fn) {
  const release = holdAddress()
  try {
    return fn()
  } finally {
    release()
  }
}

async function awaitFocusState() {
  const startedAt = Date.now()
  while (!state.focusLoaded && !state.focusError && Date.now() - startedAt < FOCUS_SETTLE_MS) {
    await new Promise((resolve) => window.setTimeout(resolve, FOCUS_SETTLE_STEP_MS))
  }
  return state.focusLoaded === true && state.focusError !== true
}

async function openRoutedDetail(route) {
  if (route.page === "focus") {
    const agent = route.sub === "agent"
    showWorkLoading(agent ? "focus-agent" : "focus-detail")
    const view = agent ? await loadFocusAgent() : await loadFocusDetail()
    const open = agent ? view.openFocusAgent : view.openFocusDetail
    const pending = agent ? view.openFocusAgentPending : view.openFocusDetailPending
    hideWorkLoading(agent ? "focus-agent" : "focus-detail")
    if (heldDo(() => open(route.id)) === true) return true
    heldDo(() => pending(route.id))
    await awaitFocusState()
    if (!stillWanted(route)) return false
    if (heldDo(() => open(route.id)) === true) return true
    if (!state.focusLoaded && !state.focusError) {
      await refreshFocus()
      if (!stillWanted(route)) return false
      if (heldDo(() => open(route.id)) === true) return true
    }
    await refreshAnswered()
    if (!stillWanted(route)) return false
    if (heldDo(() => open(route.id)) === true) return true
    const detail = await loadFocusDetail()
    await detail.fetchFocusDetail(route.id)
    if (!stillWanted(route)) return false
    return heldDo(() => open(route.id)) === true
  }
  if (route.page === "job") {
    showWorkLoading("job")
    const view = await loadJobDetail()
    hideWorkLoading("job")
    return (await heldDo(() => view.openJobDetail(route.id))) === true
  }
  if (route.page === "roles") {
    showWorkLoading("roles-detail")
    const view = await loadRolesDetail()
    hideWorkLoading("roles-detail")
    return (await heldDo(() => view.openRoleDetail(route.id))) === true
  }
  if (route.page === "machines") {
    showWorkLoading("machines-detail")
    const view = await loadMachines()
    hideWorkLoading("machines-detail")
    return (await heldDo(() => view.openMachineDetail(route.id))) === true
  }
  if (route.page === "capabilities") {
    showWorkLoading("capabilities-detail")
    const view = await loadCapabilitiesDetail()
    hideWorkLoading("capabilities-detail")
    return (await heldDo(() => view.openCapabilityDetail(route.id))) === true
  }
  if (route.page === "triggers") {
    showWorkLoading("triggers-detail")
    const view = await loadTriggers()
    hideWorkLoading("triggers-detail")
    return (await heldDo(() => view.openTriggerDetail(route.id))) === true
  }
  return false
}

function replaceLegacy(target) {
  const before = typeof history === "undefined" ? null : history.state
  if (typeof location !== "undefined" && typeof location.replace === "function") location.replace(target)
  else if (typeof location !== "undefined") location.hash = target
  if (before === null || before === undefined) return
  if (typeof history === "undefined" || typeof history.replaceState !== "function") return
  const href =
    typeof location !== "undefined" && typeof location.pathname === "string"
      ? String(location.pathname || "/") + String(location.search || "") + target
      : target
  try {
    history.replaceState(before, "", href)
  } catch (error) {
    return
  }
}

export async function applyAddress(hash) {
  if (state.auth.locked) return false
  const wanted = typeof hash === "string" ? hash : typeof location === "undefined" ? "" : location.hash
  const redirect = legacyHash(wanted)
  if (redirect !== "") {
    replaceLegacy(redirect)
    hash = redirect
  }
  const depth = adoptHistory()
  let route = parseHash(typeof hash === "string" ? hash : typeof location === "undefined" ? "" : location.hash)
  if (route.page === "job" && route.id === null && route.ok) {
    replaceLegacy("#/focus")
    hash = "#/focus"
    route = parseHash("#/focus")
  }
  const target = typeof hash === "string" ? hash : typeof location === "undefined" ? "" : location.hash
  const replay = replayKey(target, depth)
  if (!claimReplay(replay, route)) return false
  try {
    if (route.page !== null) {
      try {
        await ensureWorkCss(route.page)
      } catch {}
      if (!stillWanted(route)) return false
    }
    const before = addressState()
    heldDo(() => {
      if (route.page === null) {
        if (workOpen()) closeWork()
        return
      }
      if (detailOpen()) closeDetail()
      openWork(route.page)
    })
    if (route.page === null || route.id === null) {
      settleAddress({ replace: true })
      const after = addressState()
      const moved = before.page !== after.page || before.id !== after.id || (before.sub ?? null) !== (after.sub ?? null)
      if (!route.ok) routeNote(ADDRESS_UNKNOWN)
      else if (moved) routeNote("")
      if (!route.ok && route.page === null) toast(ADDRESS_UNKNOWN)
      return route.ok
    }
    const opened = await openRoutedDetail(route)
    if (!stillWanted(route)) return false
    if (opened) {
      settleAddress({ replace: true })
      routeNote("")
      return true
    }
    hideWorkLoading()
    if (route.page === "focus" && state.focusError) {
      heldDo(() => {
        if (detailOpen()) closeDetail()
        openWork(route.page)
      })
      hideWorkLoading()
      routeNote(ADDRESS_FOCUS_OFFLINE)
      return false
    }
    heldDo(() => {
      if (detailOpen()) closeDetail()
      openWork(route.page === "job" ? "focus" : route.page)
    })
    hideWorkLoading()
    settleAddress({ replace: true })
    routeNote(route.page === "job" ? ADDRESS_JOB_GONE : route.page === "triggers" ? ADDRESS_TRIGGER_GONE : route.page === "machines" ? ADDRESS_MACHINE_GONE : ADDRESS_FOCUS_GONE)
    return false
  } finally {
    replayInFlight.delete(replay)
  }
}

export function wireAddress() {
  if (addressWired) return
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return
  addressWired = true
  const replay = () => void applyAddress()
  window.addEventListener("popstate", replay)
  window.addEventListener("hashchange", replay)
}
