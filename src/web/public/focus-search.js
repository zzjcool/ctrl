import { FOCUS_API } from "./constants.js"
import { state, els } from "./store.js"
import { request } from "./api.js"
import { readFocus } from "./focus-read.js"
import { FOCUS_STATE_LABEL } from "./focus-status.js"
import { syncFocusList } from "./focus-sync.js"

const FOCUS_SEARCH_DEBOUNCE_MS = 180
const FOCUS_SEARCH_HISTORY_LIMIT = 999
const FOCUS_SEARCH_HISTORY_PAGES = 8
const FOCUS_SEARCH_STATE_WORDS = {
  open: "待做 open",
  queued: "排队 queued",
  waiting: "等待 等待中 waiting",
  doing: "在跑 正在 doing",
  blocked: "等你处理 阻塞 等待 blocked",
  review: "待复核 复核 review",
  done: "已完成 完成 done",
  dropped: "已放弃 放弃 dropped",
  failed: "已失败 失败 failed",
  unread: "未读 刚交付 unread",
  archived: "已归档 归档 archive archived",
}
let renderFocusHook = () => {}
let searchTimer = null
let pendingInput = ""
let composing = false
let wired = false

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
    pushParts(parts, job.state === "running" ? "在跑" : "")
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
  const stateText = [item.state, focusStateWords(item.state)]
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
  if (!item || item.state !== "blocked") return false
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  return refs.some((ref) => ref && ref.met !== true && ref.kind === "user" && ref.question)
}

export function focusSearchView(state) {
  const query = typeof state?.focusQuery === "string" ? state.focusQuery.trim() : ""
  if (query === "") return null
  const context = state.focusSearchContext && typeof state.focusSearchContext.matches === "function" ? state.focusSearchContext : createFocusSearchContext(query)
  const allLive = Array.isArray(state.focus) ? state.focus : []
  const live = allLive.filter((item) => context.matches(item))
  const waiting = live.filter((item) => focusAsksUser(item))
  const waitingIds = new Set(waiting.map((item) => item.id))
  const unread = live.filter((item) => item !== null && typeof item === "object" && item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed") && !waitingIds.has(item.id))
  unread.sort((left, right) => String(right.deliveredAt ?? "").localeCompare(String(left.deliveredAt ?? "")))
  const liveIds = new Set(allLive.map((item) => String(item.id)))
  const seen = new Set()
  const pick = (raw) => {
    if (!Array.isArray(raw)) return []
    const out = []
    for (const item of raw) {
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
      syncFocusList(list, [], { hidden: items.length === 0 })
      return
    }
    syncFocusList(list, items.map((item) => {
      const row = cardFor(item, origin)
      if (!row) return item
      row.dataset.origin = origin
      return row
    }), { hidden: items.length === 0 })
  }
  if (els.focusSearchDoneHead) {
    els.focusSearchDoneHead.hidden = finished.length === 0
    els.focusSearchDoneHead.textContent = finished.length === 0 ? "" : `已完成 · 匹配 ${finished.length}`
  }
  put(els.focusSearchDoneList, finished, "finished")
  if (els.focusSearchArchiveHead) {
    els.focusSearchArchiveHead.hidden = archived.length === 0
    els.focusSearchArchiveHead.textContent = archived.length === 0 ? "" : `已归档 · 匹配 ${archived.length}`
  }
  put(els.focusSearchArchiveList, archived, "archive")
  if (els.focusSearchHistory) els.focusSearchHistory.hidden = !searching || (finished.length === 0 && archived.length === 0)
  if (els.focusSearchSummary) {
    const historyLoading = searching && state.focusSearchHistoryLoading === true && state.focusSearchHistoryLoaded !== true
    els.focusSearchSummary.hidden = !searching
    els.focusSearchSummary.textContent = searching ? (historyLoading ? `匹配 ${total} 条 · 正在读取历史…` : `匹配 ${total} 条`) : ""
  }
  if (searching && els.focusEmpty) els.focusEmpty.hidden = true
  if (els.focusSearchEmpty) {
    const historyLoading = searching && state.focusSearchHistoryLoading === true && state.focusSearchHistoryLoaded !== true
    const noMatch = searching && source.loaded === true && source.error !== true && !historyLoading && total === 0
    els.focusSearchEmpty.hidden = !noMatch
    if (noMatch && els.focusSearchEmptyText) els.focusSearchEmptyText.textContent = `没有匹配“${query}”的 Focus`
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

async function fetchFinishedFocus() {
  const out = []
  let cursor = null
  for (let page = 0; page < FOCUS_SEARCH_HISTORY_PAGES; page += 1) {
    const base = `${FOCUS_API}?view=finished&limit=${FOCUS_SEARCH_HISTORY_LIMIT}`
    const url = cursor === null ? base : `${base}&cursor=${encodeURIComponent(cursor)}`
    const data = await request(url)
    const items = readFocus(data)
    if (items === null) throw new Error("bad finished focus page")
    out.push(...items)
    const next = data && typeof data.nextCursor === "string" && data.nextCursor !== "" ? data.nextCursor : null
    if (next === null) break
    cursor = next
  }
  return out
}

async function fetchArchivedFocus() {
  const data = await request(`${FOCUS_API}?archived=1&limit=${FOCUS_SEARCH_HISTORY_LIMIT}`)
  const items = readFocus(data)
  if (items === null) throw new Error("bad archived focus page")
  return items
}

export function startFocusSearchHistory() {
  if (state.focusSearchHistoryLoading === true) return Promise.resolve(false)
  if (state.focusSearchHistoryLoaded === true) return Promise.resolve(true)
  if (String(state.focusQuery ?? "").trim() === "") return Promise.resolve(false)
  state.focusSearchHistoryLoading = true
  state.focusSearchHistoryError = false
  return Promise.allSettled([fetchFinishedFocus(), fetchArchivedFocus()])
    .then((results) => {
      const finished = results[0].status === "fulfilled" ? results[0].value : []
      const archived = results[1].status === "fulfilled" ? results[1].value : []
      state.focusSearchFinished = uniqueFocusItems(finished)
      state.focusSearchArchived = uniqueFocusItems(archived).map((item) => ({ ...item, archived: true }))
      state.focusSearchHistoryError = results.some((entry) => entry.status === "rejected")
      state.focusSearchHistoryLoaded = true
      return state.focusSearchHistoryError !== true
    })
    .catch(() => {
      state.focusSearchHistoryError = true
      state.focusSearchHistoryLoaded = true
      return false
    })
    .finally(() => {
      state.focusSearchHistoryLoading = false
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
  clearSearchTimer()
  pendingInput = ""
  if (els.focusSearchInput && els.focusSearchInput.value !== raw) els.focusSearchInput.value = raw
  if (els.focusSearchClear) els.focusSearchClear.hidden = raw === ""
  state.focusQuery = trimmed
  state.focusSearchContext = trimmed === "" ? null : createFocusSearchContext(trimmed)
  if (trimmed === "") {
    state.focusSearchFinished = []
    state.focusSearchArchived = []
    state.focusSearchHistoryLoaded = false
    state.focusSearchHistoryError = false
  }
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
