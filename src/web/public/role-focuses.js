import { t, onLocaleChange } from "./i18n.js"
import { messageOf, request } from "./api.js"
import { ROLES_API } from "./constants.js"
import { FOCUS_STATE_LABEL } from "./focus-status.js"
import { createChip } from "./chip.js"
import { formatHash } from "./route.js"
import { skeletonLine } from "./skeleton.js"
import { el, fill, oneLine, retryButton } from "./web-utils.js"
import { timeLabel, toDate } from "./time-format.js"
import { createVirtualList } from "./virtual-list.js"

const DEFAULT_VISIBLE = 3
const FALLBACK_LIMIT = 20
const ALL_PAGE_LIMIT = 100
const SKELETON_ROWS = 3
let TITLE_TEXT = t("roles.recent-focus-runs")
onLocaleChange(() => { TITLE_TEXT = t("roles.recent-focus-runs") })
let SKELETON_TEXT = t("roles.loading-recent-focus")
onLocaleChange(() => { SKELETON_TEXT = t("roles.loading-recent-focus") })
let EMPTY_TEXT = t("roles.this-role-hasn-t-run-any-focus-yet")
onLocaleChange(() => { EMPTY_TEXT = t("roles.this-role-hasn-t-run-any-focus-yet") })
let ERROR_PREFIX = t("roles.failed-to-load-recent-focus")
onLocaleChange(() => { ERROR_PREFIX = t("roles.failed-to-load-recent-focus") })

function stringOf(value) {
  return typeof value === "string" ? value : ""
}

function idOf(value) {
  return value === undefined || value === null ? "" : String(value)
}

function finiteNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function normalizeRoleFocusItem(raw) {
  const value = raw !== null && typeof raw === "object" ? raw : {}
  return {
    id: idOf(value.id),
    title: stringOf(value.title),
    summary: stringOf(value.summary),
    state: stringOf(value.state),
    actorState: stringOf(value.actorState),
    actorStatus: stringOf(value.actorStatus),
    roleId: idOf(value.roleId),
    roleName: stringOf(value.roleName),
    updatedAt: stringOf(value.updatedAt),
    deliveredAt: stringOf(value.deliveredAt),
  }
}

export function normalizeRoleFocusList(raw) {
  const source = raw !== null && typeof raw === "object" ? raw : {}
  const rawItems = Array.isArray(source.items) ? source.items : []
  const items = rawItems.map(normalizeRoleFocusItem).filter((item) => item.id !== "")
  const total = Math.max(0, Math.floor(finiteNumber(source.total, items.length)))
  const limit = Math.max(1, Math.floor(finiteNumber(source.limit, FALLBACK_LIMIT)))
  const offset = Math.max(0, Math.floor(finiteNumber(source.offset, 0)))
  const hasMore = typeof source.hasMore === "boolean" ? source.hasMore : items.length < total
  return { items, total, limit, offset, hasMore }
}

function focusEndpoint(roleId, limit, offset) {
  return `${ROLES_API}/${encodeURIComponent(roleId)}/focuses?limit=${limit}&offset=${offset}`
}

function focusStampOf(item) {
  const terminal = item.state === "done" || item.state === "failed"
  return terminal && item.deliveredAt !== "" ? item.deliveredAt : item.updatedAt
}

function focusTimeNode(item) {
  const when = focusStampOf(item)
  const at = toDate(when)
  const node = el("time", "role-focus-time", at === null ? "" : timeLabel(at))
  return node
}

function focusChipOf(item) {
  const label = FOCUS_STATE_LABEL[item.state] || item.state
  return createChip({ label, state: item.state, tone: item.state, className: "role-focus-state" })
}

function focusLinkOf(item) {
  const link = el("a", "role-focus-link")
  const href = formatHash("focus", item.id)
  link.href = href
  link.setAttribute("href", href)
  link.append(el("span", "role-focus-title", oneLine(item.title) || item.id))
  const summary = oneLine(item.summary)
  if (summary !== "") link.append(el("span", "role-focus-summary", summary))
  const meta = el("span", "role-focus-meta")
  const chip = focusChipOf(item)
  if (chip !== null) meta.append(chip)
  meta.append(focusTimeNode(item))
  link.append(meta)
  return link
}

function focusRowOf(item) {
  const row = el("li", "role-focus-row")
  row.append(focusLinkOf(item))
  return row
}

function skeletonRows() {
  const wrap = el("div", "role-recent-loading")
  for (let index = 0; index < SKELETON_ROWS; index += 1) {
    const row = el("div", "role-recent-skeleton")
    row.append(skeletonLine(), skeletonLine())
    wrap.append(row)
  }
  wrap.append(el("span", "skeleton-label", SKELETON_TEXT))
  return wrap
}

function errorNode(message, onRetry) {
  const line = el("p", "panel-note is-fail role-recent-error")
  line.setAttribute("role", "alert")
  line.append(el("span", null, `${ERROR_PREFIX}${message}`), retryButton(onRetry))
  return line
}

function listIdOf(roleId) {
  const safe = roleId.replace(/[^a-zA-Z0-9_-]/gu, "-")
  return `role-focus-list-${safe || "role"}`
}

function toggleButtonOf(state, listId, handlers) {
  const button = el("button", "role-recent-toggle")
  button.type = "button"
  button.setAttribute("aria-controls", listId)
  button.setAttribute("aria-expanded", state.expanded ? "true" : "false")
  button.setAttribute("aria-busy", state.loadingMore ? "true" : "false")
  button.textContent = state.loadingMore
    ? t("iui.loading")
    : state.expanded
      ? t("roles.collapse")
      : t("roles.show-all-0", [state.total])
  button.addEventListener("click", handlers.toggle)
  return button
}

function visibleItems(state) {
  return state.expanded ? state.items : state.items.slice(0, DEFAULT_VISIBLE)
}

function bodyNodes(state, handlers, listId) {
  const nodes = []
  const items = visibleItems(state)
  let list = null
  if (items.length > 0) {
    list = el("ul", "role-focus-list")
    list.id = listId
    nodes.push(list)
  }
  if (state.error !== "") nodes.push(errorNode(state.error, handlers.retry))
  if (state.moreError !== "") nodes.push(errorNode(state.moreError, handlers.retry))
  if (state.loaded && state.items.length === 0 && state.error === "") {
    nodes.push(el("p", "panel-empty role-recent-empty", EMPTY_TEXT))
  }
  if (state.loaded && state.items.length > 0 && state.total > DEFAULT_VISIBLE) {
    nodes.push(toggleButtonOf(state, listId, handlers))
  }
  return { nodes, list, items }
}

function destroyRoleVirtual(state) {
  if (state.virtual) {
    state.virtual.destroy()
    state.virtual = null
  }
}

function paintRoleFocuses(state, countNode, bodyNode, handlers, listId) {
  countNode.textContent = t("roles.0-total", [state.total])
  if (state.loading && !state.loaded) {
    destroyRoleVirtual(state)
    fill(bodyNode, [skeletonRows()])
    return
  }
  const built = bodyNodes(state, handlers, listId)
  destroyRoleVirtual(state)
  fill(bodyNode, built.nodes)
  if (built.list) {
    state.virtual = createVirtualList({
      host: built.list,
      scroller: null,
      isActive: () => state.loaded && bodyNode.isConnected !== false,
      threshold: 40,
      overscan: 6,
      estimateHeight: 96,
      keyOf: (item) => item.id,
      renderItem: (item) => focusRowOf(item),
    })
    state.virtual.sync(built.items, { immediate: true })
  }
}

function toggleHadFocus() {
  if (typeof document === "undefined") return false
  const active = document.activeElement
  return Boolean(active && active.classList && active.classList.contains("role-recent-toggle"))
}

function focusToggle(bodyNode) {
  if (typeof bodyNode.querySelector !== "function") return
  const next = bodyNode.querySelector(".role-recent-toggle")
  if (next && typeof next.focus === "function") next.focus({ preventScroll: true })
}

function createState(roleId) {
  return {
    roleId,
    items: [],
    total: 0,
    limit: FALLBACK_LIMIT,
    hasMore: false,
    expanded: false,
    loading: true,
    loaded: false,
    loadingMore: false,
    error: "",
    moreError: "",
    seq: 0,
    virtual: null,
  }
}

async function loadFirstPage(state, active, paint) {
  const seq = state.seq + 1
  state.seq = seq
  state.loading = true
  state.error = ""
  state.moreError = ""
  paint()
  try {
    const data = await request(focusEndpoint(state.roleId, DEFAULT_VISIBLE, 0))
    if (!active() || seq !== state.seq) return
    const list = normalizeRoleFocusList(data)
    state.items = list.items
    state.total = list.total
    state.limit = list.limit > 0 ? list.limit : FALLBACK_LIMIT
    state.hasMore = list.hasMore
    state.loaded = true
    state.error = ""
  } catch (error) {
    if (!active() || seq !== state.seq) return
    state.error = messageOf(error)
  } finally {
    if (active() && seq === state.seq) {
      state.loading = false
      paint()
    }
  }
}

async function loadAllPages(state, active, paint) {
  const seq = state.seq + 1
  state.seq = seq
  state.loadingMore = true
  state.moreError = ""
  paint()
  try {
    let offset = state.items.length
    let guard = 0
    while (offset < state.total || state.hasMore) {
      const data = await request(focusEndpoint(state.roleId, ALL_PAGE_LIMIT, offset))
      if (!active() || seq !== state.seq) return
      const list = normalizeRoleFocusList(data)
      const before = state.items.length
      state.items = state.items.concat(list.items)
      state.total = Math.max(list.total, state.items.length)
      state.limit = list.limit > 0 ? list.limit : state.limit
      state.hasMore = list.hasMore
      state.loaded = true
      offset = state.items.length
      guard += 1
      if (!list.hasMore || list.items.length === 0 || state.items.length === before || guard > 1000) break
      paint()
    }
    state.hasMore = state.items.length < state.total
  } catch (error) {
    if (!active() || seq !== state.seq) return
    state.moreError = messageOf(error)
  } finally {
    if (active() && seq === state.seq) {
      state.loadingMore = false
      paint()
    }
  }
}

export function createRoleFocusesSection(role, isActive) {
  const active = typeof isActive === "function" ? isActive : () => true
  const roleId = role !== null && typeof role === "object" ? idOf(role.id) : ""
  const listId = listIdOf(roleId)
  const section = el("section", "role-recent")
  section.setAttribute("aria-label", TITLE_TEXT)
  const head = el("div", "role-recent-head")
  const count = el("span", "role-recent-count", t("roles.0-total-2"))
  head.append(el("h3", "role-recent-title", TITLE_TEXT), count)
  const body = el("div", "role-recent-body")
  section.append(head, body)
  const state = createState(roleId)
  const paint = () => {
    if (!active()) return
    const restore = toggleHadFocus()
    paintRoleFocuses(state, count, body, handlers, listId)
    if (restore) focusToggle(body)
  }
  const handlers = {
    retry() {
      if (state.loading || state.loadingMore) return
      if (state.items.length > 0) void loadAllPages(state, active, paint)
      else void loadFirstPage(state, active, paint)
    },
    toggle() {
      if (state.loading || state.loadingMore) return
      if (state.expanded) {
        state.expanded = false
        state.moreError = ""
        paint()
        return
      }
      state.expanded = true
      state.moreError = ""
      if (state.items.length < state.total || state.hasMore) void loadAllPages(state, active, paint)
      else paint()
    },
  }
  paint()
  if (active()) void loadFirstPage(state, active, paint)
  return section
}
