import { onLocaleChange, t } from "./i18n.js"
import { state, els } from "./store.js"
import { focusMachines } from "./focus-location.js"
import { machineNameOf } from "./machine-common.js"
import { el } from "./web-utils.js"

const FOCUS_MACHINE_FILTER_KEY = "ctrl-focus-machine-filter"
const FOCUS_MACHINE_FILTER_VERSION = 2
const LOCAL_MACHINE = "local"
const ALL_MACHINES = ""

let wired = false
let deps = {
  renderFocus: () => {},
  refreshFocus: () => Promise.resolve(false),
  ensureDone: () => Promise.resolve(false),
  resetDone: () => Promise.resolve(false),
}

function normalizeMachineFilter(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  if (raw === "" || raw === "all") return ALL_MACHINES
  return raw
}

function filterValue() {
  return typeof state.focusMachineFilter === "string" ? normalizeMachineFilter(state.focusMachineFilter) : ALL_MACHINES
}

function resolveFilterValue(value) {
  const raw = normalizeMachineFilter(value)
  if (raw === ALL_MACHINES || raw === LOCAL_MACHINE) return raw
  const machines = focusMachines()
  const byId = machines.find((machine) => machine && machine.id === raw)
  if (byId) return byId.id
  const byName = machines.find((machine) => machine && (machineNameOf(machine) === raw || machine.name === raw))
  return byName ? byName.id : raw
}

export function focusMachineFilterActive() {
  return filterValue() !== ALL_MACHINES
}

export function focusMachineFilterFromUrl(search) {
  const rawSearch = typeof search === "string" ? search : typeof location !== "undefined" && typeof location.search === "string" ? location.search : ""
  if (rawSearch === "") return null
  try {
    const params = new URLSearchParams(rawSearch)
    if (!params.has("machine")) return null
    return normalizeMachineFilter(params.get("machine") ?? "")
  } catch {
    return null
  }
}

export function parseStoredFocusMachineFilter(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null
  const trimmed = raw.trim()
  if (trimmed === LOCAL_MACHINE || trimmed === "all") return null
  try {
    const parsed = JSON.parse(trimmed)
    if (typeof parsed === "string") {
      if (parsed.trim() === LOCAL_MACHINE || parsed.trim() === "all") return null
      return normalizeMachineFilter(parsed) || null
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.v === FOCUS_MACHINE_FILTER_VERSION && typeof parsed.machine === "string") {
      return normalizeMachineFilter(parsed.machine)
    }
  } catch {
    return normalizeMachineFilter(trimmed) || null
  }
  return null
}

function readStoredFocusMachineFilter() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null
    const raw = window.localStorage.getItem(FOCUS_MACHINE_FILTER_KEY)
    if (raw === null) return null
    const parsed = parseStoredFocusMachineFilter(raw)
    const trimmed = raw.trim()
    if (parsed === null && (trimmed === LOCAL_MACHINE || trimmed === "all" || trimmed === `"${LOCAL_MACHINE}"`)) {
      try {
        window.localStorage.removeItem(FOCUS_MACHINE_FILTER_KEY)
      } catch {}
    }
    return parsed
  } catch {
    return null
  }
}

function writeStoredFocusMachineFilter(value) {
  try {
    if (typeof window === "undefined" || !window.localStorage) return
    if (value === ALL_MACHINES) window.localStorage.removeItem(FOCUS_MACHINE_FILTER_KEY)
    else window.localStorage.setItem(FOCUS_MACHINE_FILTER_KEY, JSON.stringify({ v: FOCUS_MACHINE_FILTER_VERSION, machine: value }))
  } catch {}
}

function syncFocusMachineFilterUrl(value) {
  if (typeof location === "undefined" || typeof history === "undefined" || typeof history.replaceState !== "function") return
  try {
    const url = new URL(String(location.href || "/"), "http://127.0.0.1")
    if (value === ALL_MACHINES) url.searchParams.delete("machine")
    else url.searchParams.set("machine", value)
    const next = `${url.pathname}${url.search}${url.hash}`
    const current = `${String(location.pathname || "")}${String(location.search || "")}${String(location.hash || "")}`
    if (next === current) return
    history.replaceState(history.state ?? null, "", next)
  } catch {}
}

function itemMachineId(item) {
  const source = item && typeof item === "object" ? item : {}
  const id = typeof source.machineId === "string" ? source.machineId.trim() : ""
  const name = typeof source.machineName === "string" ? source.machineName.trim() : ""
  if (name === LOCAL_MACHINE || name === "本机" || name === t("focus.local-machine")) return LOCAL_MACHINE
  if (id === "" || id === LOCAL_MACHINE) return id === "" ? name : LOCAL_MACHINE
  return id
}

export function focusMatchesMachineFilter(item) {
  const selected = resolveFilterValue(filterValue())
  if (selected === ALL_MACHINES) return true
  const id = itemMachineId(item)
  if (selected === LOCAL_MACHINE) return id === LOCAL_MACHINE || id === ""
  if (id === selected) return true
  if (id !== "") return false
  const machine = focusMachines().find((entry) => entry && entry.id === selected)
  const label = machine ? machineNameOf(machine) || machine.name || machine.id : ""
  const source = item && typeof item === "object" ? item : {}
  const name = typeof source.machineName === "string" ? source.machineName.trim() : ""
  return name !== "" && (name === selected || (label !== "" && name === label))
}

export function focusFilterItems(items) {
  const list = Array.isArray(items) ? items : []
  if (!focusMachineFilterActive()) return list
  return list.filter((item) => item !== null && typeof item === "object" && focusMatchesMachineFilter(item))
}

function replaceOptions(select, options) {
  if (typeof select.replaceChildren === "function") select.replaceChildren(...options)
  else {
    while (select.firstChild && typeof select.removeChild === "function") select.removeChild(select.firstChild)
    for (const option of options) if (typeof select.appendChild === "function") select.appendChild(option)
  }
}

function syncOptions() {
  const select = els.focusMachineFilter
  if (!select) return
  const current = resolveFilterValue(filterValue())
  if (current !== state.focusMachineFilter) state.focusMachineFilter = current
  const options = []
  const all = el("option", null, t("focus.machine-filter-all"))
  all.value = ALL_MACHINES
  options.push(all)
  const local = el("option", null, t("focus.local-machine"))
  local.value = LOCAL_MACHINE
  options.push(local)
  let found = current === ALL_MACHINES || current === LOCAL_MACHINE
  for (const machine of focusMachines()) {
    if (!machine || machine.id === undefined || machine.id === "" || machine.id === LOCAL_MACHINE) continue
    const option = el("option", null, machineNameOf(machine) || machine.name || machine.id)
    option.value = machine.id
    if (machine.id === current) found = true
    options.push(option)
  }
  if (!found && current !== ALL_MACHINES) {
    const unknown = el("option", null, current)
    unknown.value = current
    options.push(unknown)
  }
  replaceOptions(select, options)
  select.value = current
}

export function syncFocusMachineFilter() {
  syncOptions()
  if (focusMachineFilterActive() && typeof deps.ensureDone === "function") void deps.ensureDone()
}

function applySelection(value, options) {
  const source = options && typeof options === "object" ? options : {}
  const next = resolveFilterValue(value)
  const changed = next !== filterValue()
  state.focusMachineFilter = next
  const select = els.focusMachineFilter
  if (select && select.value !== next) select.value = next
  if (source.persist !== false) {
    writeStoredFocusMachineFilter(next)
    syncFocusMachineFilterUrl(next)
  }
  if (!changed && source.force !== true) return
  if (typeof deps.renderFocus === "function") deps.renderFocus()
  if (typeof deps.resetDone === "function") void deps.resetDone()
  if (typeof deps.refreshFocus === "function") void deps.refreshFocus()
}

export function paintFocusFilterEmpty(targetEls, hasContent) {
  const active = focusMachineFilterActive()
  if (targetEls && targetEls.focusEmpty) targetEls.focusEmpty.hidden = hasContent || active
  const node = targetEls && targetEls.focusFilterEmpty
  if (!node) return
  const searching = String(state.focusQuery ?? "").trim() !== ""
  node.hidden = !(active && !hasContent && !searching)
}

export function installFocusMachineFilter(source) {
  if (source && typeof source === "object") {
    if (typeof source.renderFocus === "function") deps.renderFocus = source.renderFocus
    if (typeof source.refreshFocus === "function") deps.refreshFocus = source.refreshFocus
    if (typeof source.ensureDone === "function") deps.ensureDone = source.ensureDone
    if (typeof source.resetDone === "function") deps.resetDone = source.resetDone
  }
  const initial = resolveFilterValue(focusMachineFilterFromUrl() ?? readStoredFocusMachineFilter() ?? ALL_MACHINES)
  state.focusMachineFilter = initial
  if (wired) return
  wired = true
  const select = els.focusMachineFilter
  if (select) {
    select.value = initial
    if (typeof select.addEventListener === "function") {
      select.addEventListener("change", () => applySelection(select.value, { force: true }))
    }
  }
  if (els.focusFilterEmptyReset && typeof els.focusFilterEmptyReset.addEventListener === "function") {
    els.focusFilterEmptyReset.addEventListener("click", () => applySelection(ALL_MACHINES, { persist: true, force: true }))
  }
  onLocaleChange(() => {
    syncOptions()
  })
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("popstate", () => {
      const fromUrl = focusMachineFilterFromUrl()
      if (fromUrl !== null) applySelection(fromUrl, { persist: false })
    })
  }
  syncOptions()
}
