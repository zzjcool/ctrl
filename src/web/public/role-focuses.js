import { t, onLocaleChange } from "./i18n.js"
import { messageOf, request } from "./api.js"
import { ROLES_API } from "./constants.js"
import { FOCUS_STATE_LABEL } from "./focus-status.js"
import { createChip } from "./chip.js"
import { formatHash } from "./route.js"
import { skeletonLine } from "./skeleton.js"
import { el, fill, oneLine, retryButton } from "./web-utils.js"
import { timeLabel, toDate } from "./time-format.js"

const DEFAULT_LIMIT = 20
const SKELETON_ROWS = 2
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
  const limit = Math.max(1, Math.floor(finiteNumber(source.limit, DEFAULT_LIMIT)))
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
  const top = el("span", "role-focus-top")
  const title = el("span", "role-focus-title", oneLine(item.title) || item.id)
  top.append(title)
  const chip = focusChipOf(item)
  if (chip !== null) top.append(chip)
  link.append(top)
  const summary = oneLine(item.summary)
  if (summary !== "") link.append(el("span", "role-focus-summary", summary))
  const meta = el("span", "role-focus-meta")
  meta.append(focusTimeNode(item), el("span", "role-focus-id is-mono", item.id))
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

function moreButtonOf(state, onClick) {
  const button = el("button", "role-recent-more")
  button.type = "button"
  const remaining = Math.max(0, state.total - state.items.length)
  button.disabled = state.loadingMore
  button.setAttribute("aria-busy", state.loadingMore ? "true" : "false")
  button.textContent = state.loadingMore ? t("iui.loading") : t("roles.load-more-0-remaining", [remaining])
  button.addEventListener("click", onClick)
  return button
}

function bodyNodes(state, handlers) {
  const nodes = []
  if (state.items.length > 0) {
    const list = el("ul", "role-focus-list")
    for (const item of state.items) list.append(focusRowOf(item))
    nodes.push(list)
  }
  if (state.error !== "") nodes.push(errorNode(state.error, handlers.retry))
  if (state.moreError !== "") nodes.push(errorNode(state.moreError, handlers.retry))
  if (state.loaded && state.items.length === 0 && state.error === "") {
    nodes.push(el("p", "panel-empty role-recent-empty", EMPTY_TEXT))
  }
  const hasMore = state.hasMore || state.items.length < state.total
  if (state.loaded && hasMore) nodes.push(moreButtonOf(state, handlers.more))
  return nodes
}

function paintRoleFocuses(state, countNode, bodyNode, handlers) {
  countNode.textContent = t("roles.0-total", [state.total])
  if (state.loading && !state.loaded) {
    fill(bodyNode, [skeletonRows()])
    return
  }
  fill(bodyNode, bodyNodes(state, handlers))
}

export function createRoleFocusesSection(role, isActive) {
  const active = typeof isActive === "function" ? isActive : () => true
  const roleId = role !== null && typeof role === "object" ? idOf(role.id) : ""
  const section = el("section", "role-recent")
  section.setAttribute("aria-label", TITLE_TEXT)
  const head = el("div", "role-recent-head")
  const count = el("span", "role-recent-count", t("roles.0-total-2"))
  head.append(el("h3", "role-recent-title", TITLE_TEXT), count)
  const body = el("div", "role-recent-body")
  section.append(head, body)
  const state = {
    items: [],
    total: 0,
    limit: DEFAULT_LIMIT,
    hasMore: false,
    loading: true,
    loaded: false,
    loadingMore: false,
    error: "",
    moreError: "",
    seq: 0,
  }
  const paint = () => {
    if (!active()) return
    paintRoleFocuses(state, count, body, handlers)
  }
  async function load(offset, append) {
    const seq = state.seq + 1
    state.seq = seq
    if (append) {
      state.loadingMore = true
      state.moreError = ""
    } else {
      state.loading = true
      state.error = ""
      state.moreError = ""
    }
    paint()
    try {
      const data = await request(focusEndpoint(roleId, state.limit, offset))
      if (!active() || seq !== state.seq) return
      const list = normalizeRoleFocusList(data)
      state.items = append ? state.items.concat(list.items) : list.items
      state.total = list.total
      state.limit = list.limit > 0 ? list.limit : state.limit
      state.hasMore = list.hasMore
      state.loaded = true
      state.error = ""
      state.moreError = ""
    } catch (error) {
      if (!active() || seq !== state.seq) return
      if (append) state.moreError = messageOf(error)
      else state.error = messageOf(error)
    } finally {
      if (active() && seq === state.seq) {
        state.loading = false
        state.loadingMore = false
        paint()
      }
    }
  }
  const handlers = {
    retry() {
      if (state.loadingMore) return
      if (state.items.length > 0) void load(state.items.length, true)
      else void load(0, false)
    },
    more() {
      if (state.loadingMore) return
      void load(state.items.length, true)
    },
  }
  paint()
  if (active()) void load(0, false)
  return section
}
