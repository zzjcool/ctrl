import { t, onLocaleChange } from "./i18n.js"
import { api, messageOf } from "./api.js"
import { el } from "./web-utils.js"
import { absoluteTime, timeAgo } from "./time-format.js"
import { skeletonLine } from "./skeleton.js"
import { createVirtualList } from "./virtual-list.js"

let PROMPT_TEXT = t("timeline.enter-keywords-press-enter-to-search-all-cha")
onLocaleChange(() => { PROMPT_TEXT = t("timeline.enter-keywords-press-enter-to-search-all-cha") })

let EMPTY_TEXT = t("timeline.no-matching-chats-found")
onLocaleChange(() => { EMPTY_TEXT = t("timeline.no-matching-chats-found") })

let MORE_TEXT = t("timeline.load-earlier-matches")
onLocaleChange(() => { MORE_TEXT = t("timeline.load-earlier-matches") })

let LOADING_TEXT = t("iui.loading")
onLocaleChange(() => { LOADING_TEXT = t("iui.loading") })

let SEARCH_FAILED = t("timeline.search-failed")
onLocaleChange(() => { SEARCH_FAILED = t("timeline.search-failed") })

const view = {
  scope: "memory",
  query: "",
  hits: [],
  hasMore: false,
  nextBefore: null,
  error: "",
  searched: false,
  loading: false,
  ticket: 0,
  epoch: 0,
}

let openTimeline = () => {}

let wiring = null

let hitsVirtual = null

let hitsRenderedEpoch = -1

function eventTypeLabel(type) {
  switch (String(type ?? "")) {
    case "user_message":
      return t("timeline.you")
    case "assistant_message":
      return t("mention-model.assistant")
    case "tool_call":
    case "tool_result":
      return t("timeline.tool")
    default:
      return t("timeline.record")
  }
}

function timelineSearchPath(query, before) {
  const encoded = encodeURIComponent(String(query ?? ""))
  const tail = before === null || before === undefined ? "" : `&before=${encodeURIComponent(String(before))}`
  return `/events/search?q=${encoded}${tail}`
}

function timelineHitEl(hit, onOpen) {
  const button = el("button", "timeline-search-hit")
  button.type = "button"
  button.setAttribute("type", "button")
  button.dataset.seq = String(hit.seq)
  const meta = el("span", "timeline-search-meta")
  meta.appendChild(el("span", "timeline-search-kind", eventTypeLabel(hit.type)))
  meta.appendChild(el("span", "timeline-search-seq", `#${String(hit.seq)}`))
  const when = typeof hit.ts === "string" && hit.ts !== "" ? timeAgo(hit.ts) : ""
  const time = el("span", "timeline-search-time", when)
  if (when !== "") time.title = absoluteTime(hit.ts)
  meta.appendChild(time)
  button.appendChild(meta)
  button.appendChild(el("p", "timeline-search-snippet", String(hit.snippet ?? "")))
  button.addEventListener("click", () => {
    if (typeof onOpen === "function") onOpen(hit.seq)
  })
  return button
}

const SEARCH_SKELETON_ROWS = 4

function searchSkeletonRow(index) {
  const row = el("div", "timeline-search-skeleton")
  const meta = el("span", "timeline-search-meta")
  const kind = el("span", "timeline-search-kind")
  kind.appendChild(skeletonLine())
  const seq = el("span", "timeline-search-seq")
  seq.appendChild(skeletonLine())
  const when = el("span", "timeline-search-time timeline-search-time-skeleton")
  when.appendChild(skeletonLine())
  meta.append(kind, seq, when)
  row.appendChild(meta)
  const snippet = el("span", "timeline-search-snippet")
  snippet.append(skeletonLine(), skeletonLine())
  row.appendChild(snippet)
  if (index === 0) row.appendChild(el("span", "skeleton-label", t("timeline.searching-chat")))
  return row
}

function byId(id) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById(id)
}

function nodes() {
  return {
    tabMemory: byId("memory-scope-memory"),
    tabTimeline: byId("memory-scope-timeline"),
    memoryView: byId("memory-view"),
    panel: byId("timeline-search"),
    form: byId("timeline-search-form"),
    input: byId("timeline-search-query"),
    hits: byId("timeline-search-hits"),
    empty: byId("timeline-search-empty"),
    error: byId("timeline-search-error"),
    more: byId("timeline-search-more"),
  }
}

function timelineSearchItems() {
  const items = view.hits.map((hit, index) => ({ kind: "hit", hit, key: `hit:${String(hit.seq)}:${index}` }))
  if (view.loading === true) {
    const count = view.hits.length === 0 ? SEARCH_SKELETON_ROWS : 2
    for (let index = 0; index < count; index += 1) items.push({ kind: "skeleton", index, key: `skeleton:${view.epoch}:${index}` })
  }
  return items
}

function renderTimelineSearch() {
  const dom = nodes()
  if (dom.hits) {
    if (!hitsVirtual || hitsVirtual.host !== dom.hits) {
      if (hitsVirtual) hitsVirtual.destroy()
      hitsVirtual = createVirtualList({
        host: dom.hits,
        threshold: 40,
        overscan: 6,
        estimateHeight: 88,
        keyOf: (item) => item.key,
        renderItem: (item) => (item.kind === "skeleton" ? searchSkeletonRow(item.index) : timelineHitEl(item.hit, openTimeline)),
      })
      hitsRenderedEpoch = -1
    }
    const items = timelineSearchItems()
    if (hitsRenderedEpoch !== view.epoch) {
      hitsVirtual.reset(items)
      hitsRenderedEpoch = view.epoch
    } else {
      hitsVirtual.sync(items, { immediate: true })
    }
  }
  if (dom.empty) {
    const prompt = view.query === "" && !view.searched && view.error === "" && !view.loading
    const none = view.searched && view.error === "" && !view.loading && view.hits.length === 0
    if (prompt) {
      dom.empty.hidden = false
      dom.empty.textContent = PROMPT_TEXT
    } else if (none) {
      dom.empty.hidden = false
      dom.empty.textContent = EMPTY_TEXT
    } else {
      dom.empty.hidden = true
    }
  }
  if (dom.error) {
    dom.error.hidden = view.error === ""
    dom.error.textContent = view.error
  }
  if (dom.more) {
    const more = view.hasMore === true && view.nextBefore !== null
    dom.more.hidden = !more
    dom.more.disabled = view.loading === true
    dom.more.textContent = view.loading ? LOADING_TEXT : MORE_TEXT
  }
}

function setMemoryScope(scope) {
  const next = scope === "timeline" ? "timeline" : "memory"
  view.scope = next
  const dom = nodes()
  if (dom.memoryView) dom.memoryView.hidden = next === "timeline"
  if (dom.panel) dom.panel.hidden = next !== "timeline"
  if (dom.tabMemory) dom.tabMemory.setAttribute("aria-selected", next === "memory" ? "true" : "false")
  if (dom.tabTimeline) dom.tabTimeline.setAttribute("aria-selected", next === "timeline" ? "true" : "false")
  renderTimelineSearch()
}

function resetResults() {
  view.query = ""
  view.hits = []
  view.hasMore = false
  view.nextBefore = null
  view.error = ""
  view.searched = false
  view.loading = false
  view.epoch += 1
}

async function searchPage(query, before, append) {
  const ticket = ++view.ticket
  view.query = query
  view.error = ""
  view.loading = true
  if (!append) {
    view.hits = []
    view.hasMore = false
    view.nextBefore = null
    view.searched = false
    view.epoch += 1
  }
  renderTimelineSearch()
  try {
    const data = await api(timelineSearchPath(query, before))
    if (ticket !== view.ticket) return
    const rows = data && Array.isArray(data.hits) ? data.hits.filter((hit) => hit && typeof hit === "object") : []
    view.hits = append ? view.hits.concat(rows) : rows
    view.hasMore = Boolean(data && data.hasMore === true)
    const next = data ? data.nextBefore : null
    view.nextBefore = typeof next === "number" && Number.isFinite(next) ? next : null
    view.searched = true
    view.loading = false
    view.error = ""
  } catch (error) {
    if (ticket !== view.ticket) return
    view.loading = false
    view.error = `${SEARCH_FAILED}${messageOf(error)}`
    if (!append) {
      view.hits = []
      view.searched = true
    }
  }
  renderTimelineSearch()
}

function submitSearch() {
  const dom = nodes()
  const raw = dom.input ? String(dom.input.value ?? "") : ""
  const query = raw.trim()
  if (query === "") {
    view.ticket += 1
    resetResults()
    renderTimelineSearch()
    return
  }
  void searchPage(query, null, false)
}

function loadMore() {
  if (view.loading || !view.searched) return
  if (view.hasMore !== true || view.nextBefore === null) return
  if (view.query === "") return
  void searchPage(view.query, view.nextBefore, true)
}

export function wireTimelineSearch(host) {
  if (wiring !== null) return false
  if (host && typeof host.openTimeline === "function") openTimeline = host.openTimeline
  const dom = nodes()
  const onSubmit = (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    submitSearch()
  }
  const onMore = () => loadMore()
  const onMemoryTab = () => setMemoryScope("memory")
  const onTimelineTab = () => setMemoryScope("timeline")
  if (dom.form) dom.form.addEventListener("submit", onSubmit)
  if (dom.more) dom.more.addEventListener("click", onMore)
  if (dom.tabMemory) dom.tabMemory.addEventListener("click", onMemoryTab)
  if (dom.tabTimeline) dom.tabTimeline.addEventListener("click", onTimelineTab)
  wiring = { dom, onSubmit, onMore, onMemoryTab, onTimelineTab }
  setMemoryScope(view.scope)
  return true
}

export function __resetTimelineSearchForTests() {
  if (wiring !== null) {
    const dom = wiring.dom
    if (dom.form) dom.form.removeEventListener("submit", wiring.onSubmit)
    if (dom.more) dom.more.removeEventListener("click", wiring.onMore)
    if (dom.tabMemory) dom.tabMemory.removeEventListener("click", wiring.onMemoryTab)
    if (dom.tabTimeline) dom.tabTimeline.removeEventListener("click", wiring.onTimelineTab)
    wiring = null
  }
  openTimeline = () => {}
  view.scope = "memory"
  view.ticket += 1
  resetResults()
  if (hitsVirtual) {
    hitsVirtual.destroy()
    hitsVirtual = null
  }
  hitsRenderedEpoch = -1
  const dom = nodes()
  if (dom.input) dom.input.value = ""
  if (dom.hits) dom.hits.replaceChildren()
  setMemoryScope("memory")
}
