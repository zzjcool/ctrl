import { t, onLocaleChange } from "./i18n.js"
import { FOCUS_API } from "./constants.js"
import { state, els } from "./store.js"
import { request } from "./api.js"
import { readFocus } from "./focus-read.js"
import { FOCUS_STATE_LABEL, focusNeedsHuman, focusStatusLabel } from "./focus-status.js"
import { syncFocusList } from "./focus-sync.js"
import { focusFilterItems } from "./focus-machine-filter.js"
const FOCUS_SEARCH_DEBOUNCE_MS = 280
const FOCUS_SEARCH_HISTORY_LIMIT = 200
const FOCUS_SEARCH_HISTORY_INITIAL_PAGES = 2
const FOCUS_SEARCH_HISTORY_ARCHIVED_MAX = 999
const FOCUS_SEARCH_RENDER_WINDOW = 24
const FOCUS_SEARCH_RENDER_STEP = 24
const FOCUS_SEARCH_ROW_CACHE_LIMIT = 240
let FOCUS_SEARCH_STATE_WORDS = {
  open: t("focus.to-do-open"),
  queued: t("focus.queued"),
  waiting: t("focus.waiting-pending-waiting"),
  doing: t("focus.running-in-progress-doing"),
  blocked: t("focus.waiting-for-you-blocked-pending-blocked"),
  review: t("focus.needs-review-pending-review-review"),
  done: t("focus.done"),
  dropped: t("focus.dropped-2"),
  failed: t("focus.failed-failed-failure"), stopped: t("focus.stopped"),
  unread: t("focus.unread-just-delivered"),
  archived: t("focus.archived-archive-archived"),
}
onLocaleChange(() => { FOCUS_SEARCH_STATE_WORDS = {
  open: t("focus.to-do-open"),
  queued: t("focus.queued"),
  waiting: t("focus.waiting-pending-waiting"),
  doing: t("focus.running-in-progress-doing"),
  blocked: t("focus.waiting-for-you-blocked-pending-blocked"),
  review: t("focus.needs-review-pending-review-review"),
  done: t("focus.done"),
  dropped: t("focus.dropped-2"),
  failed: t("focus.failed-failed-failure"), stopped: t("focus.stopped"),
  unread: t("focus.unread-just-delivered"),
  archived: t("focus.archived-archive-archived"),
} })
let renderFocusHook = () => {}
let searchTimer = null
let pendingInput = ""
let composing = false
let wired = false
let historyAbort = null
let historyGeneration = 0
let finishedCursor = null
let finishedTotal = 0
let archivedHasMore = false
let renderWindow = FOCUS_SEARCH_RENDER_WINDOW
let lastPaintQuery = ""
let lastLoadedMatches = 0
let moreButton = null
const searchRowCache = new Map()
export function normalizeFocusSearchText(value) {
  const raw = value === null || value === undefined ? "" : String(value)
  try {
    return raw.normalize("NFKC").toLowerCase()
  } catch {
    return raw.toLowerCase()
  }
}
export function focusSearchTokens(query) {
  const normalized = normalizeFocusSearchText(query).trim()
  if (normalized === "") return []
  return normalized.split(/\s+/u).filter((token) => token !== "")
}
function pushParts(parts, value) {
  if (value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (const entry of value) pushParts(parts, entry)
    return
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value)) pushParts(parts, entry)
    return
  }
  const text = String(value).trim()
  if (text !== "") parts.push(text)
}
function readFocusTextHaystack(value) {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  const parts = []
  pushParts(parts, value)
  return parts.join(" ")
}
function focusStateWords(stateName) {
  const key = typeof stateName === "string" ? stateName.trim().toLowerCase() : ""
  if (key === "") return ""
  const words = FOCUS_SEARCH_STATE_WORDS[key] ?? ""
  const label = FOCUS_STATE_LABEL[key] ?? ""
  return `${key} ${words} ${label}`.trim()
}
export function focusSearchText(item) {
  if (!item || typeof item !== "object") return ""
  const parts = []
  pushParts(parts, item.title)
  pushParts(parts, item.id)
  pushParts(parts, item.text)
  pushParts(parts, item.noticeSummary)
  pushParts(parts, item.roleId)
  pushParts(parts, item.roleName)
  pushParts(parts, item.triggerId)
  pushParts(parts, item.triggerName)
  pushParts(parts, item.repo)
  pushParts(parts, item.accept)
  pushParts(parts, item.why)
  pushParts(parts, item.reason)
  pushParts(parts, item.deliverable)
  pushParts(parts, item.evidence)
  pushParts(parts, readFocusTextHaystack(item.checks))
  pushParts(parts, item.stageSummary)
  pushParts(parts, item.stage)
  pushParts(parts, item.stageCurrent)
  pushParts(parts, item.stages)
  pushParts(parts, item.plan)
  const jobs = Array.isArray(item.jobs) ? item.jobs : []
  for (const job of jobs) {
    if (!job || typeof job !== "object") continue
    pushParts(parts, job.id)
    pushParts(parts, job.task)
    pushParts(parts, job.state)
    pushParts(parts, job.state === "running" ? t("focus.running") : "")
  }
  const blocked = Array.isArray(item.blockedBy) ? item.blockedBy : []
  for (const ref of blocked) {
    if (!ref || typeof ref !== "object") continue
    pushParts(parts, ref.kind)
    pushParts(parts, ref.id)
    pushParts(parts, ref.name)
    pushParts(parts, ref.note)
    pushParts(parts, ref.detail)
    pushParts(parts, ref.target)
    if (ref.question && typeof ref.question === "object") {
      pushParts(parts, ref.question.text)
      pushParts(parts, ref.question.options)
    }
  }
  const stateText = [item.state, item.state === "blocked" && focusNeedsHuman(item) === false ? `${item.state} ${t("focus.blocked-state")} blocked` : focusStateWords(item.state), focusStatusLabel(item)]
  if (item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed")) stateText.push(focusStateWords("unread"))
  if (item.archived === true) stateText.push(focusStateWords("archived"))
  if (item.actorState) stateText.push(String(item.actorState))
  if (item.actorStatus) stateText.push(String(item.actorStatus))
  pushParts(parts, stateText)
  return normalizeFocusSearchText(parts.join("\n"))
}
export function focusMatchesTokens(item, tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return true
  const haystack = focusSearchText(item)
  for (const token of tokens) {
    if (!haystack.includes(token)) return false
  }
  return true
}
export function focusMatchesQuery(item, query) {
  const tokens = focusSearchTokens(query)
  if (tokens.length === 0) return true
  return focusMatchesTokens(item, tokens)
}
export function createFocusSearchContext(query) {
  const tokens = focusSearchTokens(query)
  const cache = new WeakMap()
  return {
    query: String(query ?? "").trim(),
    tokens,
    matches(item) {
      if (tokens.length === 0) return true
      if (!item || typeof item !== "object") return false
      let haystack = cache.get(item)
      if (typeof haystack !== "string") {
        haystack = focusSearchText(item)
        cache.set(item, haystack)
      }
      for (const token of tokens) {
        if (!haystack.includes(token)) return false
      }
      return true
    },
  }
}
function focusAsksUser(item) {
  if (!item || typeof item !== "object" || item.state !== "blocked" || item.actorState === "stopped") return false
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  return refs.some((ref) => ref && typeof ref === "object" && ref.met !== true && ref.kind === "user" && ref.question !== null && typeof ref.question === "object" && (typeof ref.question.status !== "string" || ref.question.status.trim() === "" || ref.question.status.trim() === "open"))
}
export function focusSearchView(state) {
  const query = typeof state?.focusQuery === "string" ? state.focusQuery.trim() : ""
  if (query === "") return null
  const context = state.focusSearchContext && typeof state.focusSearchContext.matches === "function" ? state.focusSearchContext : createFocusSearchContext(query)
  const allLive = focusFilterItems(state.focus)
  const live = allLive.filter((item) => context.matches(item))
  const waiting = live.filter((item) => focusAsksUser(item))
  const waitingIds = new Set(waiting.map((item) => item.id))
  const unread = live.filter((item) => item !== null && typeof item === "object" && item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed") && !waitingIds.has(item.id))
  unread.sort((left, right) => String(right.deliveredAt ?? "").localeCompare(String(left.deliveredAt ?? "")))
  const liveIds = new Set(allLive.map((item) => String(item.id)))
  const seen = new Set()
  const pick = (raw) => {
    const out = []
    for (const item of focusFilterItems(raw)) {
      if (!item || typeof item !== "object") continue
      const id = String(item.id)
      if (id === "" || seen.has(id) || liveIds.has(id) || !context.matches(item)) continue
      seen.add(id)
      out.push(item)
    }
    return out
  }
  const finished = pick(state.focusSearchFinished)
  const archived = pick(state.focusSearchArchived)
  return { query, live, waiting, unread, finished, archived, total: live.length + finished.length + archived.length }
}
export function hideFocusDoneControls() {
  if (els.focusDoneHead) els.focusDoneHead.hidden = true
  if (els.focusDoneList) els.focusDoneList.hidden = true
  if (els.focusDoneStatus) els.focusDoneStatus.hidden = true
  if (els.focusDoneEnd) els.focusDoneEnd.hidden = true
  if (els.focusDoneSentinel) els.focusDoneSentinel.hidden = true
}
function historyHasMore() {
  return finishedCursor !== null || archivedHasMore === true
}
function removeMoreButton() {
  if (moreButton !== null && typeof moreButton.remove === "function") moreButton.remove()
}
function searchRowSignature(item, origin) {
  let serialized = ""
  try {
    serialized = JSON.stringify(item)
  } catch {
    serialized = String(item)
  }
  return `${origin}\u0001${serialized}`
}
function searchRowFor(list, item, origin, cardFor) {
  if (!item || typeof item !== "object") return item
  const id = item.id === undefined || item.id === null ? "" : String(item.id)
  const key = id === "" ? "" : `${origin}:${id}`
  const signature = searchRowSignature(item, origin)
  const cached = key === "" ? null : searchRowCache.get(key)
  if (cached !== null && cached !== undefined && cached.signature === signature) {
    const node = cached.node
    const parent = node && node.parentElement
    if (node && (parent === null || parent === undefined || parent === list)) {
      node.dataset.origin = origin
      searchRowCache.delete(key)
      searchRowCache.set(key, cached)
      return node
    }
  }
  const row = cardFor(item, origin)
  if (!row) return item
  row.dataset.origin = origin
  if (key !== "") {
    searchRowCache.delete(key)
    searchRowCache.set(key, { signature, node: row })
    if (searchRowCache.size > FOCUS_SEARCH_ROW_CACHE_LIMIT) {
      const oldest = searchRowCache.keys().next().value
      if (oldest !== undefined) searchRowCache.delete(oldest)
    }
  }
  return row
}
function windowCounts(finishedCount, archivedCount, limit) {
  const counts = { finished: 0, archived: 0 }
  let remaining = Math.max(0, limit)
  while (remaining > 0 && (counts.finished < finishedCount || counts.archived < archivedCount)) {
    if (counts.finished < finishedCount) {
      counts.finished += 1
      remaining -= 1
    }
    if (remaining > 0 && counts.archived < archivedCount) {
      counts.archived += 1
      remaining -= 1
    }
  }
  return counts
}
function moreButtonEl() {
  if (moreButton !== null) return moreButton
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null
  const button = document.createElement("button")
  button.type = "button"
  button.className = "focus-search-more"
  button.textContent = t("focus.load-more")
  button.addEventListener("click", onSearchMoreClick)
  moreButton = button
  return button
}
function syncMoreButton(host, visible) {
  if (!host) return
  if (!visible) {
    if (moreButton !== null && moreButton.parentElement) removeMoreButton()
    return
  }
  const button = moreButtonEl()
  if (!button) return
  if (button.parentElement !== host) host.appendChild(button)
}
function onSearchMoreClick() {
  renderWindow += FOCUS_SEARCH_RENDER_STEP
  if (renderWindow > lastLoadedMatches && historyHasMore()) void loadMoreFocusSearchHistory()
  renderFocusHook()
}
export function paintFocusSearch(options) {
  const source = options && typeof options === "object" ? options : {}
  const query = typeof source.query === "string" ? source.query.trim() : ""
  const searching = query !== ""
  const finished = Array.isArray(source.finished) ? source.finished : []
  const archived = Array.isArray(source.archived) ? source.archived : []
  const total = Number.isFinite(Number(source.total)) ? Math.max(0, Math.trunc(Number(source.total))) : 0
  const cardFor = typeof source.cardFor === "function" ? source.cardFor : () => null
  const put = (list, items, origin) => {
    if (!list) return
    if (!searching) {
      syncFocusList(list, [], { hidden: true, skipExit: true })
      return
    }
    syncFocusList(list, items.map((item) => searchRowFor(list, item, origin, cardFor)), { hidden: items.length === 0 })
  }
  if (!searching) {
    lastPaintQuery = ""
    renderWindow = FOCUS_SEARCH_RENDER_WINDOW
    lastLoadedMatches = 0
    syncMoreButton(els.focusSearchHistory, false)
    if (els.focusSearchDoneHead) {
      els.focusSearchDoneHead.hidden = true
      els.focusSearchDoneHead.textContent = ""
    }
    put(els.focusSearchDoneList, [], "finished")
    if (els.focusSearchArchiveHead) {
      els.focusSearchArchiveHead.hidden = true
      els.focusSearchArchiveHead.textContent = ""
    }
    put(els.focusSearchArchiveList, [], "archive")
    if (els.focusSearchHistory) els.focusSearchHistory.hidden = true
    if (els.focusSearchSummary) {
      els.focusSearchSummary.hidden = true
      els.focusSearchSummary.textContent = ""
    }
    if (els.focusSearchEmpty) {
      els.focusSearchEmpty.hidden = true
      if (els.focusSearchEmptyText) els.focusSearchEmptyText.textContent = ""
    }
    return
  }
  if (query !== lastPaintQuery) {
    lastPaintQuery = query
    renderWindow = FOCUS_SEARCH_RENDER_WINDOW
  }
  const loadedMatches = finished.length + archived.length
  lastLoadedMatches = loadedMatches
  const counts = windowCounts(finished.length, archived.length, renderWindow)
  const finishedShown = finished.slice(0, counts.finished)
  const archivedShown = archived.slice(0, counts.archived)
  const rendered = finishedShown.length + archivedShown.length
  const incompleteHistory = historyHasMore()
  const showMore = rendered < loadedMatches || incompleteHistory
  if (els.focusSearchDoneHead) {
    els.focusSearchDoneHead.hidden = finished.length === 0
    els.focusSearchDoneHead.textContent = finished.length === 0 ? "" : t("focus.done-0-matches", [finished.length])
  }
  put(els.focusSearchDoneList, finishedShown, "finished")
  if (els.focusSearchArchiveHead) {
    els.focusSearchArchiveHead.hidden = archived.length === 0
    els.focusSearchArchiveHead.textContent = archived.length === 0 ? "" : t("focus.archived-0-matches", [archived.length])
  }
  put(els.focusSearchArchiveList, archivedShown, "archive")
  if (els.focusSearchHistory) els.focusSearchHistory.hidden = finished.length === 0 && archived.length === 0 && !showMore
  syncMoreButton(els.focusSearchHistory, showMore)
  if (els.focusSearchSummary) {
    const historyLoading = searching && state.focusSearchHistoryLoading === true && state.focusSearchHistoryLoaded !== true
    els.focusSearchSummary.hidden = false
    els.focusSearchSummary.textContent = historyLoading ? t("focus.0-matches-loading-history", [total]) : t("focus.0-matches", [total])
  }
  if (els.focusEmpty) els.focusEmpty.hidden = true
  if (els.focusSearchEmpty) {
    const historyLoading = searching && state.focusSearchHistoryLoading === true && state.focusSearchHistoryLoaded !== true
    const noMatch = source.loaded === true && source.error !== true && !historyLoading && total === 0 && !historyHasMore()
    els.focusSearchEmpty.hidden = !noMatch
    if (noMatch && els.focusSearchEmptyText) els.focusSearchEmptyText.textContent = t("focus.no-focus-matches-0", [query])
  }
}
function uniqueFocusItems(items) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue
    const id = item.id === undefined || item.id === null ? "" : String(item.id).trim()
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    out.push(item)
  }
  return out
}

export function focusSearchQueryFromUrl() {
  try {
    const search = typeof location !== "undefined" && typeof location.search === "string" ? location.search : ""
    if (search === "") return ""
    return new URLSearchParams(search).get("q") ?? ""
  } catch {
    return ""
  }
}

function syncFocusSearchUrl(query) {
  if (typeof location === "undefined" || typeof history === "undefined" || typeof history.replaceState !== "function") return
  try {
    const raw = String(location.href || "/")
    const url = new URL(raw, "http://127.0.0.1")
    const trimmed = String(query ?? "").trim()
    if (trimmed === "") url.searchParams.delete("q")
    else url.searchParams.set("q", trimmed)
    const next = `${url.pathname}${url.search}${url.hash}`
    const current = `${String(location.pathname || "")}${String(location.search || "")}${String(location.hash || "")}`
    if (next === current) return
    history.replaceState(history.state ?? null, "", next)
  } catch {
    return
  }
}

function resetHistoryPagination() {
  finishedCursor = null
  finishedTotal = 0
  archivedHasMore = false
  state.focusSearchFinishedTotal = 0
  state.focusSearchFinishedCursor = null
}

function cancelHistoryRequests() {
  historyGeneration += 1
  if (historyAbort !== null) {
    const controller = historyAbort
    historyAbort = null
    try {
      controller.abort()
    } catch {}
  }
}

function beginHistoryRequest() {
  if (historyAbort !== null) {
    const previous = historyAbort
    historyAbort = null
    try {
      previous.abort()
    } catch {}
  }
  const controller = new AbortController()
  historyAbort = controller
  historyGeneration += 1
  return { controller, generation: historyGeneration }
}

function historyStaleError() {
  const error = new Error("stale focus search request")
  error.name = "AbortError"
  return error
}

function assertHistoryCurrent(generation, signal) {
  if (generation !== historyGeneration || (signal && signal.aborted === true)) throw historyStaleError()
}

function finishedPageUrl(cursor) {
  const base = `${FOCUS_API}?view=finished&limit=${FOCUS_SEARCH_HISTORY_LIMIT}`
  return cursor === null ? base : `${base}&cursor=${encodeURIComponent(cursor)}`
}

async function fetchFinishedPage(cursor, signal, generation) {
  const data = await request(finishedPageUrl(cursor), { signal })
  assertHistoryCurrent(generation, signal)
  const items = readFocus(data)
  if (items === null) throw new Error("bad finished focus page")
  const total = data && Number.isFinite(Number(data.total)) ? Math.max(0, Math.trunc(Number(data.total))) : items.length
  const next = data && typeof data.nextCursor === "string" && data.nextCursor !== "" ? data.nextCursor : null
  return { items, total, nextCursor: next }
}

async function fetchFinishedInitial(signal, generation) {
  const items = []
  let cursor = null
  let total = 0
  let nextCursor = null
  let pages = 0
  while (pages < FOCUS_SEARCH_HISTORY_INITIAL_PAGES) {
    const page = await fetchFinishedPage(cursor, signal, generation)
    items.push(...page.items)
    total = page.total
    nextCursor = page.nextCursor
    pages += 1
    if (nextCursor === null) break
    cursor = nextCursor
  }
  return { items, total, nextCursor, pages }
}

async function fetchArchivedFocus(signal, generation, limit = FOCUS_SEARCH_HISTORY_LIMIT) {
  const data = await request(`${FOCUS_API}?archived=1&limit=${limit}`, { signal })
  assertHistoryCurrent(generation, signal)
  const items = readFocus(data)
  if (items === null) throw new Error("bad archived focus page")
  return items
}

export function startFocusSearchHistory() {
  if (state.focusSearchHistoryLoading === true) return Promise.resolve(false)
  if (state.focusSearchHistoryLoaded === true) return Promise.resolve(true)
  if (String(state.focusQuery ?? "").trim() === "") return Promise.resolve(false)
  resetHistoryPagination()
  const { controller, generation } = beginHistoryRequest()
  state.focusSearchHistoryLoading = true
  state.focusSearchHistoryError = false
  return Promise.allSettled([
    fetchFinishedInitial(controller.signal, generation),
    fetchArchivedFocus(controller.signal, generation),
  ])
    .then((results) => {
      if (generation !== historyGeneration || controller.signal.aborted) return false
      const finishedResult = results[0].status === "fulfilled" ? results[0].value : null
      const archivedResult = results[1].status === "fulfilled" ? results[1].value : null
      const finished = finishedResult ? finishedResult.items : []
      const archived = archivedResult === null ? [] : archivedResult
      state.focusSearchFinished = uniqueFocusItems(finished)
      state.focusSearchArchived = uniqueFocusItems(archived).map((item) => ({ ...item, archived: true }))
      finishedCursor = finishedResult ? finishedResult.nextCursor : null
      finishedTotal = finishedResult ? finishedResult.total : 0
      archivedHasMore = archivedResult !== null && archived.length >= FOCUS_SEARCH_HISTORY_LIMIT
      state.focusSearchFinishedTotal = finishedTotal
      state.focusSearchFinishedCursor = finishedCursor
      state.focusSearchHistoryError = results.some((entry) => entry.status === "rejected")
      state.focusSearchHistoryLoaded = true
      return state.focusSearchHistoryError !== true
    })
    .catch(() => {
      if (generation !== historyGeneration || controller.signal.aborted) return false
      state.focusSearchHistoryError = true
      state.focusSearchHistoryLoaded = true
      return false
    })
    .finally(() => {
      if (generation !== historyGeneration) return
      state.focusSearchHistoryLoading = false
      if (historyAbort === controller) historyAbort = null
      renderFocusHook()
    })
}

export function loadMoreFocusSearchHistory() {
  const query = String(state.focusQuery ?? "").trim()
  if (query === "") return Promise.resolve(false)
  if (state.focusSearchHistoryLoading === true) return Promise.resolve(false)
  if (state.focusSearchHistoryLoaded !== true) return Promise.resolve(false)
  const needFinished = finishedCursor !== null
  const needArchived = archivedHasMore === true
  if (!needFinished && !needArchived) return Promise.resolve(false)
  const { controller, generation } = beginHistoryRequest()
  state.focusSearchHistoryLoading = true
  const tasks = []
  if (needFinished) tasks.push(fetchFinishedPage(finishedCursor, controller.signal, generation))
  if (needArchived) tasks.push(fetchArchivedFocus(controller.signal, generation, FOCUS_SEARCH_HISTORY_ARCHIVED_MAX))
  return Promise.allSettled(tasks)
    .then((results) => {
      if (generation !== historyGeneration || controller.signal.aborted) return false
      let changed = false
      let failed = false
      let index = 0
      if (needFinished) {
        const result = results[index]
        index += 1
        if (result.status === "fulfilled") {
          const page = result.value
          const previous = Array.isArray(state.focusSearchFinished) ? state.focusSearchFinished : []
          const merged = uniqueFocusItems([...previous, ...page.items])
          if (merged.length !== previous.length) changed = true
          state.focusSearchFinished = merged
          finishedCursor = page.nextCursor
          finishedTotal = page.total
          state.focusSearchFinishedTotal = finishedTotal
          state.focusSearchFinishedCursor = finishedCursor
        } else {
          failed = true
        }
      }
      if (needArchived) {
        const result = results[index]
        if (result.status === "fulfilled") {
          const items = result.value
          const previous = Array.isArray(state.focusSearchArchived) ? state.focusSearchArchived : []
          const merged = uniqueFocusItems([...previous, ...items]).map((item) => ({ ...item, archived: true }))
          if (merged.length !== previous.length) changed = true
          state.focusSearchArchived = merged
          archivedHasMore = false
        } else {
          failed = true
        }
      }
      if (failed) state.focusSearchHistoryError = true
      return changed && !failed
    })
    .catch(() => {
      if (generation !== historyGeneration || controller.signal.aborted) return false
      state.focusSearchHistoryError = true
      return false
    })
    .finally(() => {
      if (generation !== historyGeneration) return
      state.focusSearchHistoryLoading = false
      if (historyAbort === controller) historyAbort = null
      renderFocusHook()
    })
}

function clearSearchTimer() {
  if (searchTimer === null) return
  if (typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(searchTimer)
  searchTimer = null
}

function queueFocusSearch(value) {
  clearSearchTimer()
  pendingInput = value
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
    searchTimer = window.setTimeout(() => {
      searchTimer = null
      const next = pendingInput
      pendingInput = ""
      applyFocusQuery(next)
    }, FOCUS_SEARCH_DEBOUNCE_MS)
    return
  }
  applyFocusQuery(value)
}

export function applyFocusQuery(value) {
  const raw = value === null || value === undefined ? "" : String(value)
  const trimmed = raw.trim()
  const previousQuery = String(state.focusQuery ?? "").trim()
  clearSearchTimer()
  pendingInput = ""
  if (els.focusSearchInput && els.focusSearchInput.value !== raw) els.focusSearchInput.value = raw
  if (els.focusSearchClear) els.focusSearchClear.hidden = raw === ""
  if (trimmed === "") {
    cancelHistoryRequests()
    state.focusSearchFinished = []
    state.focusSearchArchived = []
    state.focusSearchHistoryLoaded = false
    state.focusSearchHistoryLoading = false
    state.focusSearchHistoryError = false
    resetHistoryPagination()
    renderWindow = FOCUS_SEARCH_RENDER_WINDOW
    lastPaintQuery = ""
    lastLoadedMatches = 0
    removeMoreButton()
  } else {
    if (state.focusSearchHistoryLoading === true) {
      cancelHistoryRequests()
      state.focusSearchHistoryLoading = false
    }
    if (trimmed !== previousQuery) {
      renderWindow = FOCUS_SEARCH_RENDER_WINDOW
      lastPaintQuery = ""
    }
  }
  state.focusQuery = trimmed
  state.focusSearchContext = trimmed === "" ? null : createFocusSearchContext(trimmed)
  syncFocusSearchUrl(trimmed)
  if (trimmed !== "") void startFocusSearchHistory()
  renderFocusHook()
  return trimmed
}

export function clearFocusSearch(returnFocus) {
  clearSearchTimer()
  pendingInput = ""
  if (els.focusSearchInput) {
    els.focusSearchInput.value = ""
    if (returnFocus === true && typeof els.focusSearchInput.focus === "function") els.focusSearchInput.focus()
  }
  if (els.focusSearchClear) els.focusSearchClear.hidden = true
  applyFocusQuery("")
}

function onSearchInput(event) {
  const input = els.focusSearchInput
  if (!input) return
  if (composing || (event && (event.isComposing === true || event.inputType === "insertCompositionText"))) return
  if (els.focusSearchClear) els.focusSearchClear.hidden = input.value === ""
  queueFocusSearch(input.value)
}

function onSearchCompositionStart() {
  composing = true
  clearSearchTimer()
}

function onSearchCompositionEnd() {
  composing = false
  const input = els.focusSearchInput
  if (!input) return
  if (els.focusSearchClear) els.focusSearchClear.hidden = input.value === ""
  applyFocusQuery(input.value)
}

function onSearchKeydown(event) {
  if (!event || event.isComposing === true) return
  if (event.key !== "Escape") return
  const input = els.focusSearchInput
  if (!input) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  if (input.value !== "") clearFocusSearch(true)
  else if (typeof input.blur === "function") input.blur()
}

function onSearchEscapeCapture(event) {
  if (!event || event.key !== "Escape" || event.isComposing === true) return
  const input = els.focusSearchInput
  if (!input) return
  const target = event.target
  const inSearch = target === input || Boolean(target && typeof input.contains === "function" && input.contains(target))
  if (!inSearch) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation()
  if (input.value !== "") clearFocusSearch(true)
  else if (typeof input.blur === "function") input.blur()
}

function onSearchClear() {
  clearFocusSearch(true)
}

function onSearchReset() {
  clearFocusSearch(true)
}

function focusSearchVisible() {
  const input = els.focusSearchInput
  if (!input) return false
  if (input.hidden === true) return false
  if (els.focusSearch && els.focusSearch.hidden === true) return false
  if (els.focusPanel && typeof els.focusPanel.closest === "function" && els.focusPanel.closest("[hidden]")) return false
  const workPage = els.focusPanel && typeof els.focusPanel.closest === "function" ? els.focusPanel.closest(".work-page") : null
  if (workPage && workPage.hidden === true) return false
  const rect = typeof input.getBoundingClientRect === "function" ? input.getBoundingClientRect() : null
  if (rect && (rect.width <= 0 || rect.height <= 0)) return false
  return true
}

export function focusSearchSlashKey(event) {
  if (!event || event.defaultPrevented) return
  if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return
  const target = event.target
  if (target && typeof target.closest === "function" && target.closest("input, textarea, select, [contenteditable]")) return
  if (!focusSearchVisible()) return
  const input = els.focusSearchInput
  if (!input) return
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (typeof input.focus === "function") input.focus()
  if (typeof input.select === "function") input.select()
}

export function wireFocusSearch(deps) {
  if (deps && typeof deps.renderFocus === "function") renderFocusHook = deps.renderFocus
  if (wired) return
  wired = true
  if (els.focusSearchClear) els.focusSearchClear.hidden = true
  if (els.focusSearchSummary) els.focusSearchSummary.hidden = true
  if (els.focusSearchEmpty) els.focusSearchEmpty.hidden = true
  if (els.focusSearchHistory) els.focusSearchHistory.hidden = true
  const input = els.focusSearchInput
  if (input) {
    input.addEventListener("input", onSearchInput)
    input.addEventListener("compositionstart", onSearchCompositionStart)
    input.addEventListener("compositionend", onSearchCompositionEnd)
    input.addEventListener("keydown", onSearchKeydown)
  }
  if (els.focusSearchClear) els.focusSearchClear.addEventListener("click", onSearchClear)
  if (els.focusSearchReset) els.focusSearchReset.addEventListener("click", onSearchReset)
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("keydown", focusSearchSlashKey)
    window.addEventListener("keydown", onSearchEscapeCapture, true)
  }
  state.focusSearchLoadHistory = () => (String(state.focusQuery ?? "").trim() !== "" ? startFocusSearchHistory() : Promise.resolve(false))
  const initial = String(state.focusQuery ?? "") !== "" && String(state.focusQuery ?? "").trim() !== "" ? state.focusQuery : focusSearchQueryFromUrl()
  if (initial.trim() !== "") {
    if (input) input.value = initial
    if (els.focusSearchClear) els.focusSearchClear.hidden = false
    state.focusQuery = initial.trim()
    state.focusSearchContext = createFocusSearchContext(state.focusQuery)
  }
}

export { FOCUS_SEARCH_DEBOUNCE_MS, FOCUS_SEARCH_HISTORY_LIMIT, FOCUS_SEARCH_HISTORY_INITIAL_PAGES, FOCUS_SEARCH_RENDER_WINDOW, FOCUS_SEARCH_RENDER_STEP }
