import { NARROW_BREAKPOINT_PX, createSideMenuState, nextEscapeTarget } from "./side-menu.js"
import { cardPaint } from "./card.js"
import { htmlPaint } from "./html.js"
import { IMAGE_MAX_BYTES, isImageType, mediaName, mediaUrl, splitImageMarkers } from "./images.js"
import { iconMarkup } from "./icons.js"
import { renderMarkdown } from "./markdown.js"
import { StreamClient, STREAM_TOPICS } from "./stream.js"
import { TIMELINE_WINDOW, pruneTimeline } from "./timeline-window.js"

const API_ROOT = "/api"

const API = "/api/agent"

const JOBS_API = "/api/jobs"

const FOCUS_API = "/api/focus"
const QUESTIONS_API = "/api/questions"
const MEMORIES_API = "/api/memories"

const PROPOSALS_API = "/api/proposals"
const DEV_MODE_API = "/api/dev-mode"
const SETTINGS_API = "/api/settings"
const HEALTH_API = "/api/health"
const UPLOAD_API = "/api/agent/images"
const AUTH_STATUS_API = "/api/auth/status"
const AUTH_LOGIN_API = "/api/auth/login"
const AUTONOMY_API = "/api/autonomy"
const TIMELINE_API = `${PROPOSALS_API}/timeline`
const ROLLBACK_API = `${PROPOSALS_API}/rollback`

const TAIL = 100
const POLL_RUNNING_MS = 700
const POLL_IDLE_MS = 2500

const POLL_CATCHUP_MS = 60
const OPTIMISTIC_USER_TTL_MS = 60_000
const RESTICK_GAP_PX = 4
const STICK_POLL_MS = 200
const STICK_SLACK_PX = 24
const JUMP_PILL_MIN_ROWS = 2
const MAX_INPUT_HEIGHT = 200

const FOCUS_MAX = 10

const WORKER_TASK_CHARS = 40

const MEMORY_LIMIT = 20

const MEMORY_SEARCH_MS = 320

const AGENT_SNAPSHOT_MS = 5000

const PROPOSAL_TASK_CHARS = 60

const PROPOSAL_DIFF_MAX_LINES = 3000

const PROPOSAL_RESTART_MS = 800

const PROPOSAL_HEALTH_MAX_TRIES = 150

const PROPOSAL_TEST_KEYS = ["typecheck", "unit", "e2e", "contract"]

const PROPOSAL_STATUSES = ["open", "failed", "applied", "discarded"]

const PROPOSAL_REASONS = [
  "green",
  "verification_failed",
  "no_changes",
  "timeout",
  "worker_failed",
  "settle_refused",
  "post_boot_failed",
  "experience_failed",
  "pre_merge_experience_failed",
  "post_boot_experience_failed",
  "timeout_green",
  "auto_applied",
  "manual",
  "manual_merged",
]

const PROPOSAL_REASON_TEXT = {
  green: "全绿",
  verification_failed: "验证失败",
  no_changes: "空 diff",
  timeout: "超时",
  worker_failed: "worker 失败",
  settle_refused: "settle 被拒：找不到 worktree，需人工处理",
  post_boot_failed: "启动自检失败",
  experience_failed: "体验自检失败",
  pre_merge_experience_failed: "合入前体验自检失败，尚未合入",
  post_boot_experience_failed: "启动自检体验失败，已回滚",
  timeout_green: "超时但全绿",
  auto_applied: "自动合入",
  manual: "需在仓库外合并",
  manual_merged: "手工合入",
}

const PROPOSAL_MANUAL_NEXT = "点「应用」不会合入，这条要你在仓库外自己合并"

const SETTING_BLOCKS = [
  { id: "model", label: "模型与推理" },
  { id: "memory", label: "记忆与召回" },
  { id: "jobs", label: "并发与任务" },
  { id: "automation", label: "自动调度" },
  { id: "appearance", label: "外观" },
]

const SETTING_BLOCK_OTHER = { id: "other", label: "其他" }

const SETTINGS_ADVANCED_KEY = "ctrl-settings-advanced"

const state = {
  name: "",
  auth: { required: false, authenticated: true, checked: false, locked: false, busy: false },
  autonomyPaused: null,
  autonomyBusy: false,
  turn: { running: false },
  resumePoint: null,
  eventCount: 0,
  lastActivity: "",

  workerCount: 0,

  workersLoaded: false,

  workerJobs: [],

  jobs: new Map(),

  jobCards: [],

  since: 0,

  oldest: null,

  seen: new Set(),

  rows: [],

  tools: new Map(),
  partialEl: null,
  optimisticRows: [],
  thinkingEl: null,
  loaded: false,
  exhausted: false,
  loadingEarlier: false,
  sending: false,
  aborting: false,
  queued: null,

  optimisticUntil: 0,
  connected: null,
  streamLive: false,
  errors: 0,
  stickToBottom: true,
  lastTimelineScrollTop: 0,
  pendingNewCount: 0,
  jumpPillFrame: 0,
  pillAnchorTop: null,

  focus: [],

  questions: [],

  questionsLoaded: false,

  questionsBusy: false,

  questionsError: false,

  focusLoaded: false,

  focusError: false,

  focusCollapsed: new Set(),

  memoryCount: null,
  focusOpen: null,
  lastDreamAt: "",

  selfEdit: null,
  proposalOpen: null,
  workersMax: null,
  scheduler: null,

  devMode: false,

  windowChars: null,
  windowStart: null,

  drawerOpen: false,
  drawerQuery: "",

  drawerAll: true,
  memories: [],
  memoriesLoaded: false,
  memoriesError: "",

  proposals: [],

  proposalsLoaded: false,

  proposalsError: false,

  proposalsSignature: "",

  proposalDrawerOpen: false,

  proposalDetailId: "",

  proposalDetail: null,

  proposalDiff: "",

  proposalDetailError: "",

  proposalBusy: false,

  proposalApplyState: "",

  proposalNote: "",

  proposalView: "detail",

  timeline: null,

  timelineLoaded: false,

  timelineError: "",

  timelineBusy: false,

  rollbackArmed: "",

  rollbackBusy: false,

  rollbackNote: "",

  settingsOpen: false,

  settings: [],

  settingsLoaded: false,

  settingsAdvanced: false,

  settingsFolded: [],

  settingsDrafts: {},

  settingsNotesOpen: {},

  settingsError: "",

  settingsClamped: [],

  settingsBusy: false,
}

try {
  if ("scrollRestoration" in history) history.scrollRestoration = "manual"
} catch {}

const els = {
  name: document.getElementById("agent-name"),
  events: document.getElementById("status-events"),
  last: document.getElementById("status-last"),
  workers: document.getElementById("status-workers"),
  devModeToggle: document.getElementById("dev-mode-toggle"),
  devModeValue: document.getElementById("dev-mode-value"),
  proposalBlock: document.getElementById("proposal-block"),
  memoryItem: document.getElementById("status-memory-item"),
  memoryValue: document.getElementById("status-memory"),
  windowItem: document.getElementById("status-window-item"),
  windowValue: document.getElementById("status-window"),
  resume: document.getElementById("status-resume"),
  selfEditItem: document.getElementById("status-selfedit-item"),
  selfEditValue: document.getElementById("status-selfedit"),
  proposalsItem: document.getElementById("status-proposals-item"),
  proposalsValue: document.getElementById("status-proposals"),
  schedulerItem: document.getElementById("status-scheduler-item"),
  schedulerValue: document.getElementById("status-scheduler"),
  panelToggle: document.getElementById("panel-toggle"),
  sideClose: document.getElementById("side-close"),
  panelBackdrop: document.getElementById("panel-backdrop"),
  connDot: document.getElementById("conn-dot"),
  connText: document.getElementById("conn-text"),
  barConn: document.getElementById("bar-conn"),
  timeline: document.getElementById("timeline"),
  rows: document.getElementById("rows"),
  jumpPill: document.getElementById("jump-pill"),
  jumpPillCount: document.getElementById("jump-pill-count"),
  empty: document.getElementById("empty"),
  emptyLine: document.getElementById("empty-line"),
  loadWrap: document.getElementById("load-earlier-wrap"),
  loadBtn: document.getElementById("load-earlier"),
  composer: document.getElementById("composer"),
  composerBox: document.getElementById("composer-box"),
  input: document.getElementById("input"),
  attach: document.getElementById("attach"),
  file: document.getElementById("file"),
  send: document.getElementById("send"),
  sendLabel: document.getElementById("send-label"),
  runPanel: document.getElementById("run-panel"),
  statusTitle: document.getElementById("status-title"),
  statusClock: document.getElementById("status-clock"),
  statusRate: document.getElementById("status-rate"),
  timer: document.getElementById("timer"),
  stopButton: document.getElementById("stop-button"),
  queueBar: document.getElementById("queue-bar"),
  queueText: document.getElementById("queue-text"),
  queueCancel: document.getElementById("queue-cancel"),
  hint: document.getElementById("composer-hint"),
  toast: document.getElementById("toast"),
  focusCount: document.getElementById("focus-count"),
  focusForm: document.getElementById("focus-add"),
  focusInput: document.getElementById("focus-input"),
  focusList: document.getElementById("focus-list"),
  focusMore: document.getElementById("focus-more"),
  focusEmpty: document.getElementById("focus-empty"),
  focusError: document.getElementById("focus-error"),
  inboxBlock: document.getElementById("inbox-block"),
  inboxEmpty: document.getElementById("inbox-empty"),
  statusInboxItem: document.getElementById("status-inbox-item"),
  statusInbox: document.getElementById("status-inbox"),
  inboxCount: document.getElementById("inbox-count"),
  inboxList: document.getElementById("inbox-list"),
  inboxError: document.getElementById("inbox-error"),
  workerCount: document.getElementById("worker-count"),
  workerList: document.getElementById("worker-list"),
  workerEmpty: document.getElementById("worker-empty"),
  dreamLine: document.getElementById("dream-line"),
  memoryBtn: document.getElementById("open-memory"),
  memoryBtnCount: document.getElementById("memory-btn-count"),
  drawer: document.getElementById("drawer"),
  drawerSum: document.getElementById("drawer-sum"),
  drawerClose: document.getElementById("drawer-close"),
  drawerForm: document.getElementById("drawer-search"),
  drawerQuery: document.getElementById("drawer-query"),
  drawerAll: document.getElementById("drawer-all"),
  memoryList: document.getElementById("memory-list"),
  memoryEmpty: document.getElementById("memory-empty"),
  memoryError: document.getElementById("memory-error"),
  proposalCount: document.getElementById("proposal-count"),
  proposalList: document.getElementById("proposal-list"),
  proposalEmpty: document.getElementById("proposal-empty"),
  proposalError: document.getElementById("proposal-error"),
  proposalDrawer: document.getElementById("proposal-drawer"),
  proposalTitle: document.getElementById("proposal-title"),
  proposalBadge: document.getElementById("proposal-badge"),
  proposalClose: document.getElementById("proposal-close"),
  proposalBody: document.getElementById("proposal-body"),
  proposalApply: document.getElementById("proposal-apply"),
  proposalDiscard: document.getElementById("proposal-discard"),
  proposalNote: document.getElementById("proposal-note"),
  proposalViewDetail: document.getElementById("proposal-view-detail"),
  proposalViewTimeline: document.getElementById("proposal-view-timeline"),
  proposalTimeline: document.getElementById("proposal-timeline"),
  proposalTimelineOpen: document.getElementById("proposal-timeline-open"),
  authDrawer: document.getElementById("auth-drawer"),
  authForm: document.getElementById("auth-form"),
  authToken: document.getElementById("auth-token"),
  authError: document.getElementById("auth-error"),
  authSubmit: document.getElementById("auth-submit"),
  autonomyToggle: document.getElementById("autonomy-toggle"),
  autonomyLabel: document.getElementById("autonomy-label"),
  settingsToggle: document.getElementById("settings-toggle"),
  settingsDrawer: document.getElementById("settings-drawer"),
  settingsClose: document.getElementById("settings-close"),
  settingsTools: document.getElementById("settings-tools"),
  settingsError: document.getElementById("settings-error"),
  settingsClamped: document.getElementById("settings-clamped"),
  settingsBody: document.getElementById("settings-body"),
  settingsPanel: document.getElementById("settings-panel"),
  settingsBack: document.getElementById("settings-back"),
  settingsSlot: document.querySelector("#settings-drawer > .drawer-box"),
  updateRow: document.getElementById("update-row"),
  updateLine: document.getElementById("update-line"),
  updateInstall: document.getElementById("update-install"),
  aside: document.getElementById("aside"),
  asideScroll: document.querySelector("#aside .aside-scroll"),
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function skeletonLine() {
  return el("span", "skeleton-line")
}

function logSkeleton(label) {
  const box = el("span", "skeleton-lines")
  for (let index = 0; index < 4; index += 1) box.appendChild(skeletonLine())
  box.appendChild(el("span", "skeleton-label", label))
  return box
}

function noteSkeleton(label) {
  const box = el("p", "fence-note disclosure-label")
  box.appendChild(skeletonLine())
  box.appendChild(el("span", "skeleton-label", label))
  return box
}

const BOOT_ROW_MIN = 3

const BOOT_ROW_MAX = 16

function bootRow(index) {
  const row = el("div", "boot-row")
  const body = el("div", "skeleton-lines")
  const bars = 3 + (index % 3)
  for (let count = 0; count < bars; count += 1) body.appendChild(skeletonLine())
  row.append(body, el("span", "skeleton-line"))
  return row
}

function fillBootRows(rows, height) {
  const total = rows.getBoundingClientRect().height
  const count = rows.childElementCount
  const height0 = total / count
  if (!(height0 > 0) || !(height > 0)) return
  const wanted = Math.min(BOOT_ROW_MAX, Math.max(BOOT_ROW_MIN, Math.ceil(height / height0)))
  while (rows.childElementCount < wanted) rows.appendChild(bootRow(rows.childElementCount))
}

function mountBootSkeleton() {
  const host = els.timeline ? els.timeline.parentElement : null
  if (!host || host.querySelector(".boot-skeleton")) return
  const box = el("div", "boot-skeleton")
  const rows = el("div", "boot-skeleton-rows")
  for (let index = 0; index < BOOT_ROW_MIN; index += 1) rows.appendChild(bootRow(index))
  box.appendChild(rows)
  box.appendChild(el("span", "skeleton-label", "正在读取会话"))
  host.insertBefore(box, els.timeline.nextSibling)
  fillBootRows(rows, els.timeline.clientHeight)
}

function clearBootSkeleton() {
  const host = els.timeline ? els.timeline.parentElement : null
  const box = host ? host.querySelector(".boot-skeleton") : null
  if (box) box.remove()
}

function oneLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim()
}

function messageOf(error) {
  if (error && typeof error.message === "string" && error.message) return error.message
  return String(error)
}

function numberOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

const pad2 = (n) => String(n).padStart(2, "0")

function toDate(value) {
  const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""))
  if (!Number.isFinite(ms)) return null
  return new Date(ms)
}

function dayKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function dayLabel(date) {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const gap = Math.round((today.getTime() - day.getTime()) / 86_400_000)
  if (gap === 0) return "今天"
  if (gap === 1) return "昨天"
  if (date.getFullYear() === today.getFullYear()) return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  return dayKey(date)
}

function timeLabel(date) {
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  return dayKey(date) === dayKey(new Date())
    ? hm
    : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`
}

function timeAgo(value) {
  const date = toDate(value)
  if (!date) return ""
  const diff = Date.now() - date.getTime()
  if (diff < 0) return timeLabel(date)
  if (diff < 45_000) return "刚刚"
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

function absoluteTime(value) {
  const date = toDate(value)
  if (!date) return ""
  return `${dayKey(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ""
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const total = Math.round(ms / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h${pad2(minutes)}m`
  return `${minutes}m${pad2(seconds)}s`
}

function formatQueueWait(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ""
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${Math.max(1, seconds)} 秒`
  return `${Math.round(ms / 60_000)} 分钟`
}

function queueWaitLabel(job) {
  if (String(job.state || "") === "queued") return "排队中"
  if (typeof job.queuedMs !== "number" || !Number.isFinite(job.queuedMs)) return "—"
  const label = formatQueueWait(job.queuedMs)
  return label === "" ? "—" : `排队 ${label}`
}

async function request(fullPath, options) {
  const init = {
    method: (options && options.method) || "GET",
    headers: { accept: "application/json" },
  }
  if (options && options.body !== undefined) {
    init.headers["content-type"] = "application/json"
    init.body = JSON.stringify(options.body)
  }
  const response = await fetch(fullPath, init)
  const raw = await response.text()
  let data = null
  if (raw) {
    try {
      data = JSON.parse(raw)
    } catch {
      data = { raw }
    }
  }
  if (!response.ok) {
    const serverMessage =
      data && typeof data === "object" && typeof data.error === "string" ? data.error : ""
    if (response.status === 401 && !String(fullPath).startsWith("/api/auth/")) lockForAuth()
    const error = new Error(serverMessage || `HTTP ${response.status}`)
    error.status = response.status
    error.data = data
    throw error
  }
  return data ?? {}
}

function api(path, options) {
  return request(API + path, options)
}

function apiRoot(path, options) {
  return request(API_ROOT + path, options)
}

function lockForAuth() {
  state.auth.required = true
  state.auth.authenticated = false
  if (state.auth.locked) {
    renderAuth()
    return
  }
  state.auth.locked = true
  window.clearTimeout(pollTimer)
  stopStream()
  renderAuth()
}

function unlockForAuth() {
  state.auth.locked = false
  state.auth.authenticated = true
  renderAuth()
}

function applyAuth(status) {
  state.auth.checked = true
  const required = Boolean(status) && status.required === true
  const authenticated = !required || (Boolean(status) && status.authenticated === true)
  state.auth.required = required
  state.auth.authenticated = authenticated
  if (required && !authenticated) lockForAuth()
  else unlockForAuth()
}

function renderAuth() {
  if (!els.authDrawer) return
  const locked = state.auth.locked && state.auth.required
  els.authDrawer.hidden = !locked
  if (els.authSubmit) els.authSubmit.disabled = state.auth.busy === true && locked
}

async function refreshAuth() {
  try {
    applyAuth(await request(AUTH_STATUS_API))
  } catch (error) {
    state.auth.checked = true
    if (error && error.status === 401) lockForAuth()
  }
}

async function submitAuth(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  if (!els.authToken) return
  const token = els.authToken.value.trim()
  if (token === "") {
    if (els.authError) {
      els.authError.hidden = false
      els.authError.textContent = "先填 token"
    }
    return
  }
  state.auth.busy = true
  renderAuth()
  if (els.authError) els.authError.hidden = true
  try {
    await request(AUTH_LOGIN_API, { method: "POST", body: { token } })
    window.location.reload()
  } catch (error) {
    state.auth.busy = false
    renderAuth()
    if (els.authError) {
      els.authError.hidden = false
      els.authError.textContent = error && error.status === 401 ? "token 不对" : `解锁失败：${messageOf(error)}`
    }
  }
}

function setConnected(ok) {
  state.connected = ok
  els.connDot.className = ok ? "dot dot-ok" : "dot dot-fail"
  els.connText.textContent = ok ? "已连接" : "连接断开"
  els.connText.classList.toggle("is-fail", !ok)
  els.barConn.textContent = ok ? "已连接" : "连接断开"
  document.body.classList.toggle("is-conn-fail", !ok)
}

let toastTimer = 0
function toast(message) {
  els.toast.textContent = String(message)
  els.toast.hidden = false
  els.toast.classList.add("show")
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    els.toast.classList.remove("show")
    els.toast.hidden = true
  }, 3600)
}

function pickName(data) {
  if (typeof data?.agent === "string" && data.agent.trim()) return data.agent.trim()
  const agent = data && typeof data.agent === "object" && data.agent ? data.agent : null
  if (agent && typeof agent.name === "string" && agent.name.trim()) return agent.name.trim()
  if (data?.session && typeof data.session.name === "string" && data.session.name.trim()) {
    return data.session.name.trim()
  }
  return ""
}

function normalizeTurn(turn) {
  if (!turn || typeof turn !== "object") return { running: false }
  const running = turn.running === true
  const phase = running && typeof turn.phase === "string" && typeof TURN_PHASES[turn.phase] === "object" ? turn.phase : ""
  return {
    running,
    ...(typeof turn.startedAt === "string" ? { startedAt: turn.startedAt } : {}),
    ...(phase !== "" ? { phase } : {}),
    ...(phase === "tool" && typeof turn.tool === "string" && turn.tool !== "" ? { tool: turn.tool } : {}),
    ...(running && typeof turn.partial === "string" && turn.partial !== "" ? { partial: turn.partial } : {}),
    ...(running && typeof turn.thinking === "string" && turn.thinking !== "" ? { thinking: turn.thinking } : {}),
    ...(running && isTurnUsage(turn.usage) ? { usage: turn.usage } : {}),
    ...(typeof turn.error === "string" && turn.error ? { error: turn.error } : {}),
    ...(turn.aborted === true ? { aborted: true } : {}),
  }
}

const RESUME_TITLE = {
  dangling_tool_call: "上次有一个工具调用没有结果，已经按失败标记",
  interrupted_turn: "上次的模型调用没有返回，那一轮被中断了",
}

function resumeKind() {
  const kind = state.resumePoint && typeof state.resumePoint.kind === "string" ? state.resumePoint.kind : ""
  if (!kind || kind === "clean" || kind === "empty") return ""
  if (state.eventCount <= 0) return ""
  return kind
}

function applyAgent(data) {
  const name = pickName(data)
  if (name) state.name = name

  const session = data && typeof data.session === "object" && data.session ? data.session : null
  if (session) {
    const count = numberOf(session.eventCount)
    if (count !== null) state.eventCount = Math.max(state.eventCount, count)
    const lastSeq = numberOf(session.lastSeq)
    if (lastSeq !== null) state.since = Math.max(state.since, lastSeq + 1)
    if (typeof session.updatedAt === "string" && session.updatedAt) {
      const incoming = toDate(session.updatedAt)
      const current = toDate(state.lastActivity)
      if (incoming && (!current || incoming.getTime() > current.getTime())) state.lastActivity = session.updatedAt
    }
  }
  if (data && data.resumePoint !== undefined) state.resumePoint = data.resumePoint ?? null
  if (data && data.turn !== undefined) applyTurn(data.turn)
  applyMemoryMeta(data)
  applyQueueMeta(data)
  applySchedulerMeta(data)
  applyContextMeta(data)
}

function applyTurn(turn) {
  const incoming = normalizeTurn(turn)
  const keepOptimistic = !incoming.running && Date.now() < state.optimisticUntil
  if (incoming.running) state.optimisticUntil = 0
  if (!keepOptimistic) state.turn = incoming
}

function applyMemoryMeta(data) {
  const memory = data && typeof data.memory === "object" && data.memory ? data.memory : null
  if (!memory) return
  const count = numberOf(memory.memories)
  if (count !== null) state.memoryCount = Math.max(0, count)
  const open = numberOf(memory.focusOpen)
  if (open !== null) state.focusOpen = Math.max(0, open)
  if (typeof memory.lastDreamAt === "string") state.lastDreamAt = memory.lastDreamAt
  else if (memory.lastDreamAt === null) state.lastDreamAt = ""
}

function applyQueueMeta(data) {
  const selfEdit = data && typeof data.selfEdit === "object" && data.selfEdit ? data.selfEdit : null
  if (selfEdit) state.selfEdit = selfEdit.busy === true ? selfEdit : null
  const queue = data && typeof data.proposals === "object" && data.proposals ? data.proposals : null
  if (queue) {
    const open = numberOf(queue.open)
    if (open !== null) state.proposalOpen = Math.max(0, open)
  }
  const jobs = data && typeof data.jobs === "object" && data.jobs ? data.jobs : null
  if (jobs) {
    const max = numberOf(jobs.max)
    if (max !== null) state.workersMax = Math.max(0, max)
  }
}

function applySchedulerMeta(data) {
  const scheduler = data && typeof data.scheduler === "object" && data.scheduler ? data.scheduler : null
  if (scheduler === null) {
    state.scheduler = null
    return
  }
  state.scheduler = {
    paused: scheduler.paused === true,
    reason: typeof scheduler.reason === "string" && scheduler.reason ? scheduler.reason : null,
    todayTokens: numberOf(scheduler.todayTokens),
    todayBillableTokens: numberOf(scheduler.todayBillableTokens),
    budget: numberOf(scheduler.budget),
  }
}

function applyContextMeta(data) {
  const context = data && typeof data.context === "object" && data.context ? data.context : null
  if (!context) return
  const chars = numberOf(context.chars)
  if (chars !== null) state.windowChars = Math.max(0, chars)
  const windowStart = numberOf(context.windowStart)
  if (windowStart !== null) state.windowStart = windowStart
}

function applyDevMode(data) {
  if (!data || typeof data.devMode !== "boolean") return
  if (!data.devMode && state.proposalDrawerOpen) closeProposalDrawer()
  state.devMode = data.devMode
}

async function refreshDevMode() {
  try {
    applyDevMode(await request(DEV_MODE_API))
  } catch {
  }
}

async function toggleDevMode() {
  const next = !state.devMode
  try {
    applyDevMode(await request(DEV_MODE_API, { method: "POST", body: { devMode: next } }))
  } catch (error) {
    toast(`开发模式没切动：${messageOf(error)}`)
    return
  }
  updateHead()
  toast(
    state.devMode
      ? "开发模式已开：下一轮起装配 self_edit / apply_proposal"
      : "开发模式已关：下一轮起不再装配 self_edit / apply_proposal",
  )
}

const countText = (ready, value) => (ready ? String(value) : "—")

function updateHead() {
  els.name.textContent = state.name || "—"
  document.title = state.name ? `${state.name} · ctrl` : "ctrl"

  els.events.textContent = state.loaded ? String(Math.max(0, state.eventCount)) : "—"

  const workers = Math.max(0, state.workerCount)
  const workersMax = state.workersMax
  els.workers.textContent = countText(state.workersLoaded, workersMax === null ? workers : `${workers}/${workersMax}`)
  const workersTitle =
    workersMax === null
      ? workers
        ? `${workers} 个 pi worker 正在跑`
        : "眼下没有 worker 在跑"
      : `${workers} / ${workersMax} 个 pi worker 在跑`
  els.workers.title = state.workersLoaded ? workersTitle : ""

  const devMode = state.devMode === true
  els.devModeToggle.classList.toggle("is-on", devMode)
  els.devModeToggle.title = devMode
    ? "开发模式：开（self_edit / apply_proposal 已装配，点一下关掉）"
    : "开发模式：关（self_edit / apply_proposal 不装配，点一下打开）"
  els.devModeValue.textContent = devMode ? "开" : "关"
  els.proposalBlock.hidden = !devMode

  const selfEdit = state.selfEdit
  els.selfEditItem.hidden = !devMode || !selfEdit
  if (selfEdit) {
    const branch = typeof selfEdit.branch === "string" ? selfEdit.branch : ""
    const shown = branch === "" ? "self_edit" : branch.length > 20 ? `…${branch.slice(-16)}` : branch
    els.selfEditValue.textContent = `🔒 ${shown}`
    els.selfEditItem.title = `self_edit 正在跑：job ${selfEdit.jobId || "?"}，分支 ${branch || "?"}，提案 ${selfEdit.proposalId || "?"}`
  }

  const proposalOpen = state.proposalOpen
  els.proposalsItem.hidden = !devMode || proposalOpen === null || proposalOpen <= 0
  els.proposalsValue.textContent = proposalOpen === null ? "" : String(proposalOpen)
  els.proposalsItem.title =
    proposalOpen === null ? "待处理提案" : `${proposalOpen} 个提案等着拍板（/api/agent 的 proposals.open）`

  const scheduler = state.scheduler
  const schedulerPaused = scheduler !== null && scheduler.paused === true
  els.schedulerItem.hidden = !schedulerPaused
  if (schedulerPaused) {
    const mega = (value) => `${(Math.max(0, value === null ? 0 : value) / 1_000_000).toFixed(2)}M`
    const billable = numberOf(scheduler.todayBillableTokens)
    const cachedTotal = mega(scheduler.todayTokens)
    const spent = mega(billable === null ? scheduler.todayTokens : billable)
    const limit = mega(scheduler.budget)
    const cachedNote = billable === null || billable === scheduler.todayTokens ? "" : `（含缓存共 ${cachedTotal}）`
    els.schedulerValue.textContent = `自己找活干已暂停：今日预算 ${spent}/${limit}${cachedNote}`
    els.schedulerItem.title = `scheduler 今日花掉 ${spent} billable token（含缓存共 ${cachedTotal}），预算 ${limit}，暂停原因：${scheduler.reason || "daily token budget is spent"}，到自然日切换才恢复（/api/agent 的 scheduler）`
  }

  const when = state.lastActivity
  els.last.textContent = when ? timeAgo(when) : "—"
  els.last.title = when ? absoluteTime(when) : ""

  const kind = resumeKind()
  els.resume.hidden = !kind
  els.resume.title = kind ? RESUME_TITLE[kind] || `从上次中断处恢复（${kind}）` : ""

  const memories = state.memoryCount
  els.memoryItem.hidden = memories === null
  els.memoryValue.textContent = memories === null ? "" : String(memories)
  els.memoryBtnCount.textContent = memories === null || memories === 0 ? "" : String(memories)
  els.memoryBtn.title =
    memories === null ? "看看它记住了什么" : `它记住了 ${memories} 条（点开可以搜 / 删）`

  const chars = state.windowChars
  els.windowItem.hidden = chars === null
  els.windowValue.textContent = chars === null ? "" : String(chars)
  els.windowItem.title =
    chars === null
      ? "本窗口内的字符数"
      : state.windowStart !== null
        ? `这个窗口从 seq ${state.windowStart} 开始，一共 ${chars} 字`
        : `这个窗口里一共 ${chars} 字`
}

function applyAutonomy(data) {
  if (!data || typeof data.paused !== "boolean") return
  state.autonomyPaused = data.paused
  renderAutonomy()
}

function renderAutonomy() {
  if (!els.autonomyToggle) return
  const paused = state.autonomyPaused
  els.autonomyToggle.hidden = paused === null
  if (paused === null) return
  els.autonomyToggle.dataset.paused = paused ? "true" : "false"
  els.autonomyToggle.setAttribute("aria-pressed", paused ? "true" : "false")
  els.autonomyToggle.disabled = state.autonomyBusy === true
  if (els.autonomyLabel) els.autonomyLabel.textContent = paused ? "已冻结" : "冻结自治"
  els.autonomyToggle.title = paused
    ? "自治已冻结：自动派单、自动合入、心跳和 dream 都停了，点一下恢复"
    : "冻结自治：暂停自动派单、自动合入、心跳和 dream"
}

async function refreshAutonomy() {
  try {
    applyAutonomy(await request(AUTONOMY_API))
  } catch {}
}

async function toggleAutonomy() {
  if (state.autonomyPaused === null || state.autonomyBusy) return
  state.autonomyBusy = true
  renderAutonomy()
  try {
    applyAutonomy(await request(AUTONOMY_API, { method: "POST", body: { paused: !state.autonomyPaused } }))
    toast(state.autonomyPaused ? "自治已冻结：自动派单、自动合入、心跳和 dream 都停了" : "自治已恢复")
  } catch (error) {
    toast(`自治开关没切动：${messageOf(error)}`)
  } finally {
    state.autonomyBusy = false
    renderAutonomy()
  }
}

function updateEmpty() {
  const empty = state.loaded && state.eventCount === 0
  els.empty.hidden = !empty
  if (!empty) return
  const name = state.name || "这个 agent"
  els.emptyLine.textContent = `这是 ${name}：一个一直活着的 agent，它自己不动手，活交给 pi worker 去干。`
}

function normalizeJobState(value, code) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  if (raw === "exited" && code !== null && code !== 0) return "failed"
  if (raw === "running" || raw === "exited" || raw === "failed" || raw === "lost") return raw
  return raw || ""
}

function badgeText(jobState, code) {
  if (jobState === "running") return "running"
  if (jobState === "lost") return "lost"
  if (jobState === "exited" || jobState === "failed") {
    return code === null ? jobState : `${jobState} ${code}`
  }
  return jobState || "—"
}

function readJobs(data) {
  const list = data && Array.isArray(data.jobs) ? data.jobs : null
  if (!list) return null
  const jobs = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const id = typeof item.id === "string" ? item.id.trim() : ""
    if (!id) continue
    const startedAt = typeof item.startedAt === "string" ? item.startedAt : ""
    const elapsedMs = numberOf(item.elapsedMs)
    const started = startedAt ? toDate(startedAt) : null
    jobs.push({
      id,
      state: normalizeJobState(item.state, numberOf(item.code)),
      task: typeof item.task === "string" ? item.task : "",
      startedAt,
      elapsedMs,
      elapsedDrift: started && elapsedMs !== null ? Date.now() - started.getTime() - elapsedMs : null,
      code: numberOf(item.code),

      output: typeof item.output === "string" ? item.output : "",
    })
  }
  return jobs
}

function applyJobs(data) {
  const jobs = readJobs(data)
  if (!jobs) return false
  let running = 0
  const alive = []
  for (const job of jobs) {
    if (job.state === "running") {
      running += 1
      alive.push(job)
    }
    const cards = state.jobs.get(job.id)
    if (!cards) continue
    for (const card of cards) applyJobToCard(card, job)
  }
  state.workerCount = running
  state.workersLoaded = true

  renderWorkers(alive)
  updateHead()
  scheduleStickToBottom()
  return true
}

let jobRefreshTimer = 0

async function refreshJobs() {
  window.clearTimeout(jobRefreshTimer)
  jobRefreshTimer = 0
  try {
    return applyJobs(await request(JOBS_API))
  } catch {

    return false
  }
}

function scheduleJobRefresh() {
  if (jobRefreshTimer) return
  jobRefreshTimer = window.setTimeout(() => {
    jobRefreshTimer = 0
    void refreshJobs()
  }, 120)
}

function separator(date, day) {
  const box = el("div", "sep")
  box.dataset.sep = day
  box.appendChild(el("span", "sep-label", dayLabel(date)))
  box.appendChild(el("span", "sep-rule", ""))
  return box
}

const MERMAID_CDN = "/vendor/mermaid/mermaid.esm.min.mjs"
const MERMAID_TIMEOUT_MS = 5000
const MERMAID_CACHE_MAX = 64
const MERMAID_THEME_QUERY = "(prefers-color-scheme: light)"
const MERMAID_SRC = "data-mermaid-src"
const MERMAID_STATE = "data-mermaid-state"
const MERMAID_TIMEOUT_CODE = "mermaid-load-timeout"
const MERMAID_SHAPE_CODE = "mermaid-module-shape"
const MERMAID_PENDING_NOTE = "mermaid 正在加载渲染库，下面先按源码显示"
const MERMAID_UNAVAILABLE_NOTE = "mermaid 渲染库加载失败，下面按源码显示"
const MERMAID_PARTIAL_NOTE = "mermaid 渲染库没有加载完整，下面按源码显示"
const MERMAID_TIMEOUT_NOTE = "mermaid 渲染库加载超时，下面按源码显示"
const MERMAID_INVALID_NOTE = "这张 mermaid 图的语法有问题，下面按源码显示；请检查图本身"
const MERMAID_EMPTY_NOTE = "这张 mermaid 图没有画出内容，下面按源码显示；请检查图本身"

const MERMAID_OFFLINE_CODES = [MERMAID_TIMEOUT_CODE, MERMAID_SHAPE_CODE]

const MERMAID_OFFLINE_SIGNS = [
  "failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "importing a module script failed",
  "dynamically imported module",
  "chunk load error",
  "chunkloaderror",
  "loading chunk",
  "net::err_",
  "err_name_not_resolved",
  "err_internet_disconnected",
  "err_connection_",
  "networkerror",
  "network error",
  "network request failed",
  "failed to fetch",
  "fetch failed",
  "load failed",
  "cors policy",
  "the network connection was lost",
]

const MERMAID_PARTIAL_SIGNS = ["dynamically imported module", "module script failed", "chunk"]

const MERMAID_PARSE_SIGNS = ["parse error on line", "lexical error on line", "no diagram type detected", "unknown diagram", "expecting '"]

let mermaidLoad = null
let mermaidLoadFailed = ""
let mermaidDownload = (url) => import(url)
let mermaidQueue = Promise.resolve()
let mermaidSeq = 0

const mermaidSvg = new Map()
const mermaidBroken = new Map()
const mermaidDrawn = new WeakMap()

const mermaidColorScheme = window.matchMedia?.(MERMAID_THEME_QUERY) ?? null

mermaidColorScheme?.addEventListener("change", () => {
  mermaidRetheme()
})

function mermaidTheme() {
  return window.matchMedia?.(MERMAID_THEME_QUERY)?.matches ? "default" : "dark"
}

function mermaidConfig() {
  return { startOnLoad: false, securityLevel: "strict", theme: mermaidTheme(), fontFamily: "inherit" }
}

function mermaidRemember(cache, key, value) {
  cache.set(key, value)
  while (cache.size > MERMAID_CACHE_MAX) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    cache.delete(oldest.value)
  }
}

function mermaidErrorText(error) {
  if (typeof error === "string") return error.toLowerCase()
  if (!error || typeof error !== "object") return ""
  const parts = []
  for (const key of ["name", "message", "code"]) {
    const value = error[key]
    if (typeof value === "string") parts.push(value)
  }
  const cause = error.cause
  if (cause && typeof cause === "object" && typeof cause.message === "string") parts.push(cause.message)
  return parts.join(" ").toLowerCase()
}

function mermaidErrorCode(error) {
  if (!error || typeof error !== "object") return ""
  const code = error.code
  return typeof code === "string" ? code : ""
}

function classifyMermaidError(error) {
  if (MERMAID_OFFLINE_CODES.includes(mermaidErrorCode(error))) return "unavailable"
  const text = mermaidErrorText(error)
  if (!text) return "invalid"
  for (const sign of MERMAID_PARSE_SIGNS) {
    if (text.includes(sign)) return "invalid"
  }
  for (const sign of MERMAID_OFFLINE_SIGNS) {
    if (text.includes(sign)) return "unavailable"
  }
  return "invalid"
}

function mermaidDeadlineError() {
  const error = new Error(`mermaid library did not arrive within ${MERMAID_TIMEOUT_MS} ms`)
  error.code = MERMAID_TIMEOUT_CODE
  return error
}

function mermaidShapeError() {
  const error = new Error("the mermaid module arrived without a usable render function")
  error.code = MERMAID_SHAPE_CODE
  return error
}

function mermaidOfflineNote(error) {
  if (mermaidErrorCode(error) === MERMAID_TIMEOUT_CODE) return MERMAID_TIMEOUT_NOTE
  const text = mermaidErrorText(error)
  for (const sign of MERMAID_PARTIAL_SIGNS) {
    if (text.includes(sign)) return MERMAID_PARTIAL_NOTE
  }
  return MERMAID_UNAVAILABLE_NOTE
}

function mermaidLibrary() {
  mermaidLoad ??= mermaidImportLibrary()
  return mermaidLoad
}

async function mermaidImportLibrary() {
  let timer = 0
  const deadline = new Promise((_resolve, reject) => {
    timer = window.setTimeout(() => reject(mermaidDeadlineError()), MERMAID_TIMEOUT_MS)
  })
  try {
    const module = await Promise.race([Promise.resolve(mermaidDownload(MERMAID_CDN)), deadline])
    const library = module?.default ?? module
    if (!library || typeof library.render !== "function" || typeof library.initialize !== "function") {
      throw mermaidShapeError()
    }
    library.initialize(mermaidConfig())
    return library
  } catch (error) {
    if (classifyMermaidError(error) === "unavailable") mermaidLoadFailed = mermaidOfflineNote(error)
    throw error
  } finally {
    window.clearTimeout(timer)
  }
}

function mermaidSweep(id) {
  for (const name of [id, `d${id}`, `${id}-error`]) {
    const stray = document.getElementById(name)
    if (stray) stray.remove()
  }
}

function mermaidDraw(library, source) {
  const job = mermaidQueue.then(async () => {
    mermaidSeq += 1
    const id = `mermaid-diagram-${mermaidSeq}`
    try {
      const drawn = await library.render(id, source)
      return String(drawn?.svg ?? "")
    } finally {
      mermaidSweep(id)
    }
  })
  mermaidQueue = job.then(
    () => "",
    () => "",
  )
  return job
}

function mermaidMark(host, state) {
  host.setAttribute(MERMAID_STATE, state)
}

function mermaidNote(host, text) {
  const shown = host.querySelector(".fence-note")
  if (shown) {
    shown.textContent = text
    return
  }
  host.insertBefore(el("p", "fence-note disclosure-label", text), host.firstChild)
}

function mermaidSkeleton(host) {
  host.insertBefore(noteSkeleton(MERMAID_PENDING_NOTE), host.firstChild)
}

function mermaidSettle(host, source, state, note) {
  mermaidRemember(mermaidBroken, source, { state, note })
  mermaidMark(host, state)
  mermaidNote(host, note)
  host.removeAttribute(MERMAID_SRC)
}

function mermaidDiagram(svg) {
  const box = el("div", "mermaid-diagram")
  box.innerHTML = String(svg ?? "")
  return box.firstElementChild ? box : null
}

function mermaidShow(host, source, svg) {
  const box = mermaidDiagram(svg)
  if (!box) {
    mermaidSettle(host, source, "invalid", MERMAID_EMPTY_NOTE)
    return
  }
  host.replaceChildren(box)
  host.removeAttribute(MERMAID_SRC)
  mermaidMark(host, "done")
  mermaidDrawn.set(host, source)
}

async function mermaidRun(host, source) {
  let library = null
  try {
    library = await mermaidLibrary()
  } catch (error) {
    mermaidSettle(host, source, "unavailable", mermaidOfflineNote(error))
    return
  }
  let svg = ""
  try {
    svg = await mermaidDraw(library, source)
  } catch (error) {
    const kind = classifyMermaidError(error)
    mermaidSettle(host, source, kind, kind === "unavailable" ? mermaidOfflineNote(error) : MERMAID_INVALID_NOTE)
    return
  }
  if (!String(svg ?? "").trim()) {
    mermaidSettle(host, source, "invalid", MERMAID_EMPTY_NOTE)
    return
  }
  mermaidRemember(mermaidSvg, source, svg)
  if (host.isConnected) mermaidShow(host, source, svg)
}

function mermaidPaint(host) {
  if (!host.hasAttribute(MERMAID_SRC)) return
  const source = String(host.dataset?.mermaidSrc ?? host.getAttribute(MERMAID_SRC) ?? "")
  if (!source.trim()) {
    host.removeAttribute(MERMAID_SRC)
    return
  }
  const broken = mermaidBroken.get(source)
  if (broken) {
    mermaidSettle(host, source, broken.state, broken.note)
    return
  }
  if (mermaidLoadFailed) {
    mermaidSettle(host, source, "unavailable", mermaidLoadFailed)
    return
  }
  const ready = mermaidSvg.get(source)
  if (ready) {
    mermaidShow(host, source, ready)
    return
  }
  mermaidMark(host, "pending")
  mermaidSkeleton(host)
  void mermaidRun(host, source)
}

function mermaidDrawnHosts() {
  if (typeof document.querySelectorAll !== "function") return []
  const found = []
  for (const host of document.querySelectorAll(`[${MERMAID_STATE}]`)) {
    if (host.getAttribute(MERMAID_STATE) === "done" && mermaidDrawn.has(host)) found.push(host)
  }
  return found
}

async function mermaidRepaint(library, host, source) {
  let svg = ""
  try {
    svg = await mermaidDraw(library, source)
  } catch {
    return
  }
  if (!String(svg ?? "").trim()) return
  mermaidRemember(mermaidSvg, source, svg)
  if (host.isConnected) mermaidShow(host, source, svg)
}

function mermaidRepaintAll(library) {
  library.initialize(mermaidConfig())
  for (const host of mermaidDrawnHosts()) {
    const source = mermaidDrawn.get(host)
    if (typeof source === "string") void mermaidRepaint(library, host, source)
  }
}

function mermaidRetheme() {
  mermaidSvg.clear()
  const loaded = mermaidLoad
  if (!loaded) return
  void loaded.then(mermaidRepaintAll, () => {})
}

function renderProse(container, rawText) {
  const html = renderMarkdown(String(rawText ?? ""))
  if (prosePatch(container, html)) return
  container.innerHTML = renderMarkdown(String(rawText ?? ""))
  proseCache.set(container, proseSplit(html))
  for (const host of container.querySelectorAll("[data-card-src]")) cardPaint(host)
  for (const host of container.querySelectorAll("[data-html-src]")) htmlPaint(host)
  for (const host of container.querySelectorAll("[data-mermaid-src]")) mermaidPaint(host)
}

const PROSE_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

const proseCache = new WeakMap()

function proseSplit(html) {
  const source = String(html ?? "")
  const blocks = []
  let index = 0
  while (index < source.length) {
    const start = index
    if (source[index] !== "<") {
      while (index < source.length && source[index] !== "<") index += 1
      blocks.push(source.slice(start, index))
      continue
    }
    let depth = 0
    while (index < source.length) {
      if (source[index] !== "<") {
        const next = source.indexOf("<", index)
        index = next === -1 ? source.length : next
        continue
      }
      const close = source.indexOf(">", index)
      if (close === -1) {
        index = source.length
        break
      }
      const tag = source.slice(index, close + 1)
      index = close + 1
      if (tag.startsWith("</")) {
        depth = Math.max(0, depth - 1)
      } else if (!tag.startsWith("<!") && !tag.endsWith("/>") && !PROSE_VOID_TAGS.has(proseTagName(tag))) {
        depth += 1
      }
      if (depth === 0) break
    }
    blocks.push(source.slice(start, index))
  }
  return blocks
}

function proseTagName(tag) {
  const name = /^<\s*([A-Za-z][A-Za-z0-9-]*)/.exec(String(tag ?? ""))
  return name ? name[1].toLowerCase() : ""
}

function proseHosts(nodes, attribute) {
  const found = []
  const selector = `[${attribute}]`
  for (const node of nodes) {
    if (typeof node.matches === "function" && node.matches(selector)) found.push(node)
    if (typeof node.querySelectorAll === "function") found.push(...node.querySelectorAll(selector))
  }
  return found
}

function prosePaint(nodes) {
  for (const host of proseHosts(nodes, "data-card-src")) cardPaint(host)
  for (const host of proseHosts(nodes, "data-html-src")) htmlPaint(host)
  for (const host of proseHosts(nodes, "data-mermaid-src")) mermaidPaint(host)
}

function proseArrived(event) {
  const node = event && event.currentTarget
  if (!node) return
  if (event.target && event.target !== node) return
  if (typeof node.removeAttribute === "function") node.removeAttribute("data-fresh")
  if (typeof node.removeEventListener === "function") node.removeEventListener("animationend", proseArrived)
}

function proseArrive(nodes) {
  if (revealReducedMotion()) return
  for (const node of nodes) {
    if (!node || typeof node.setAttribute !== "function") continue
    node.setAttribute("data-fresh", "")
    if (typeof node.addEventListener === "function") node.addEventListener("animationend", proseArrived)
  }
}

function prosePatch(container, html) {
  const cached = proseCache.get(container)
  if (!cached) return false
  const live = container.childNodes
  if (!live || live.length !== cached.length) return false
  const blocks = proseSplit(html)
  let keep = 0
  while (keep < blocks.length && keep < cached.length && cached[keep] === blocks[keep]) keep += 1
  if (keep === cached.length && keep === blocks.length) return true
  const doc = container.ownerDocument
  const holder = doc && typeof doc.createElement === "function" ? doc.createElement("div") : null
  if (!holder) return false
  holder.innerHTML = blocks.slice(keep).join("")
  const fresh = Array.from(holder.childNodes ?? [])
  if (fresh.length !== blocks.length - keep) return false
  const taken = Array.from(live)
  for (let index = taken.length - 1; index >= keep; index -= 1) container.removeChild(taken[index])
  for (const node of fresh) container.appendChild(node)
  proseCache.set(container, blocks)
  proseArrive(fresh.slice(Math.max(cached.length - keep, 0)))
  prosePaint(fresh)
  return true
}

const ARG_PRIORITY = ["cmd", "command", "path", "query", "task", "pattern", "text", "id", "url", "name"]

function rankKey(key) {
  const index = ARG_PRIORITY.indexOf(key)
  return index === -1 ? ARG_PRIORITY.length : index
}

function valueText(value) {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function argsLine(args) {
  if (args === null || args === undefined) return ""
  if (typeof args !== "object") return oneLine(valueText(args)).slice(0, 300)
  const keys = Object.keys(args)
  if (!keys.length) return ""
  const ordered = keys.slice().sort((a, b) => rankKey(a) - rankKey(b) || a.localeCompare(b))
  const parts = []
  for (const key of ordered.slice(0, 5)) {
    parts.push(`${key}: ${oneLine(valueText(args[key])).slice(0, 220)}`)
  }
  if (ordered.length > 5) parts.push(`+${ordered.length - 5}`)
  return parts.join("  ·  ")
}

const ARG_PAIRS = 3

function argPairs(args) {
  if (args === null || args === undefined) return []
  if (typeof args !== "object") return [["", oneLine(valueText(args)).slice(0, 220)]]
  const keys = Object.keys(args)
  const ordered = keys.slice().sort((a, b) => rankKey(a) - rankKey(b) || a.localeCompare(b))
  const pairs = ordered.slice(0, ARG_PAIRS).map((key) => [key, oneLine(valueText(args[key])).slice(0, 220)])
  if (ordered.length > ARG_PAIRS) pairs.push(["", `+${ordered.length - ARG_PAIRS}`])
  return pairs
}

function fillArgs(host, args, line) {
  const pairs = []
  for (const [key, value] of argPairs(args)) {
    const pair = el("span", "tool-arg")
    pair.append(el("span", "tool-arg-key", key), el("span", "tool-arg-val", value))
    pairs.push(pair)
  }
  host.title = line
  host.replaceChildren(...pairs)
}

function createCard(name) {
  const root = el("div", "tool")
  root.dataset.state = "running"

  const head = el("div", "tool-head")
  const nameEl = el("span", "tool-name", String(name || "tool"))
  head.appendChild(nameEl)

  const durEl = el("span", "tool-dur", "")
  const stateEl = el("span", "tool-state", "…")
  head.append(durEl, stateEl)

  const argsEl = el("div", "tool-args")
  argsEl.hidden = true

  const details = document.createElement("details")
  details.className = "tool-out disclosure"
  details.hidden = true
  const summary = document.createElement("summary")
  summary.className = "disclosure-label disclosure-head"
  summary.innerHTML = iconMarkup("chevron-down", "disclosure-mark")
  summary.append("输出")
  const pre = el("pre", "tool-pre disclosure-body disclosure-cap-tool", "")
  details.append(summary, pre)

  root.append(head, argsEl, details)
  return { kind: "tool", root, nameEl, durEl, stateEl, argsEl, details, pre, callTs: null, resultTs: null }
}

const cardOf = new WeakMap()

const JOB_ID_RE = /\b\d{8}T\d{6}Z-[a-z0-9]{4,12}\b/i

function appendTextWithJobLinks(parent, text) {
  const pattern = new RegExp(JOB_ID_RE.source, "gi")
  let last = 0
  let match = pattern.exec(text)
  while (match !== null) {
    if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)))
    const id = match[0]
    const span = el("span", "job-id is-link", id)
    span.dataset.jobId = id
    span.title = "查看这个 job"
    parent.appendChild(span)
    last = match.index + id.length
    match = pattern.exec(text)
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)))
}

function jobIdOf(data) {
  for (const candidate of [data?.id, data?.jobId, data?.job_id, data?.job]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  const text = String((data && data.output) ?? "")
  const hit = JOB_ID_RE.exec(text)
  if (hit) return hit[0]
  const loose = /\bjob[:\s#]+([A-Za-z0-9][A-Za-z0-9._-]{3,})/i.exec(text)
  return loose ? loose[1] : ""
}

function createJobCard(name) {
  const root = el("div", "tool job")
  root.dataset.state = "running"

  const head = el("div", "tool-head job-head")
  const nameEl = el("span", "tool-name", String(name || "delegate"))
  const badge = el("span", "job-badge")
  badge.append(el("span", "job-dot", ""), el("span", "job-badge-text", "running"))
  const badgeState = badge.lastElementChild
  const idEl = el("span", "job-id", "")
  const durEl = el("span", "tool-dur", "")
  head.append(nameEl, badge, idEl, durEl)

  const body = el("div", "job-body")
  const taskEl = el("p", "job-task", "")
  const toggle = el("button", "job-toggle", "展开全文")
  toggle.type = "button"
  toggle.hidden = true
  const metaEl = el("div", "job-meta", "")
  body.append(taskEl, toggle, metaEl)

  const details = document.createElement("details")
  details.className = "tool-out disclosure"
  details.hidden = true
  const summary = document.createElement("summary")
  summary.className = "disclosure-label disclosure-head"
  summary.innerHTML = iconMarkup("chevron-down", "disclosure-mark")
  const truncatedEl = el("span", "job-truncated", "· 已截断")
  truncatedEl.title = "只显示了输出的末尾，完整内容请查看 job 日志"
  truncatedEl.hidden = true
  summary.append("输出", truncatedEl)
  const pre = el("pre", "tool-pre disclosure-body disclosure-cap-tool", "")
  details.append(summary, pre)

  root.append(head, body, details)

  const card = {
    kind: "job",
    root,
    nameEl,
    durEl,
    badgeState,
    idEl,
    taskEl,
    toggle,
    metaEl,
    details,
    truncatedEl,
    pre,
    jobId: "",
    callTs: null,
    resultTs: null,
    taskOverflows: false,
  }
  cardOf.set(root, card)
  state.jobCards.push(card)
  return card
}

function registerJob(card, id) {
  if (!id) return
  card.jobId = id
  card.idEl.textContent = id
  card.idEl.title = id
  card.idEl.dataset.jobId = id
  card.idEl.classList.add("is-link")
  const cards = state.jobs.get(id)
  if (!cards) state.jobs.set(id, [card])
  else if (!cards.includes(card)) cards.push(card)
}

function measureJobTask(card) {
  if (!card.taskEl.isConnected) return
  if (card.root.dataset.open === "true") {
    card.toggle.hidden = !card.taskOverflows
    return
  }
  card.taskOverflows = card.taskEl.scrollHeight > card.taskEl.clientHeight + 1
  card.toggle.hidden = !card.taskOverflows
}

function measureJobTasks() {
  for (const card of state.jobCards) measureJobTask(card)
}

let measureFrame = 0

function scheduleTaskMeasure() {
  if (measureFrame) return
  measureFrame = window.requestAnimationFrame(() => {
    measureFrame = 0
    measureJobTasks()
  })
}

function setJobTask(card, text) {
  card.taskEl.textContent = String(text ?? "")
  measureJobTask(card)
  invalidatePillAnchor()
}

function toggleJobTask(card, force) {
  const open = typeof force === "boolean" ? force : card.root.dataset.open !== "true"
  card.root.dataset.open = open ? "true" : "false"
  card.toggle.textContent = open ? "收起" : "展开全文"
  measureJobTask(card)
  invalidatePillAnchor()
}

function outputIsTruncated(output) {
  return typeof output === "string" && output.trimStart().startsWith("…")
}

function applyJobToCard(card, job) {
  const jobState = job.state || "unknown"
  card.root.dataset.state = jobState
  card.badgeState.textContent = badgeText(jobState, job.code)
  if (job.elapsedMs !== null) card.durEl.textContent = formatDuration(job.elapsedMs)
  if (job.task && !card.taskEl.textContent) setJobTask(card, job.task)
  if (card.truncatedEl) card.truncatedEl.hidden = !outputIsTruncated(job.output)
  if (typeof job.output === "string" && job.output.trim()) {
    card.pre.textContent = job.output.trim()
    card.pre.classList.remove("is-empty")
  }
  invalidatePillAnchor()
}

function fillJobCall(card, data, ts) {
  const args = data && data.args && typeof data.args === "object" ? data.args : null
  if (args && typeof args.task === "string" && args.task.trim()) setJobTask(card, args.task)
  const meta = []
  for (const key of ["cwd", "model", "thinking"]) {
    const value = args ? args[key] : null
    if (value === null || value === undefined || value === "") continue
    meta.push(`${key}: ${oneLine(valueText(value)).slice(0, 160)}`)
  }
  if (meta.length) card.metaEl.textContent = meta.join("  ·  ")
  registerJob(card, jobIdOf(data))
  const callDate = toDate(ts)
  if (callDate) card.callTs = callDate.getTime()
}

function finishJobCall(card, data, ts) {
  registerJob(card, jobIdOf(data))

  const end = toDate(ts)
  if (end) card.resultTs = end.getTime()
  if (card.callTs !== null && card.resultTs !== null) {
    card.durEl.textContent = formatDuration(card.resultTs - card.callTs)
  }

  const output = String((data && data.output) ?? "").replace(/\s+$/, "")
  card.pre.textContent = output.trim() ? output : "（无输出）"
  card.pre.classList.toggle("is-empty", !output.trim())
  card.details.hidden = false

  if (!card.jobId) {
    const ok = !data || data.ok !== false
    if (!ok) {
      card.root.dataset.state = "failed"
      card.badgeState.textContent = "failed"
    }
  }
  scheduleJobRefresh()
}

function createCardFor(name) {
  return String(name || "") === "delegate" ? createJobCard(name) : createCard(name)
}

function callInto(card, data, ts) {
  if (card.kind === "job") fillJobCall(card, data, ts)
  else fillCall(card, data, ts)
}

function resultInto(card, data, ts) {
  if (card.kind === "job") finishJobCall(card, data, ts)
  else finishCard(card, data, ts)
}

function updateDuration(card) {
  if (card.callTs === null || card.resultTs === null) return
  card.durEl.textContent = formatDuration(card.resultTs - card.callTs)
}

function fillCall(card, data, ts) {
  if (data && typeof data.name === "string" && data.name) card.nameEl.textContent = data.name
  const args = data ? data.args : null
  const line = argsLine(args)
  if (line) {
    fillArgs(card.argsEl, args, line)
    card.argsEl.hidden = false
  }
  const callDate = toDate(ts)
  if (callDate) card.callTs = callDate.getTime()
  updateDuration(card)
}

function finishCard(card, data, ts) {
  const ok = !data || data.ok !== false
  card.root.dataset.state = ok ? "ok" : "fail"
  card.stateEl.textContent = ok ? "ok" : "fail"

  const end = toDate(ts)
  if (end) {
    card.resultTs = end.getTime()
    updateDuration(card)
  }

  const output = String((data && data.output) ?? "").replace(/\s+$/, "")
  card.pre.textContent = output.trim() ? output : "（无输出）"
  card.pre.classList.toggle("is-empty", !output.trim())
  card.details.hidden = false
}

function imageThumb(file) {
  const name = mediaName(file)
  const link = el("a", "user-image")
  if (!name) {
    const chip = el("span", "user-file", String(file).split("/").pop() || String(file))
    chip.title = String(file)
    return chip
  }
  link.href = mediaUrl(file)
  link.target = "_blank"
  link.rel = "noopener"
  link.title = String(file)
  const img = document.createElement("img")
  img.src = link.href
  img.alt = "图片"
  img.loading = "lazy"
  img.decoding = "async"
  link.appendChild(img)
  return link
}

function buildRow(event) {
  const callIds = []
  const date = toDate(event.ts) || new Date()
  const type = String(event.type || "")
  const data = event.data && typeof event.data === "object" ? event.data : {}

  const row = el("div", "row")
  row.dataset.type = type
  const time = document.createElement("time")
  time.className = "row-time"
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  const body = el("div", "row-body")
  row.append(body, time)

  switch (type) {
    case "user_message": {
      if (data.kind === "job") return null
      const text = String(data.text ?? "")
      if (!text.trim()) return null
      if (text.startsWith("[ctrl]")) {
        row.classList.add("row-system")
        const line = el("p", "system-text")
        line.appendChild(el("span", "system-mark"))
        appendTextWithJobLinks(line, text.slice(6).trim())
        body.appendChild(line)
        break
      }
      row.classList.add("row-user")
      const parsed = splitImageMarkers(text)
      if (!parsed.text && parsed.images.length === 0) return null
      if (parsed.text) {
        const line = el("p", "user-text")
        line.appendChild(el("span", "user-mark", "›"))
        appendTextWithJobLinks(line, parsed.text)
        body.appendChild(line)
      }
      if (parsed.images.length > 0) {
        const strip = el("div", "user-images")
        for (const file of parsed.images) strip.appendChild(imageThumb(file))
        body.appendChild(strip)
      }
      break
    }
    case "assistant_message": {
      const text = String(data.text ?? "")
      const raw = typeof data.thinking === "string" ? data.thinking : ""
      const thinking = raw.trim() === "" ? "" : raw
      if (!text.trim() && thinking === "") return null
      row.classList.add("row-agent")
      renderProse(body, text)
      const live = state.thinkingEl
      const liveAt = live && typeof live.turnKey === "string" ? Date.parse(live.turnKey) : Number.NaN
      const at = toDate(event.ts)
      const liveOwns = live !== null && (!Number.isFinite(liveAt) || (at !== null && at.getTime() >= liveAt))
      if (thinking !== "" && !liveOwns) {
        body.insertBefore(thinkingBlock(thinking, THINKING_LABEL_SETTLED).block, body.firstElementChild ?? null)
      }
      break
    }
    case "tool_call": {
      const callId = String(data.callId ?? "")
      const existing = callId ? state.tools.get(callId) : null
      if (existing) {
        callInto(existing, data, event.ts)
        return null
      }
      const card = createCardFor(data.name)
      callInto(card, data, event.ts)
      if (callId) {
        state.tools.set(callId, card)
        callIds.push(callId)
      }
      row.classList.add("row-tool")
      body.appendChild(card.root)
      break
    }
    case "tool_result": {
      const callId = String(data.callId ?? "")
      const existing = callId ? state.tools.get(callId) : null
      if (existing) {
        resultInto(existing, data, event.ts)
        return null
      }
      const card = createCardFor(data.name)
      if (callId) {
        state.tools.set(callId, card)
        callIds.push(callId)
      }
      resultInto(card, data, event.ts)
      row.classList.add("row-tool")
      body.appendChild(card.root)
      break
    }
    case "error": {
      row.classList.add("row-error")
      if (data.fatal === true) row.classList.add("is-fatal")
      const line = el("div", "err-line")
      line.appendChild(el("span", "err-mark", data.fatal === true ? "!" : "⚠"))
      line.appendChild(el("span", "err-text", String(data.message ?? "")))
      body.appendChild(line)
      break
    }
    case "compaction": {
      row.classList.add("row-note")
      const kept = numberOf(data.firstKeptSeq)
      const line = el("div", "note-line", kept === null ? "上下文已压缩" : `上下文已压缩 · 保留自 seq ${kept}`)
      if (typeof data.summary === "string" && data.summary) line.title = data.summary
      body.appendChild(line)
      break
    }
    default:
      return null
  }

  return { seq: event.seq, date, day: dayKey(date), el: row, callIds }
}

function recordOf(event) {
  if (!event || typeof event !== "object") return null
  const seq = numberOf(event.seq)
  if (seq === null || state.seen.has(seq)) return null
  state.seen.add(seq)
  try {
    return buildRow(event)
  } catch {
    return null
  }
}

function noteCursors(events) {
  for (const event of events) {
    if (!event || typeof event !== "object") continue
    const seq = numberOf(event.seq)
    if (seq !== null) {
      state.since = Math.max(state.since, seq + 1)
      if (state.oldest === null || seq < state.oldest) state.oldest = seq
    }
    if (typeof event.ts === "string" && event.ts) {
      const incoming = toDate(event.ts)
      const current = toDate(state.lastActivity)
      if (incoming && (!current || incoming.getTime() > current.getTime())) state.lastActivity = event.ts
    }
  }
  if (state.oldest !== null) state.eventCount = Math.max(state.eventCount, state.since)
}

function appendEvents(events) {
  const records = []
  for (const event of events) {
    const record = recordOf(event)
    if (!record) continue
    if (claimOptimisticUser(event, record)) continue
    records.push(record)
  }
  noteCursors(events)
  if (!records.length) return
  if (records.some((record) => record.el && record.el.dataset && record.el.dataset.type === "assistant_message")) {
    clearPartial()
  }
  const fragment = document.createDocumentFragment()
  let prevDay = state.rows.length ? state.rows[state.rows.length - 1].day : null
  for (const record of records) {
    if (record.day !== prevDay) fragment.appendChild(separator(record.date, record.day))
    fragment.appendChild(record.el)
    prevDay = record.day
  }
  els.rows.appendChild(fragment)
  for (const record of records) state.rows.push(record)
  invalidatePillAnchor()
  if (!state.stickToBottom) {
    state.pendingNewCount += records.length
    updateJumpPill()
  }
  scheduleTaskMeasure()
  scheduleStickToBottom()
}

function claimOptimisticUser(event, record) {
  const queue = Array.isArray(state.optimisticRows) ? state.optimisticRows : []
  if (!queue.length) return false
  const node = record && record.el
  if (!node || !node.classList || !node.classList.contains("row-user")) return false
  const data = event.data && typeof event.data === "object" ? event.data : {}
  const entry = queue[0]
  if (!entry || entry.text !== String(data.text ?? "")) return false
  queue.shift()
  if (entry.timer) window.clearTimeout(entry.timer)
  const at = state.rows.indexOf(entry.record)
  if (at >= 0) state.rows.splice(at, 1)
  if (entry.record.el.parentNode !== els.rows) {
    const sep = entry.sep
    if (sep && sep.parentNode === els.rows && !sep.nextElementSibling) sep.remove()
    return false
  }
  if (at >= 0) state.rows.splice(at, 0, record)
  else state.rows.push(record)
  els.rows.insertBefore(node, entry.record.el)
  entry.record.el.remove()
  invalidatePillAnchor()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  return true
}

function prependEvents(events) {
  const records = []
  for (const event of events) {
    const record = recordOf(event)
    if (record) records.push(record)
  }
  noteCursors(events)
  if (!records.length) return

  const fragment = document.createDocumentFragment()
  let prevDay = null
  for (const record of records) {
    if (record.day !== prevDay) fragment.appendChild(separator(record.date, record.day))
    fragment.appendChild(record.el)
    prevDay = record.day
  }
  const first = state.rows.length ? state.rows[0] : null
  if (first && prevDay !== first.day) fragment.appendChild(separator(first.date, first.day))
  while (els.rows.firstElementChild && els.rows.firstElementChild.classList.contains("sep")) {
    els.rows.firstElementChild.remove()
  }
  els.rows.insertBefore(fragment, els.rows.firstElementChild)
  state.rows = records.concat(state.rows)
  invalidatePillAnchor()
  scheduleTaskMeasure()
  scheduleStickToBottom()
}

let stickObserver = null
let stickPoll = 0
let stickFrame = 0
let booting = true

function timelineGap() {
  return els.timeline.scrollHeight - els.timeline.clientHeight - els.timeline.scrollTop
}

function pillRowCount() {
  let count = 0
  for (const record of state.rows) {
    const node = record && record.el
    if (!node || node.parentNode !== els.rows) continue
    if (node.classList && node.classList.contains("row-pending")) continue
    if (node.classList && node.classList.contains("row-optimistic")) continue
    count += 1
  }
  if (state.partialEl && state.partialEl.row.parentNode === els.rows) count += 1
  return count
}

function pillAnchorRow() {
  if (pillRowCount() < JUMP_PILL_MIN_ROWS) return null
  if (state.partialEl && state.partialEl.row.parentNode === els.rows) return state.partialEl.row
  if (state.thinkingEl && state.thinkingEl.row.parentNode === els.rows) return state.thinkingEl.row
  for (let index = state.rows.length - 1; index >= 0; index -= 1) {
    const record = state.rows[index]
    const node = record && record.el
    if (!node || node.parentNode !== els.rows) continue
    if (node.classList && !node.classList.contains("row")) continue
    if (node.classList && node.classList.contains("row-pending")) continue
    return node
  }
  return null
}

function measurePillAnchorTop(scrollTop) {
  const box = els.timeline
  if (!box || typeof box.getBoundingClientRect !== "function") return null
  const row = pillAnchorRow()
  if (!row || typeof row.getBoundingClientRect !== "function") return null
  const rowRect = row.getBoundingClientRect()
  const boxRect = box.getBoundingClientRect()
  return rowRect.top - boxRect.top + scrollTop
}

function pillAnchorTop(scrollTop) {
  if (typeof state.pillAnchorTop !== "number") state.pillAnchorTop = measurePillAnchorTop(scrollTop)
  return state.pillAnchorTop
}

function invalidatePillAnchor() {
  state.pillAnchorTop = null
}

function onRowToggle() {
  invalidatePillAnchor()
  scheduleJumpPill()
}

function jumpPillWanted() {
  const box = els.timeline
  if (!box) return false
  const scrollTop = box.scrollTop
  const clientHeight = box.clientHeight
  if (!clientHeight) return false
  if (box.scrollHeight - clientHeight - scrollTop <= RESTICK_GAP_PX) return false
  const anchorTop = pillAnchorTop(scrollTop)
  if (typeof anchorTop !== "number") return false
  return scrollTop + clientHeight <= anchorTop
}

function updateJumpPill() {
  if (!els.jumpPill) return
  const pending = state.pendingNewCount > 0 ? state.pendingNewCount : 0
  const hidden = state.stickToBottom || !jumpPillWanted()
  const label = pending > 0 ? `${pending} 条新消息 · ` : ""
  if (els.jumpPill.hidden !== hidden) els.jumpPill.hidden = hidden
  if (els.jumpPillCount.textContent !== label) els.jumpPillCount.textContent = label
}

function scheduleJumpPill() {
  if (state.jumpPillFrame) return
  state.jumpPillFrame = window.requestAnimationFrame(() => {
    state.jumpPillFrame = 0
    updateJumpPill()
  })
}

function onViewportResize() {
  if (state.jobCards.length) scheduleTaskMeasure()
  invalidatePillAnchor()
  scheduleJumpPill()
  if (typeof settingsNotesFit === "function") settingsNotesFit()
}

function watchViewportSize() {
  window.addEventListener("orientationchange", onViewportResize, { passive: true })
  if (!window.visualViewport) return
  window.visualViewport.addEventListener("resize", onViewportResize, { passive: true })
}

function scrollToBottom() {
  if (stickFrame) {
    window.cancelAnimationFrame(stickFrame)
    stickFrame = 0
  }
  els.timeline.scrollTop = els.timeline.scrollHeight
  state.lastTimelineScrollTop = els.timeline.scrollTop
}

function stopStickToBottom() {
  state.stickToBottom = false
  if (stickPoll) {
    window.clearInterval(stickPoll)
    stickPoll = 0
  }
  if (stickFrame) {
    window.cancelAnimationFrame(stickFrame)
    stickFrame = 0
  }
  updateJumpPill()
}

function jumpToLatest() {
  state.pendingNewCount = 0
  state.stickToBottom = true
  scrollToBottom()
  watchTimelineGrowth()
  updateJumpPill()
}

function stickOnce() {
  if (!state.stickToBottom) return
  scrollToBottom()
}

function scheduleStickToBottom() {
  if (booting || !state.stickToBottom || stickFrame) return
  stickFrame = window.requestAnimationFrame(() => {
    stickFrame = 0
    stickOnce()
  })
}

function noteTimelineScroll() {
  const top = els.timeline.scrollTop
  const delta = top - state.lastTimelineScrollTop
  const gap = timelineGap()
  if (delta < 0 && gap > STICK_SLACK_PX) {
    stopStickToBottom()
  } else if (!state.stickToBottom && delta > 0 && gap <= RESTICK_GAP_PX) {
    state.stickToBottom = true
    state.pendingNewCount = 0
    watchTimelineGrowth()
  }
  state.lastTimelineScrollTop = top
  updateJumpPill()
}

function watchTimelineGrowth() {
  if (typeof ResizeObserver === "function") {
    if (!stickObserver) {
      stickObserver = new ResizeObserver(() => scheduleStickToBottom())
      stickObserver.observe(els.rows)
    }
    return
  }
  if (!stickPoll && state.stickToBottom) {
    stickPoll = window.setInterval(scheduleStickToBottom, STICK_POLL_MS)
  }
}

function updateLoadEarlier() {
  const more = state.loaded && state.oldest !== null && state.oldest > 0 && !state.exhausted
  els.loadWrap.hidden = !more
  els.loadBtn.disabled = state.loadingEarlier
  els.loadBtn.textContent = state.loadingEarlier ? "加载中…" : "加载更早"
}

const TURN_PHASES = {
  waiting: { label: "等模型返回" },
  thinking: { label: "正在思考" },
  writing: { label: "正在写正文" },
  tool: { label: "正在调用工具" },
  compacting: { label: "正在压缩上下文" },
  retrying: { label: "正在重试模型" },
  done: { label: "这一轮已经跑完" },
}

const PENDING_TICK_MS = 1000

const PENDING_RATE_UNIT = "tok/s"

const PENDING_RATE_PHASES = ["thinking", "writing"]

let pendingTicker = 0

function turnPhaseOf(turn) {
  const phase = turn && typeof turn.phase === "string" ? turn.phase : ""
  return typeof TURN_PHASES[phase] === "object" ? phase : "waiting"
}

function pendingLabelOf(phase, tool) {
  const entry = TURN_PHASES[phase]
  const name = typeof tool === "string" ? tool.trim() : ""
  if (phase !== "tool" || name === "") return entry.label
  return `正在调用 ${name}`
}

function pendingElapsedOf(turn, now) {
  const stamp = turn && typeof turn.startedAt === "string" ? turn.startedAt : ""
  const started = stamp === "" ? Number.NaN : Date.parse(stamp)
  if (!Number.isFinite(started)) return ""
  const seconds = Math.max(0, Math.floor((now - started) / 1000))
  const minutes = Math.floor(seconds / 60)
  if (minutes < 1) return `${seconds}s`
  const rest = String(seconds % 60).padStart(2, "0")
  const hours = Math.floor(minutes / 60)
  if (hours < 1) return `${minutes}:${rest}`
  return `${hours}:${String(minutes % 60).padStart(2, "0")}:${rest}`
}

function pendingRateOf(turn) {
  if (!PENDING_RATE_PHASES.includes(turnPhaseOf(turn))) return ""
  const usage = turn && typeof turn.usage === "object" ? turn.usage : null
  if (!usage || !isTurnUsage(usage)) return ""
  const rate = `${Math.round(usage.outputTokens / (usage.generatingMs / 1000))} ${PENDING_RATE_UNIT}`
  return usage.live === true ? `≈ ${rate}` : rate
}

function isTurnUsage(usage) {
  if (!usage || typeof usage !== "object") return false
  const tokens = usage.outputTokens
  const generatingMs = usage.generatingMs
  const steps = usage.steps
  const live = usage.live === true
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return false
  if (typeof generatingMs !== "number" || !Number.isFinite(generatingMs) || generatingMs <= 0) return false
  if (typeof steps !== "number" || !Number.isFinite(steps) || steps < (live ? 0 : 1)) return false
  return true
}

function stopPendingTicker() {
  if (!pendingTicker) return
  window.clearInterval(pendingTicker)
  pendingTicker = 0
}

function tickPendingElapsed() {
  if (!(state.turn && state.turn.running)) {
    stopPendingTicker()
    return
  }
  const elapsed = pendingElapsedOf(state.turn, Date.now())
  els.statusClock.hidden = elapsed === ""
  if (els.timer.textContent !== elapsed) els.timer.textContent = elapsed
}

function syncPendingTicker(running) {
  if (!running) {
    stopPendingTicker()
    return
  }
  if (pendingTicker) return
  if (typeof window.setInterval !== "function") return
  pendingTicker = window.setInterval(tickPendingElapsed, PENDING_TICK_MS)
}

function syncRunPanel() {
  const running = Boolean(state.turn && state.turn.running)
  if (!running) {
    stopPendingTicker()
    els.runPanel.hidden = true
    delete els.runPanel.dataset.phase
    delete els.runPanel.dataset.tool
    els.statusClock.hidden = true
    if (els.statusTitle.textContent !== "") els.statusTitle.textContent = ""
    if (els.timer.textContent !== "") els.timer.textContent = ""
    if (els.statusRate.textContent !== "") els.statusRate.textContent = ""
    els.statusRate.hidden = true
    syncPartial()
    syncThinking()
    return
  }
  const turn = state.turn
  const phase = turnPhaseOf(turn)
  const tool = typeof turn.tool === "string" ? turn.tool.trim() : ""
  els.runPanel.hidden = false
  if (els.runPanel.dataset.phase !== phase) els.runPanel.dataset.phase = phase
  if (tool === "") delete els.runPanel.dataset.tool
  else if (els.runPanel.dataset.tool !== tool) els.runPanel.dataset.tool = tool
  const label = pendingLabelOf(phase, tool)
  if (els.statusTitle.textContent !== label) els.statusTitle.textContent = label
  const elapsed = pendingElapsedOf(turn, Date.now())
  els.statusClock.hidden = elapsed === ""
  if (els.timer.textContent !== elapsed) els.timer.textContent = elapsed
  const reading = pendingRateOf(turn)
  const rate = reading === "" ? "" : `· ${reading}`
  if (els.statusRate.textContent !== rate) els.statusRate.textContent = rate
  els.statusRate.hidden = rate === ""
  syncPendingTicker(true)
  syncPartial()
  syncThinking()
}

function renderQueue() {
  const text = typeof state.queued === "string" ? state.queued : ""
  els.queueBar.hidden = text === ""
  if (els.queueText.textContent !== text) els.queueText.textContent = text
}

function enqueueMessage(text) {
  if (!text) return
  state.queued = text
  renderQueue()
  updateComposer()
}

function restoreQueued() {
  const text = typeof state.queued === "string" ? state.queued : ""
  if (text === "") return false
  state.queued = null
  renderQueue()
  const draft = els.input.value
  els.input.value = draft === "" ? text : `${draft}\n${text}`
  autosize()
  els.input.focus()
  updateComposer()
  return true
}

function flushQueue() {
  const text = typeof state.queued === "string" ? state.queued : ""
  if (text === "") return false
  if (state.turn && state.turn.running) return false
  if (state.sending) return false
  state.queued = null
  renderQueue()
  void sendMessage(text)
  return true
}

function stopFromComposer() {
  restoreQueued()
  void stopWork()
}

function optimisticUserRows() {
  if (!Array.isArray(state.optimisticRows)) state.optimisticRows = []
  return state.optimisticRows
}

function insertOptimisticUser(text) {
  if (!text || text.startsWith("[ctrl]")) return null
  const record = buildRow({ type: "user_message", data: { text }, ts: new Date().toISOString() })
  if (!record || !record.el) return null
  record.el.classList.add("row-optimistic")
  const prev = state.rows.length ? state.rows[state.rows.length - 1] : null
  const sep = prev && prev.day === record.day ? null : separator(record.date, record.day)
  if (sep) els.rows.appendChild(sep)
  els.rows.appendChild(record.el)
  state.rows.push(record)
  const entry = { text, record, sep, timer: 0 }
  optimisticUserRows().push(entry)
  entry.timer = window.setTimeout(() => dropOptimisticUser(entry), OPTIMISTIC_USER_TTL_MS)
  invalidatePillAnchor()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  return entry
}

function dropOptimisticUser(entry) {
  if (!entry) return false
  const queue = optimisticUserRows()
  const at = queue.indexOf(entry)
  if (at < 0) return false
  queue.splice(at, 1)
  if (entry.timer) window.clearTimeout(entry.timer)
  const rowAt = state.rows.indexOf(entry.record)
  if (rowAt >= 0) state.rows.splice(rowAt, 1)
  if (entry.record.el.parentNode === els.rows) entry.record.el.remove()
  const sep = entry.sep
  if (sep && sep.parentNode === els.rows && !sep.nextElementSibling) sep.remove()
  invalidatePillAnchor()
  updateJumpPill()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  return true
}

const THINKING_LABEL_LIVE = "正在思考"
const THINKING_LABEL_SETTLED = "思考"
const THINKING_FOLD_MS = 1000

function thinkingBlock(text, label) {
  const block = el("div", "thinking disclosure")
  const toggle = el("button", "thinking-title disclosure-head")
  toggle.type = "button"
  toggle.setAttribute("aria-expanded", "false")
  toggle.innerHTML = iconMarkup("chevron-down", "thinking-mark")
  const name = el("span", "thinking-label", label)
  toggle.appendChild(name)
  const content = el("div", "disclosure-track")
  const clip = el("div", "disclosure-clip")
  const body = el("p", "thinking-text disclosure-body")
  body.textContent = text
  clip.appendChild(body)
  content.appendChild(clip)
  block.append(toggle, content)
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true"
    toggle.setAttribute("aria-expanded", open ? "true" : "false")
    block.setAttribute("data-disclosure-open", open ? "true" : "false")
    if (open) {
      block.setAttribute("data-reader-open", "true")
      block.setAttribute("data-disclosure-uncapped", "true")
    } else {
      block.removeAttribute("data-reader-open")
      block.removeAttribute("data-disclosure-uncapped")
    }
  })
  return { block, toggle, label: name, content, text: body }
}

function buildThinking() {
  const row = el("div", "row row-agent row-thinking")
  const time = document.createElement("time")
  time.className = "row-time"
  time.textContent = timeLabel(new Date())
  const body = el("div", "row-body")
  const parts = thinkingBlock("", THINKING_LABEL_LIVE)
  body.appendChild(parts.block)
  row.append(body, time)
  const node = {
    row,
    block: parts.block,
    toggle: parts.toggle,
    label: parts.label,
    content: parts.content,
    text: parts.text,
    manual: false,
    live: true,
    timer: 0,
    turnKey: "",
  }
  node.toggle.addEventListener("click", () => {
    node.manual = true
    stopThinkingFold(node)
  })
  return node
}

function setThinkingOpen(node, open) {
  node.toggle.setAttribute("aria-expanded", open ? "true" : "false")
  node.block.setAttribute("data-disclosure-open", open ? "true" : "false")
}

function thinkingOpen(node) {
  return node.toggle.getAttribute("aria-expanded") === "true"
}

function stopThinkingFold(node) {
  if (!node.timer) return
  window.clearTimeout(node.timer)
  node.timer = 0
}

function rowFollows(row, other) {
  let cursor = row.previousElementSibling
  while (cursor) {
    if (cursor === other) return true
    cursor = cursor.previousElementSibling
  }
  return false
}

function growThinking(node) {
  window.requestAnimationFrame(() => {
    if (node.manual) return
    node.content.getBoundingClientRect()
    setThinkingOpen(node, true)
  })
}

function foldThinkingSoon(node) {
  if (node.manual || node.timer || !thinkingOpen(node)) return
  node.timer = window.setTimeout(() => {
    node.timer = 0
    if (node.manual) return
    setThinkingOpen(node, false)
  }, THINKING_FOLD_MS)
}

function settleThinking() {
  const node = state.thinkingEl
  if (!node) return
  state.thinkingEl = null
  node.live = false
  node.label.textContent = THINKING_LABEL_SETTLED
  if (!node.manual) foldThinkingSoon(node)
}

function thinkingText() {
  const turn = state.turn
  if (!turn || typeof turn.thinking !== "string") return ""
  return turn.thinking
}

function syncThinking() {
  const text = thinkingText()
  const turn = state.turn
  const running = Boolean(turn && turn.running === true)
  const key = running && typeof turn.startedAt === "string" ? turn.startedAt : ""
  if (state.thinkingEl && (state.thinkingEl.turnKey !== key || (text === "" && !running))) settleThinking()
  if (text === "") return
  let fresh = false
  if (!state.thinkingEl) {
    state.thinkingEl = buildThinking()
    state.thinkingEl.turnKey = key
    invalidatePillAnchor()
    fresh = true
  }
  const node = state.thinkingEl
  if (node.text.textContent !== text) node.text.textContent = text
  const answering = partialText() !== ""
  if (answering === node.live) {
    node.live = !answering
    node.label.textContent = answering ? THINKING_LABEL_SETTLED : THINKING_LABEL_LIVE
  }
  if (answering) foldThinkingSoon(node)
  else stopThinkingFold(node)
  const anchor = state.partialEl && state.partialEl.row.parentNode === els.rows ? state.partialEl.row : null
  const placed = node.row.parentNode === els.rows
  if (anchor !== null) {
    if (!placed || (node.row.nextElementSibling !== anchor && rowFollows(node.row, anchor))) {
      els.rows.insertBefore(node.row, anchor)
    }
  } else if (!placed || node.row.nextElementSibling === null) {
    els.rows.appendChild(node.row)
  }
  if (fresh) growThinking(node)
  scheduleStickToBottom()
}

function buildPartial() {
  const row = el("div", "row row-agent row-partial")
  const body = el("div", "row-body")
  row.appendChild(body)
  return { row, body }
}

function clearPartial() {
  revealReset()
  if (!state.partialEl) return
  state.partialEl.row.remove()
  state.partialEl = null
  invalidatePillAnchor()
}

function partialText() {
  const turn = state.turn
  if (!turn || turn.running !== true || typeof turn.partial !== "string") return ""
  return turn.partial
}

function syncPartial() {
  const text = partialText()
  if (!text) {
    clearPartial()
    return
  }
  if (!state.partialEl) {
    state.partialEl = buildPartial()
    invalidatePillAnchor()
  }
  if (els.rows.lastElementChild !== state.partialEl.row) els.rows.appendChild(state.partialEl.row)
  revealPush(text)
  scheduleStickToBottom()
}

const REVEAL_RATE_WINDOW_MS = 700
const REVEAL_RATE_ALPHA = 0.3
const REVEAL_MIN_RATE = 8
const REVEAL_MAX_DT_MS = 100
const REVEAL_FLUSH_MS = 150
const REVEAL_FLUSH_DRAIN_MS = 75
const REVEAL_FRAME_MS = 1000 / 60

let revealText = ""
let revealShown = 0
let revealDrawn = -1
let revealPainted = ""
let revealVisibleMax = 0
let revealRaf = 0
let revealRow = null
let revealCarry = 0
let revealRateEma = Number.NaN
let revealArrivals = []
let revealFlushLeft = 0
let revealLastStamp = Number.NaN
let revealBootOpen = true

function revealSealBoot() {
  revealBootOpen = false
}

function revealReducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  return Boolean(query && query.matches === true)
}

function revealVisible() {
  if (typeof document === "undefined") return false
  const visibility = document.visibilityState
  return visibility === undefined || visibility === "visible"
}

function safeRevealPrefix(text, shown) {
  const source = typeof text === "string" ? text : String(text ?? "")
  const wanted = Number(shown)
  let end = Number.isFinite(wanted) ? Math.min(Math.max(Math.trunc(wanted), 0), source.length) : 0
  if (end > 0 && end < source.length) {
    const unit = source.charCodeAt(end - 1)
    if (unit >= 0xd800 && unit <= 0xdbff) end -= 1
  }
  return source.slice(0, end)
}

function revealPrefix() {
  if (revealShown >= revealText.length) return revealText
  return safeRevealPrefix(revealText, revealShown)
}

function revealPaint() {
  const node = state.partialEl
  if (!node) return
  const at = Math.min(Math.floor(revealShown), revealText.length)
  const source = revealPrefix()
  if (source.length < revealVisibleMax) {
    console.warn(
      `partial reveal went backwards: ${source.length} characters after ${revealVisibleMax}`,
    )
  }
  if (source.length > revealVisibleMax) revealVisibleMax = source.length
  if (at === revealDrawn && source === revealPainted) return
  revealDrawn = at
  revealPainted = source
  renderProse(node.body, source)
}

function revealStop() {
  if (!revealRaf) return
  window.cancelAnimationFrame(revealRaf)
  revealRaf = 0
}

function revealSchedule() {
  revealStop()
  revealRaf = window.requestAnimationFrame(revealFrame)
}

function revealReset() {
  revealStop()
  revealText = ""
  revealShown = 0
  revealDrawn = -1
  revealPainted = ""
  revealVisibleMax = 0
  revealRow = null
  revealCarry = 0
  revealRateEma = Number.NaN
  revealArrivals = []
  revealFlushLeft = 0
  revealLastStamp = Number.NaN
}

function revealShowAll() {
  revealStop()
  revealCarry = 0
  revealFlushLeft = 0
  if (!revealText) return
  revealShown = revealText.length
  revealPaint()
}

function revealWindowRate(arrivals, at, chars) {
  if (Number.isFinite(chars) && chars > 0) arrivals.push({ at, chars })
  while (arrivals.length > 0 && at - arrivals[0].at >= REVEAL_RATE_WINDOW_MS) arrivals.shift()
  let total = 0
  for (const entry of arrivals) total += entry.chars
  return total / (REVEAL_RATE_WINDOW_MS / 1000)
}

function revealBlendRate(previous, instant) {
  if (!Number.isFinite(previous)) return instant
  return previous + REVEAL_RATE_ALPHA * (instant - previous)
}

function revealRate(queue) {
  const drain = Math.max(0, queue) / (REVEAL_RATE_WINDOW_MS / 1000)
  const rate = Math.max(revealRateEma, drain)
  if (!Number.isFinite(rate)) return REVEAL_MIN_RATE
  return Math.max(REVEAL_MIN_RATE, rate)
}

function revealFlush() {
  revealFlushLeft = REVEAL_FLUSH_DRAIN_MS
  if (!revealText || revealShown >= revealText.length) {
    revealShowAll()
    return
  }
  if (!revealVisible() || revealReducedMotion()) {
    revealShowAll()
    return
  }
  revealSchedule()
}

function revealStep(dtMs) {
  const target = revealText.length
  if (!(revealShown < target)) {
    revealShown = target
    revealCarry = 0
    revealFlushLeft = 0
    return false
  }
  const dt = Number.isFinite(dtMs) ? Math.min(Math.max(dtMs, 0), REVEAL_MAX_DT_MS) : REVEAL_FRAME_MS
  let rate = revealRate(target - revealShown)
  if (revealFlushLeft > 0) {
    revealFlushLeft = Math.max(0, revealFlushLeft - dt)
    if (revealFlushLeft <= 0) {
      revealShown = target
      revealCarry = 0
      return false
    }
    rate = Math.max(rate, (target - revealShown) / (revealFlushLeft / 1000))
  }
  revealCarry += (rate * dt) / 1000
  const chars = Math.floor(revealCarry)
  if (chars > 0) {
    revealCarry -= chars
    revealShown = Math.min(target, revealShown + chars)
  }
  return revealShown < target
}

function revealFrame(stamp) {
  revealRaf = 0
  if (revealRow !== state.partialEl || !revealVisible()) return
  let dt = REVEAL_FRAME_MS
  if (Number.isFinite(stamp)) {
    if (Number.isFinite(revealLastStamp) && stamp > revealLastStamp) dt = stamp - revealLastStamp
    revealLastStamp = stamp
  }
  const more = revealStep(dt)
  revealPaint()
  if (more) revealSchedule()
}

function revealResume() {
  if (!revealText || revealRow !== state.partialEl) return
  if (!revealVisible() || revealReducedMotion()) {
    revealShowAll()
    return
  }
  if (revealShown >= revealText.length) return
  revealSchedule()
}

function revealPush(text, at) {
  const next = typeof text === "string" ? text : String(text ?? "")
  const when = Number.isFinite(at) ? at : Date.now()
  let seeded = 0
  if (state.partialEl !== revealRow) {
    revealStop()
    revealRow = state.partialEl
    revealShown = 0
    revealDrawn = -1
    revealPainted = ""
    revealVisibleMax = 0
    revealCarry = 0
    revealRateEma = Number.NaN
    revealArrivals = []
    revealFlushLeft = 0
    revealLastStamp = Number.NaN
    if (revealBootOpen) {
      seeded = next.length
      revealShown = next.length
    }
  }
  const shrank = next.length < revealText.length
  const fresh = Math.max(0, next.length - revealText.length - seeded)
  revealText = next
  if (!Number.isFinite(revealShown) || revealShown < 0) revealShown = 0
  if (revealShown > next.length) revealShown = next.length
  if (shrank) revealVisibleMax = 0
  if (fresh > 0) revealRateEma = revealBlendRate(revealRateEma, revealWindowRate(revealArrivals, when, fresh))
  if (revealReducedMotion() || shrank || revealShown >= next.length) {
    revealShowAll()
    return
  }
  if (!revealVisible()) return
  revealSchedule()
}

const FOCUS_RANK = { doing: 0, open: 1, blocked: 2, done: 3, dropped: 4 }
const FOCUS_NEXT = { open: "doing", doing: "done", blocked: "doing", done: "open", dropped: "open" }
const FOCUS_CHAIN_DEPTH = 3
const FOCUS_FETCH_LIMIT = 50
const FOCUS_FINISHED = { done: "已完成", dropped: "已放弃" }

function isFocusFinished(item) {
  return item !== null && typeof item === "object" && Object.hasOwn(FOCUS_FINISHED, item.state)
}

function normalizeFocusState(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return Object.hasOwn(FOCUS_RANK, raw) ? raw : "open"
}

function focusTime(item) {
  const date = toDate(item.updatedAt)
  return date ? date.getTime() : Number.NEGATIVE_INFINITY
}

function compareFocus(a, b) {
  const rank = FOCUS_RANK[a.state] - FOCUS_RANK[b.state]
  if (rank !== 0) return rank
  const at = focusTime(a)
  const bt = focusTime(b)
  if (at !== bt) return bt - at
  return (b.seq ?? 0) - (a.seq ?? 0)
}

function readFocusJobs(value) {
  if (!Array.isArray(value)) return []
  const jobs = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    if (!id) continue
    jobs.push({
      id,
      state: typeof entry.state === "string" ? entry.state : "",
      task: typeof entry.task === "string" ? entry.task.trim() : "",
    })
  }
  return jobs
}

function readFocusParent(value) {
  if (typeof value !== "string") return ""
  return value.trim()
}

function readFocusIds(value) {
  if (!Array.isArray(value)) return []
  const ids = []
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const id = entry.trim()
    if (!id || ids.includes(id)) continue
    ids.push(id)
  }
  return ids
}

function readFocusBlocked(value) {
  if (!Array.isArray(value)) return []
  const refs = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue
    const kind = typeof entry.kind === "string" ? entry.kind.trim() : ""
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    if (!kind || !id) continue
    const detail = kind === "signal" && typeof entry.detail === "string" ? entry.detail.trim() : ""
    refs.push({ kind, id, met: entry.met === true, ...(detail ? { detail } : {}) })
  }
  return refs
}

function readFocus(data) {
  const list = data && Array.isArray(data.items) ? data.items : null
  if (!list) return null
  const items = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    const text = typeof entry.text === "string" ? entry.text.trim() : ""
    if (!id || !text) continue
    const kind = typeof entry.kind === "string" ? entry.kind.trim() : ""
    const schedule = typeof entry.schedule === "string" ? entry.schedule.trim() : ""
    const progress = entry.childProgress && typeof entry.childProgress === "object" ? entry.childProgress : null
    items.push({
      id,
      text,
      state: normalizeFocusState(entry.state),
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
      seq: numberOf(entry.seq),
      parent: readFocusParent(entry.parent),
      children: readFocusIds(entry.children),
      blockedBy: readFocusBlocked(entry.blockedBy),
      jobs: readFocusJobs(entry.jobs),
      kind,
      schedule,
      ...(progress === null
        ? {}
        : {
            childProgress: {
              total: numberOf(progress.total),
              done: numberOf(progress.done),
              dropped: numberOf(progress.dropped),
              active: numberOf(progress.active),
            },
          }),
    })
  }
  items.sort(compareFocus)
  return items
}

const expandedFocusJobs = new Set()

function focusJobsEl(item) {
  const wrap = el("div", "focus-jobs")
  const jobs = Array.isArray(item.jobs) ? item.jobs : []
  if (jobs.length === 0) return wrap
  const key = item.id === undefined || item.id === null ? "" : String(item.id)
  const open = expandedFocusJobs.has(key)
  const toggle = el("button", "focus-jobs-count", `${jobs.length} 个 job`)
  toggle.type = "button"
  toggle.setAttribute("aria-expanded", open ? "true" : "false")
  const list = el("ul", "focus-job-list")
  list.hidden = !open
  for (const job of jobs) {
    const row = el("li", "focus-job-row")
    row.dataset.jobId = job.id
    const idEl = el("span", "focus-job-id is-mono", shortJobId(job.id))
    idEl.title = job.id
    row.append(idEl, el("span", "focus-job-state", job.state), el("span", "focus-job-task", shortTask(job.task)))
    list.appendChild(row)
  }
  toggle.addEventListener("click", (event) => {
    event.stopPropagation()
    const next = list.hidden
    list.hidden = !next
    toggle.setAttribute("aria-expanded", next ? "true" : "false")
    if (key === "") return
    if (next) expandedFocusJobs.add(key)
    else expandedFocusJobs.delete(key)
  })
  wrap.append(toggle, list)
  return wrap
}

function focusItemEl(item, depth) {
  const level = Number.isFinite(depth) && depth > 0 ? Math.trunc(depth) : 1
  const finished = isFocusFinished(item)
  const classes = level > 1 ? "focus-item is-chain-child" : "focus-item"
  const row = el("li", finished ? `${classes} is-finished` : classes)
  row.dataset.id = item.id
  row.dataset.state = item.state
  row.dataset.chainDepth = String(level)
  row.tabIndex = 0
  row.setAttribute("role", "button")
  const hint = `点一下：${item.state} → ${FOCUS_NEXT[item.state] || "doing"}`
  row.title = finished ? `${FOCUS_FINISHED[item.state]} · ${hint}` : hint
  if (finished) row.setAttribute("aria-label", `${item.text}（${FOCUS_FINISHED[item.state]}）`)
  const dot = el("span", "focus-dot")
  dot.setAttribute("aria-hidden", "true")
  const text = el("span", "focus-text", item.text)
  text.title = item.text
  const running = item.state === "doing"
  const stateEl = el("span", running ? "focus-state is-running" : "focus-state", running ? "在跑" : item.state)
  stateEl.title = running ? "doing · 在跑" : item.state
  row.append(dot, text, stateEl)
  const kids = Array.isArray(item.children) ? item.children : []
  if (kids.length > 0) {
    const goal = el("div", "focus-goal")
    const stored = item.childProgress && typeof item.childProgress === "object" ? item.childProgress : null
    const pool = typeof state === "undefined" || !Array.isArray(state.focus) ? null : state.focus
    let done = 0
    let dropped = 0
    if (pool === null) {
      done = Number(stored === null ? 0 : stored.done) || 0
      dropped = Number(stored === null ? 0 : stored.dropped) || 0
    } else {
      for (const kidId of kids) {
        const kid = pool.find((entry) => entry && entry.id === kidId)
        if (!kid) continue
        if (kid.state === "done") done += 1
        if (kid.state === "dropped") dropped += 1
      }
    }
    const total = pool === null && stored !== null ? Number(stored.total) || kids.length : kids.length
    const count = el("span", "focus-goal-count", `${done}/${total}`)
    count.title = `${done} 完成，${dropped} 放弃，共 ${total} 个子任务`
    goal.append(count)
    if (typeof state !== "undefined" && state !== null) {
      if (!(state.focusCollapsed instanceof Set)) state.focusCollapsed = new Set()
      const collapsed = state.focusCollapsed
      const open = !collapsed.has(item.id)
      const toggle = el("button", "focus-chain-toggle", open ? "收起" : "展开")
      toggle.type = "button"
      toggle.setAttribute("aria-expanded", open ? "true" : "false")
      toggle.addEventListener("click", (event) => {
        event.stopPropagation()
        if (collapsed.has(item.id)) collapsed.delete(item.id)
        else collapsed.add(item.id)
        if (typeof renderFocus === "function") renderFocus()
      })
      goal.append(toggle)
    }
    row.appendChild(goal)
  }
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy.filter((ref) => ref.met !== true) : []
  if (refs.length > 0) {
    const labelOf = (ref) => {
      if (ref.kind === "condition") return `条件 ${shortJobId(ref.id)}`
      if (ref.kind === "signal") {
        const wait = /^in (\d+)ms$/u.exec(typeof ref.detail === "string" ? ref.detail : "")
        if (wait) {
          const ms = Number(wait[1])
          const when =
            ms < 3_600_000
              ? `${Math.max(1, Math.round(ms / 60_000))} 分钟后`
              : ms < 86_400_000
                ? `${Math.round(ms / 3_600_000)} 小时后`
                : `${Math.round(ms / 86_400_000)} 天后`
          return when
        }
        return shortJobId(ref.id)
      }
      if (ref.kind === "user") return `你回答：${String(ref.note ?? ref.id ?? "").slice(0, 40)}`
      return `${ref.kind} ${shortJobId(ref.id)}`
    }
    const waiting = refs.map((ref) => labelOf(ref)).join(" · ")
    row.appendChild(el("div", "focus-blocked", `等 ${waiting}`))
  }
  const schedule = typeof item.schedule === "string" ? item.schedule.trim() : ""
  if (schedule !== "") row.appendChild(el("div", "focus-schedule", `定时 ${schedule}`))
  const auto = {
    "agent-in-progress": "agent 自己在做",
    "in-flight": "worker 在跑",
    "attempts-exhausted": "今日额度用完",
    "backed-off": "连续失败退避中",
    "no-worker": "没有空闲 worker 能力",
    "no-slot": "worker 槽位满",
  }[item.whyNotDispatchable]
  if (typeof auto === "string") row.appendChild(el("div", "focus-why", auto))
  row.appendChild(focusJobsEl(item))
  return row
}

function focusChainMoreEl(depth) {
  const level = Number.isFinite(depth) && depth > 0 ? Math.trunc(depth) : FOCUS_CHAIN_DEPTH
  const row = el("li", "focus-chain-more", "…")
  row.dataset.chainDepth = String(level)
  row.title = "链还有更后的环节，已折叠"
  return row
}

function focusChainRows(items) {
  const byId = new Map()
  for (const item of items) byId.set(item.id, item)
  const collapsed = typeof state === "undefined" || !(state.focusCollapsed instanceof Set) ? null : state.focusCollapsed
  const kids = new Map()
  const link = (parentId, child) => {
    const list = kids.get(parentId)
    if (list === undefined) kids.set(parentId, [child])
    else if (!list.includes(child)) list.push(child)
  }
  for (const item of items) {
    for (const id of Array.isArray(item.children) ? item.children : []) {
      const child = byId.get(id)
      if (child === undefined || child.id === item.id) continue
      link(item.id, child)
    }
    const parent = item.parent
    if (!parent || parent === item.id || !byId.has(parent)) continue
    link(parent, item)
  }
  const rows = []
  const seen = new Set()
  const mark = (node) => {
    if (seen.has(node.id)) return
    seen.add(node.id)
    for (const kid of kids.get(node.id) || []) mark(kid)
  }
  const walk = (item, level) => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    rows.push({ item, depth: level })
    const children = kids.get(item.id) || []
    if (children.length === 0) return
    if (collapsed !== null && collapsed.has(item.id)) {
      for (const child of children) mark(child)
      return
    }
    if (level >= FOCUS_CHAIN_DEPTH) {
      rows.push({ more: true, depth: level })
      for (const child of children) mark(child)
      return
    }
    for (const child of children) walk(child, level + 1)
  }
  for (const item of items) {
    const parent = item.parent
    if (parent && parent !== item.id && byId.has(parent)) continue
    if (isFocusFinished(item)) continue
    walk(item, 1)
  }
  for (const item of items) {
    if (seen.has(item.id)) continue
    if (isFocusFinished(item)) continue
    walk(item, 1)
  }
  return rows
}

function renderFocus() {
  const visible = state.focus.filter((item) => !isFocusFinished(item))
  const rows = focusChainRows(state.focus)
  const shown = rows.slice(0, FOCUS_MAX)
  els.focusList.textContent = ""
  for (const entry of shown) {
    if (entry.more) els.focusList.appendChild(focusChainMoreEl(entry.depth))
    else els.focusList.appendChild(focusItemEl(entry.item, entry.depth))
  }

  const rest = rows.length - shown.length
  els.focusMore.hidden = rest <= 0
  if (rest > 0) els.focusMore.textContent = `还有 ${rest} 条被挤在下面（面板最多 ${FOCUS_MAX} 条，做梦会收拾）`

  els.focusEmpty.hidden = shown.length > 0 || state.focusError || !state.focusLoaded
  els.focusError.hidden = !state.focusError
  const count = state.focusOpen !== null && (!state.focusLoaded || state.focusError) ? state.focusOpen : visible.length
  const known = state.focusLoaded || state.focusOpen !== null
  els.focusCount.textContent = countText(known, Math.max(0, count ?? 0))
  const live = new Set(state.focus.map((entry) => String(entry.id)))
  for (const id of expandedFocusJobs) {
    if (!live.has(id)) expandedFocusJobs.delete(id)
  }
}

function readQuestions(payload) {
  if (!payload || typeof payload !== "object") return null
  const open = Array.isArray(payload.open) ? payload.open : null
  if (!open) return null
  return open.filter((item) => item && typeof item.id === "string")
}

async function refreshQuestions() {
  if (state.questionsBusy) return false
  state.questionsBusy = true
  try {
    const items = readQuestions(await request(QUESTIONS_API))
    if (!items) return false
    state.questions = items
    state.questionsLoaded = true
    state.questionsError = false
    renderQuestions()
    return true
  } catch {
    state.questionsError = true
    renderQuestions()
    return false
  } finally {
    state.questionsBusy = false
  }
}

function renderQuestions() {
  const items = Array.isArray(state.questions) ? state.questions : []
  if (els.inboxBlock) els.inboxBlock.hidden = false
  if (els.inboxCount) els.inboxCount.textContent = countText(state.questionsLoaded, items.length)
  if (els.inboxEmpty) els.inboxEmpty.hidden = !state.questionsLoaded || items.length > 0 || state.questionsError
  if (els.inboxError) els.inboxError.hidden = !state.questionsError
  if (els.statusInbox) els.statusInbox.textContent = String(items.length)
  if (els.statusInboxItem) els.statusInboxItem.hidden = items.length === 0
  if (!els.inboxList) return
  els.inboxList.textContent = ""
  for (const item of items) els.inboxList.appendChild(inboxItemEl(item))
}

function inboxItemEl(item) {
  const row = el("li", "inbox-item")
  row.dataset.id = item.id
  row.appendChild(el("p", "inbox-text", String(item.text ?? "")))
  const meta = [item.focusId ? `focus ${shortJobId(item.focusId)}` : "", timeAgo(item.askedAt)]
    .filter((part) => part !== "")
    .join(" · ")
  if (meta !== "") row.appendChild(el("p", "inbox-meta", meta))
  const options = Array.isArray(item.options) ? item.options : []
  if (options.length > 0) {
    const bar = el("div", "inbox-options")
    for (const option of options) {
      const button = el("button", "inbox-option", String(option))
      button.type = "button"
      button.addEventListener("click", () => void sendAnswer(item.id, String(option)))
      bar.appendChild(button)
    }
    row.appendChild(bar)
  }
  const form = el("form", "inbox-answer")
  const input = document.createElement("input")
  input.type = "text"
  input.className = "inbox-input"
  input.maxLength = 4000
  input.autocomplete = "off"
  input.placeholder = options.length > 0 ? "或者自己写一句" : "写一句回答，Enter 发送"
  input.setAttribute("aria-label", "回答")
  input.enterKeyHint = "done"
  const submit = el("button", "inbox-send", "发送")
  submit.type = "submit"
  form.append(input, submit)
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    const text = input.value.trim()
    if (text === "") return
    void sendAnswer(item.id, text)
  })
  row.appendChild(form)
  return row
}

async function sendAnswer(id, text) {
  const item = state.questions.find((entry) => entry.id === id)
  if (!item || item.busy === true) return
  item.busy = true
  const index = state.questions.indexOf(item)
  state.questions = state.questions.filter((entry) => entry.id !== id)
  renderQuestions()
  try {
    await request(`${QUESTIONS_API}/${encodeURIComponent(id)}/answer`, { method: "POST", body: { text } })
    void refreshFocus()
  } catch (error) {
    state.questions = [...state.questions.slice(0, index), item, ...state.questions.slice(index)]
    item.busy = false
    renderQuestions()
    toast(`回答没送出去：${messageOf(error)}`)
  }
}

let focusBusy = false

async function refreshFocus() {
  if (focusBusy) return false
  focusBusy = true
  try {
    const items = readFocus(await request(`${FOCUS_API}?all=1&limit=${FOCUS_FETCH_LIMIT}`))
    if (!items) return false
    state.focus = items
    state.focusLoaded = true
    state.focusError = false
    renderFocus()
    return true
  } catch {
    state.focusError = true
    renderFocus()
    return false
  } finally {
    focusBusy = false
  }
}

async function cycleFocus(id) {
  const item = state.focus.find((entry) => entry.id === id)
  if (!item) return
  const previous = item.state
  const next = FOCUS_NEXT[previous] || "doing"
  item.state = next
  item.updatedAt = new Date().toISOString()
  state.focus.sort(compareFocus)
  renderFocus()
  try {
    await request(FOCUS_API, { method: "POST", body: { id, state: next } })
    void refreshFocus()
  } catch (error) {
    item.state = previous
    state.focus.sort(compareFocus)
    renderFocus()
    toast(`focus 没存上：${messageOf(error)}`)
  }
}

function parseFocusInput(raw, now) {
  const stamp = (date) => {
    const two = (value) => String(value).padStart(2, "0")
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}:00`
  }
  const waitDate = (text, base) => {
    const day = /^(\d{1,2})(?:号|日)(?:\s*(\d{1,2})(?:点|时|:|：)(\d{2})?)?$/u.exec(text)
    const clock = /^(?:今天|明天|后天)?\s*(\d{1,2})(?:点|时|:|：)(\d{2})?$/u.exec(text)
    const match = day || clock
    if (!match) return null
    const date = new Date(base.getTime())
    date.setSeconds(0, 0)
    if (day) {
      const wanted = Number(day[1])
      date.setDate(1)
      if (wanted < base.getDate()) date.setMonth(date.getMonth() + 1)
      date.setDate(wanted)
    } else if (text.startsWith("明天")) {
      date.setDate(date.getDate() + 1)
    } else if (text.startsWith("后天")) {
      date.setDate(date.getDate() + 2)
    }
    date.setHours(Number(match[day ? 2 : 1] ?? 9), Number(match[day ? 3 : 2] ?? 0), 0, 0)
    if (date.getTime() <= base.getTime()) date.setDate(date.getDate() + 1)
    return date
  }
  const clean = oneLine(raw)
  if (!clean) return null
  const split = /^(.*?)(?:，|,|\s+)等到\s*(\S.*?)$/u.exec(clean)
  if (split) {
    const date = waitDate(split[2].trim(), now instanceof Date ? now : new Date())
    if (!date) return { error: `看不懂「${split[2].trim()}」：用 3号、明天9点 或 18:30` }
    return {
      text: split[1].trim(),
      state: "blocked",
      blocked_by: [{ kind: "signal", name: "wait", until: stamp(date) }],
    }
  }
  const confirm = /^(.*?)(?:，|,|\s+)等\s*(\S.*?)确认$/u.exec(clean)
  if (confirm) {
    return { text: confirm[1].trim(), state: "blocked", blocked_by: [{ kind: "user", note: confirm[2].trim() }] }
  }
  const ref = /^(.*?)(?:，|,|\s+)等\s*(job|focus|提案|proposal)\s+(\S+)$/u.exec(clean)
  if (ref) {
    const kind = ref[2] === "job" ? "job" : ref[2] === "focus" ? "focus" : "proposal"
    return { text: ref[1].trim(), state: "blocked", blocked_by: [{ kind, id: ref[3] }] }
  }
  const repeat = /^(.*?)(?:，|,|\s+)定时\s+(\S+)$/u.exec(clean)
  if (repeat) return { text: repeat[1].trim(), schedule: repeat[2] }
  return { text: clean }
}

let focusEnterHandled = false
let focusComposedEnter = false

function focusEnterKey(event) {
  return event.key === "Enter" || event.keyCode === 13
}

function submitFocusForm(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  focusEnterHandled = true
  void addFocus(els.focusInput.value)
}

function noteFocusComposition(event) {
  if (focusEnterKey(event) && (event.isComposing || event.keyCode === 229)) focusComposedEnter = true
}

function focusFieldKey(event) {
  if (!focusEnterKey(event)) return
  if (event.isComposing || event.keyCode === 229) return
  if (focusComposedEnter) {
    focusComposedEnter = false
    return
  }
  if (focusEnterHandled) {
    focusEnterHandled = false
    return
  }
  if (els.focusForm && typeof els.focusForm.requestSubmit === "function") els.focusForm.requestSubmit()
}

async function addFocus(text) {
  const parsed = parseFocusInput(text, new Date())
  if (!parsed) return
  if (parsed.error) {
    toast(parsed.error)
    return
  }
  if (!parsed.text) {
    toast("先写要做什么，再写等到什么时候")
    return
  }
  const body = { text: parsed.text }
  if (parsed.state) body.state = parsed.state
  if (parsed.blocked_by) body.blocked_by = parsed.blocked_by
  if (parsed.schedule) body.schedule = parsed.schedule
  try {
    await request(FOCUS_API, { method: "POST", body })
    els.focusInput.value = ""
    await refreshFocus()
  } catch (error) {
    toast(`加不上 focus：${messageOf(error)}`)
  }
}

function shortJobId(id) {
  const raw = String(id ?? "").trim()
  const dash = raw.lastIndexOf("-")
  const tail = dash >= 0 ? raw.slice(dash + 1) : raw
  if (tail.length >= 3 && tail.length <= 12) return tail
  return raw.length > 10 ? `${raw.slice(0, 9)}…` : raw
}

function shortTask(text) {
  const line = oneLine(text)
  if (!line) return "（没写任务）"
  return line.length > WORKER_TASK_CHARS ? `${line.slice(0, WORKER_TASK_CHARS)}…` : line
}

function jobElapsed(job, now = Date.now()) {
  const started = startedAtOf(job)
  if (started) {
    const local = Math.max(0, now - started.getTime())
    const drift = job.elapsedDrift
    const corrected = typeof drift === "number" && Number.isFinite(drift) ? Math.max(0, local - drift) : local
    return formatDuration(corrected)
  }
  return formatDuration(job.elapsedMs)
}

function startedAtOf(job) {
  return job.startedAt ? toDate(job.startedAt) : null
}

const WORKER_TICK_MS = 1000

let workerTicker = 0

function stopWorkerTicker() {
  if (!workerTicker) return
  window.clearInterval(workerTicker)
  workerTicker = 0
}

function tickWorkerDurations() {
  const rows = els.workerList.children
  if (!rows || rows.length === 0) {
    stopWorkerTicker()
    return
  }
  const now = Date.now()
  const byId = new Map(state.workerJobs.map((job) => [String(job.id), job]))
  for (const row of rows) {
    const dur = row.querySelector(".worker-dur")
    if (!dur) continue
    const job = byId.get(row.dataset.id)
    if (!job) continue
    const text = jobElapsed(job, now)
    if (dur.textContent !== text) dur.textContent = text
  }
}

function syncWorkerTicker() {
  if (state.workerJobs.length === 0) {
    stopWorkerTicker()
    return
  }
  if (workerTicker) return
  workerTicker = window.setInterval(tickWorkerDurations, WORKER_TICK_MS)
}

function workerItemEl(job) {
  const row = el("li", "worker-item")
  row.dataset.id = job.id
  const idEl = el("span", "worker-id", shortJobId(job.id))
  idEl.title = job.id
  const taskEl = el("span", "worker-task", shortTask(job.task))
  if (job.task) taskEl.title = oneLine(job.task)
  const stop = el("button", "worker-stop", "停止")
  stop.type = "button"
  stop.setAttribute("aria-label", `停掉 worker ${shortJobId(job.id)}`)
  row.append(idEl, taskEl, el("span", "worker-dur", jobElapsed(job)), stop)
  return row
}

function renderWorkers(jobs) {
  const list = jobs || []
  state.workerJobs = list
  els.workerList.textContent = ""
  for (const job of list) els.workerList.appendChild(workerItemEl(job))
  els.workerEmpty.hidden = list.length > 0
  els.workerCount.textContent = countText(state.workersLoaded, list.length)
  syncWorkerTicker()
}

function renderDream() {
  const when = state.lastDreamAt
  els.dreamLine.textContent = when ? `上次做梦 ${timeAgo(when)}` : "还没做过梦"
  els.dreamLine.title = when ? absoluteTime(when) : "空闲十分钟、又有新事件时它会自己整理一遍"
}

let lastAgentSnapshot = 0

function refreshPanel(force) {
  void refreshFocus()
  if (!force && Date.now() - lastAgentSnapshot < AGENT_SNAPSHOT_MS) return
  lastAgentSnapshot = Date.now()
  void (async () => {
    try {
      applyAgent(await api(""))
      renderDream()
      updateHead()
      updateEmpty()
      updateComposer()
      syncRunPanel()
    } catch {
    }
  })()
}

function readMemories(data) {
  const list = data && Array.isArray(data.memories) ? data.memories : null
  if (!list) return null
  const memories = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    const text = typeof entry.text === "string" ? entry.text : ""
    if (!id || !text.trim()) continue
    const supersededBy = entry.supersededBy ?? entry.superseded_by ?? entry.superseded ?? null
    memories.push({
      id,
      text: text.trim(),
      kind: typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim() : "note",
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt : String(entry.created_at ?? ""),
      importance: numberOf(entry.importance),
      superseded: Boolean(supersededBy),
    })
  }
  return memories
}

function memoryItemEl(memory) {
  const row = el("li", "memory-item")
  row.dataset.id = memory.id
  const superseded = memory.superseded
  row.dataset.superseded = superseded ? "true" : "false"

  const head = el("div", "memory-head")
  head.appendChild(el("span", "memory-kind", memory.kind))
  if (superseded) head.appendChild(el("span", "memory-flag", "已合并"))
  const when = memory.createdAt
  const time = el("span", "memory-time", when ? timeAgo(when) : "")
  if (when) time.title = absoluteTime(when)
  head.appendChild(time)
  if (memory.importance !== null) head.appendChild(el("span", "memory-imp", memory.importance.toFixed(2)))

  const del = el("button", "memory-del", "删除")
  del.type = "button"
  del.setAttribute("aria-label", `删除这条记忆：${oneLine(memory.text).slice(0, 40)}`)
  head.appendChild(del)

  row.append(head, el("p", "memory-text", memory.text))
  return row
}

function renderMemories() {
  const list = state.memories
  els.memoryList.textContent = ""
  for (const memory of list) els.memoryList.appendChild(memoryItemEl(memory))

  const live = list.filter((memory) => !memory.superseded).length
  const parts = []
  if (state.memoriesLoaded) {
    parts.push(list.length === live ? `${live} 条` : `${live} 条 · ${list.length - live} 条已合并`)
    if (list.length >= MEMORY_LIMIT) parts.push(`一次最多 ${MEMORY_LIMIT} 条，搜一下能找更多`)
  }
  els.drawerSum.textContent = parts.join(" · ")
  els.memoryEmpty.hidden = !(state.memoriesLoaded && !state.memoriesError && list.length === 0)
  els.memoryError.hidden = !state.memoriesError
  if (state.memoriesError) els.memoryError.textContent = `拉不到记忆：${state.memoriesError}`
}

let memoriesBusy = false

async function refreshMemories() {
  if (memoriesBusy) return false
  memoriesBusy = true
  const params = new URLSearchParams()
  const query = oneLine(state.drawerQuery)
  if (query) params.set("query", query)
  params.set("limit", String(MEMORY_LIMIT))
  if (state.drawerAll) params.set("all", "1")
  try {
    const memories = readMemories(await request(`${MEMORIES_API}?${params}`))
    if (!memories) throw new Error("返回里没有 memories")
    state.memories = memories
    state.memoriesLoaded = true
    state.memoriesError = ""
    renderMemories()
    return true
  } catch (error) {
    state.memoriesError = messageOf(error)
    renderMemories()
    return false
  } finally {
    memoriesBusy = false
  }
}

async function deleteMemory(id) {
  const memory = state.memories.find((entry) => entry.id === id)
  const preview = oneLine(memory ? memory.text : "").slice(0, 80) || id
  if (!window.confirm(`删掉这条记忆？\n\n${preview}\n\n（不是物理删除：它会被标成已删除，不再被召回）`)) return
  try {
    await request(`${MEMORIES_API}/${encodeURIComponent(id)}`, { method: "DELETE" })
    state.memories = state.memories.filter((entry) => entry.id !== id)
    renderMemories()
    void refreshMemories()
    refreshPanel(true)
  } catch (error) {
    toast(`删除失败：${messageOf(error)}`)
  }
}

function normalizeProposalStatus(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return PROPOSAL_STATUSES.includes(raw) ? raw : ""
}

function normalizeProposalReason(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return PROPOSAL_REASONS.includes(raw) ? raw : ""
}

function proposalReasonText(reason) {
  return PROPOSAL_REASON_TEXT[reason] || ""
}

function proposalStateText(stateName) {
  if (stateName === "ok") return "通过"
  if (stateName === "fail") return "失败"
  return "未知"
}

function readTestResult(value) {
  if (!value || typeof value !== "object") return null
  const output = typeof value.output === "string" ? value.output : ""
  return { ok: value.ok === true, output }
}

function readProposalTests(value) {
  const source = value && typeof value === "object" ? value : null
  const tests = {}
  for (const key of PROPOSAL_TEST_KEYS) tests[key] = readTestResult(source ? source[key] : null)
  return tests
}

function readProposal(item) {
  if (!item || typeof item !== "object") return null
  const id = item.id === undefined || item.id === null ? "" : String(item.id).trim()
  if (!id) return null
  const endedAt = item.endedAt ?? item.ended_at ?? null
  return {
    id,
    branch: typeof item.branch === "string" ? item.branch : "",
    base: typeof item.base === "string" ? item.base : "",
    task: typeof item.task === "string" ? item.task : "",
    summary: typeof item.summary === "string" ? item.summary : "",
    diffstat: typeof item.diffstat === "string" ? item.diffstat : "",
    status: normalizeProposalStatus(item.status),
    reason: normalizeProposalReason(item.reason),
    createdAt: typeof item.createdAt === "string" ? item.createdAt : String(item.created_at ?? ""),
    endedAt: typeof endedAt === "string" ? endedAt : "",
    tests: readProposalTests(item.tests),
  }
}

function proposalTime(proposal) {
  const date = toDate(proposal.createdAt)
  return date ? date.getTime() : Number.NEGATIVE_INFINITY
}

function compareProposals(a, b) {
  const at = proposalTime(a)
  const bt = proposalTime(b)
  if (at !== bt) return bt - at
  return b.id.localeCompare(a.id)
}

function readProposals(data) {
  const list = data && Array.isArray(data.proposals) ? data.proposals : null
  if (!list) return null
  const proposals = []
  for (const item of list) {
    const proposal = readProposal(item)
    if (proposal) proposals.push(proposal)
  }
  proposals.sort(compareProposals)
  return proposals
}

function proposalTestState(result) {
  if (!result) return "unknown"
  return result.ok ? "ok" : "fail"
}

function proposalsSignature(proposals) {
  const parts = []
  for (const proposal of proposals) {
    const marks = PROPOSAL_TEST_KEYS.map((key) => {
      const stateName = proposalTestState(proposal.tests[key])
      return stateName === "unknown" ? "-" : stateName === "ok" ? "1" : "0"
    }).join("")
    parts.push(
      [
        proposal.id,
        proposal.status,
        proposal.reason,
        proposal.branch,
        proposal.createdAt,
        proposal.endedAt,
        proposal.diffstat,
        marks,
      ].join("\u0001"),
    )
  }
  return parts.join("\u0002")
}

function shortProposalTask(text) {
  const line = oneLine(text)
  if (!line) return "（没写任务）"
  return line.length > PROPOSAL_TASK_CHARS ? `${line.slice(0, PROPOSAL_TASK_CHARS)}…` : line
}

function proposalItemEl(proposal) {
  const row = el("li", "proposal-item")
  row.dataset.id = proposal.id
  row.dataset.status = proposal.status || "unknown"
  row.tabIndex = 0
  row.setAttribute("role", "button")
  const full = oneLine(proposal.task) || proposal.id
  row.title = proposal.createdAt ? `${full}\n${absoluteTime(proposal.createdAt)}` : full

  const head = el("div", "proposal-line")
  const badge = el("span", "proposal-badge", proposal.status || "—")
  badge.dataset.status = proposal.status || "unknown"
  head.appendChild(badge)
  if (proposal.reason) {
    const reason = el("span", "proposal-reason", proposalReasonText(proposal.reason))
    reason.dataset.reason = proposal.reason
    head.appendChild(reason)
  }
  head.appendChild(el("span", "proposal-task", shortProposalTask(proposal.task)))

  const meta = el("div", "proposal-line")
  meta.appendChild(el("span", "proposal-branch", proposal.branch || "（没有分支）"))
  const dots = el("span", "proposal-dots")
  const labels = []
  for (const key of PROPOSAL_TEST_KEYS) {
    const stateName = proposalTestState(proposal.tests[key])
    const dot = el("span", "proposal-dot")
    dot.dataset.state = stateName
    dot.title = `${key}: ${proposalStateText(stateName)}`
    dots.appendChild(dot)
    labels.push(`${key} ${proposalStateText(stateName)}`)
  }
  dots.setAttribute("aria-label", labels.join(" · "))
  meta.appendChild(dots)

  const stat = el("div", "proposal-diffstat", proposal.diffstat || "（没有 diffstat）")
  row.append(head, meta, stat)
  return row
}

function renderProposals() {
  els.proposalList.textContent = ""
  for (const proposal of state.proposals) els.proposalList.appendChild(proposalItemEl(proposal))
  const count = state.proposals.length
  els.proposalCount.textContent = countText(state.proposalsLoaded, Math.max(0, count))
  els.proposalEmpty.hidden = !(state.proposalsLoaded && !state.proposalsError && count === 0)
  els.proposalError.hidden = !state.proposalsError
}

function applyProposals(data) {
  const proposals = readProposals(data)
  if (!proposals) {
    noteProposalsFailure()
    return false
  }
  const wasError = state.proposalsError
  const signature = proposalsSignature(proposals)
  const changed = wasError || signature !== state.proposalsSignature
  state.proposals = proposals
  state.proposalsSignature = signature
  state.proposalsLoaded = true
  state.proposalsError = false
  if (changed) {
    renderProposals()
    syncProposalFoot()
  } else {
    els.proposalError.hidden = true
  }
  return true
}

function noteProposalsFailure() {
  if (state.proposalsError) return
  state.proposalsError = true
  renderProposals()
}

let proposalsBusy = false

async function refreshProposals() {
  if (proposalsBusy) return false
  proposalsBusy = true
  try {
    return applyProposals(await request(PROPOSALS_API))
  } catch {
    noteProposalsFailure()
    return false
  } finally {
    proposalsBusy = false
  }
}

function findProposal(id) {
  if (!id) return null
  return state.proposals.find((proposal) => proposal.id === id) || null
}

function currentProposal() {
  return state.proposalDetail || findProposal(state.proposalDetailId)
}

function proposalTestsAllOk(proposal) {
  if (!proposal) return false
  for (const key of PROPOSAL_TEST_KEYS) {
    if (proposalTestState(proposal.tests[key]) !== "ok") return false
  }
  return true
}

function proposalCanApply(proposal) {
  if (!proposal || proposal.status !== "open") return false
  if (proposal.reason === "manual") return false
  return proposalTestsAllOk(proposal)
}

function proposalApplyTitle(proposal) {
  if (!proposal) return "提案还没加载完"
  if (proposal.status === "applied") return "已经应用过了"
  if (proposal.status === "discarded") return "已经丢弃了"
  if (proposal.status !== "open") return "状态不明，不能应用"
  if (proposal.reason === "manual") return "这条动了受保护文件，要在仓库外合并，应用不会成功"
  if (!proposalTestsAllOk(proposal)) return "四个测试还没全绿，先让它改到全绿"
  return "合并这条分支并重启服务"
}

function clipLines(text, max) {
  const lines = String(text ?? "").split("\n")
  if (lines.length <= max) return { text: lines.join("\n"), truncated: 0 }
  return { text: lines.slice(0, max).join("\n"), truncated: lines.length - max }
}

function proposalMetaRow(key, value) {
  const row = el("div", "proposal-meta-row")
  row.append(el("span", "proposal-meta-key", key), el("span", "proposal-meta-value", value))
  return row
}

function proposalTestEl(key, result) {
  const stateName = proposalTestState(result)
  const box = el("div", "proposal-test")
  box.dataset.state = stateName

  const head = el("div", "proposal-test-head")
  head.append(el("span", "proposal-test-name", key), el("span", "proposal-test-state", proposalStateText(stateName)))
  box.appendChild(head)

  if (result && result.output) {
    const details = document.createElement("details")
    details.className = "proposal-out"
    const summary = document.createElement("summary")
    summary.textContent = result.ok ? "输出" : "失败输出"
    const clip = clipLines(result.output, PROPOSAL_DIFF_MAX_LINES)
    details.append(summary, el("pre", "proposal-pre", clip.text.trim() ? clip.text : "（空）"))
    if (clip.truncated > 0) details.appendChild(el("p", "proposal-cut", `还有 ${clip.truncated} 行没显示`))
    box.appendChild(details)
  }
  return box
}

function renderProposalBody(proposal) {
  els.proposalBody.textContent = ""
  if (!proposal) {
    const note = state.proposalDetailError ? `拉不到提案：${state.proposalDetailError}` : "加载中…"
    els.proposalBody.appendChild(el("p", "proposal-hint", note))
    return
  }

  els.proposalBody.appendChild(el("p", "proposal-task-full", proposal.task || "（没写任务）"))

  const meta = el("div", "proposal-meta")
  meta.appendChild(proposalMetaRow("branch", proposal.branch || "—"))
  meta.appendChild(proposalMetaRow("base", proposal.base || "—"))
  meta.appendChild(proposalMetaRow("created", proposal.createdAt ? absoluteTime(proposal.createdAt) : "—"))
  if (proposal.reason) meta.appendChild(proposalMetaRow("reason", proposalReasonText(proposal.reason) || proposal.reason))
  if (proposal.reason === "manual") meta.appendChild(proposalMetaRow("next", PROPOSAL_MANUAL_NEXT))
  if (proposal.endedAt) meta.appendChild(proposalMetaRow("ended", absoluteTime(proposal.endedAt)))
  if (proposal.summary) meta.appendChild(proposalMetaRow("summary", proposal.summary))
  els.proposalBody.appendChild(meta)

  const tests = el("section", "proposal-tests")
  tests.appendChild(el("h3", "proposal-sub", "tests"))
  for (const key of PROPOSAL_TEST_KEYS) tests.appendChild(proposalTestEl(key, proposal.tests[key]))
  els.proposalBody.appendChild(tests)

  const diffBox = el("section", "proposal-diff-wrap")
  diffBox.appendChild(el("h3", "proposal-sub", "diff"))
  const clip = clipLines(state.proposalDiff, PROPOSAL_DIFF_MAX_LINES)
  diffBox.appendChild(el("pre", "proposal-diff", clip.text.trim() ? clip.text : "（没有 diff）"))
  if (clip.truncated > 0) {
    diffBox.appendChild(
      el("p", "proposal-cut", `diff 太长，只显示前 ${PROPOSAL_DIFF_MAX_LINES} 行（还有 ${clip.truncated} 行没显示）`),
    )
  }
  els.proposalBody.appendChild(diffBox)
}

function syncProposalFoot() {
  const proposal = currentProposal()
  const restarting = state.proposalApplyState === "restarting"
  const applied = state.proposalApplyState === "applied"
  const busy = state.proposalBusy
  const canApply = proposalCanApply(proposal)

  els.proposalApply.disabled = !canApply || busy || restarting || applied
  els.proposalApply.textContent = restarting ? "重启中…" : applied ? "已应用" : busy ? "应用中…" : "应用"
  els.proposalApply.title = proposalApplyTitle(proposal)

  const canDiscard = Boolean(proposal) && proposal.status === "open" && !busy && !restarting
  els.proposalDiscard.disabled = !canDiscard
  els.proposalDiscard.title = canDiscard ? "删掉这条提案的分支，代码不合进来" : "只有 open 的提案能丢弃"

  els.proposalNote.textContent = state.proposalNote
  els.proposalBadge.textContent = proposal ? proposal.status || "…" : "…"
  els.proposalBadge.dataset.status = proposal && proposal.status ? proposal.status : "unknown"
}

function renderProposalDrawer() {
  const proposal = currentProposal()
  const timeline = state.proposalView === "timeline"
  els.proposalTitle.textContent = timeline ? "进化时间线" : proposal ? `提案 ${proposal.id}` : "提案"
  if (timeline) {
    renderTimeline()
    return
  }
  renderProposalBody(proposal)
  syncProposalFoot()
}

async function loadProposalDetail(id) {
  try {
    const data = await request(`${PROPOSALS_API}/${encodeURIComponent(id)}`)
    if (state.proposalDetailId !== id) return false
    const detail = data && data.proposal ? readProposal(data.proposal) : null
    state.proposalDetail = detail
    state.proposalDiff = data && typeof data.diff === "string" ? data.diff : ""
    state.proposalDetailError = ""
  } catch (error) {
    if (state.proposalDetailId !== id) return false
    state.proposalDetailError = messageOf(error)
  }
  renderProposalDrawer()
  return true
}

function openProposalDrawer(id) {
  if (!id) return
  if (state.drawerOpen) closeDrawer()
  if (state.settingsOpen) closeSettingsDrawer()
  state.proposalDrawerOpen = true
  state.proposalDetailId = id
  state.proposalDetail = null
  state.proposalDiff = ""
  state.proposalDetailError = ""
  state.proposalApplyState = ""
  state.proposalNote = ""
  state.proposalView = "detail"
  proposalViewSelected("detail")
  stopHealthWatch()
  els.proposalDrawer.hidden = false
  renderProposalDrawer()
  void loadProposalDetail(id)
}

function openTimelineDrawer() {
  if (state.drawerOpen) closeDrawer()
  if (state.settingsOpen) closeSettingsDrawer()
  state.proposalDrawerOpen = true
  state.proposalDetailId = ""
  state.proposalDetail = null
  state.proposalDiff = ""
  state.proposalDetailError = ""
  state.proposalApplyState = ""
  state.proposalNote = ""
  state.proposalView = "timeline"
  state.rollbackArmed = ""
  proposalViewSelected("timeline")
  stopHealthWatch()
  els.proposalDrawer.hidden = false
  renderProposalDrawer()
  void loadTimeline()
}

function proposalViewSelected(view) {
  const timeline = view === "timeline"
  state.proposalView = timeline ? "timeline" : "detail"
  if (els.proposalDrawer) els.proposalDrawer.classList.toggle("is-timeline", timeline)
  if (els.proposalViewDetail) els.proposalViewDetail.setAttribute("aria-selected", timeline ? "false" : "true")
  if (els.proposalViewTimeline) els.proposalViewTimeline.setAttribute("aria-selected", timeline ? "true" : "false")
  if (els.proposalTimeline) els.proposalTimeline.hidden = !timeline
  if (els.proposalBody) els.proposalBody.hidden = timeline
}

function setProposalView(view) {
  proposalViewSelected(view)
  if (view === "timeline") {
    renderProposalDrawer()
    void loadTimeline()
    return
  }
  renderProposalDrawer()
  if (state.proposalDetailId) void loadProposalDetail(state.proposalDetailId)
}

async function loadTimeline() {
  if (state.timelineBusy) return
  state.timelineBusy = true
  state.timelineError = ""
  renderTimeline()
  try {
    state.timeline = await request(TIMELINE_API)
    state.timelineLoaded = true
  } catch (error) {
    state.timelineError = messageOf(error)
  } finally {
    state.timelineBusy = false
    renderTimeline()
  }
}

function timelineSummary() {
  const timeline = state.timeline
  const box = el("div", "timeline-head")
  const line = (key, value) => {
    const row = el("div")
    row.append(el("span", "timeline-key", key), el("span", "timeline-value", value))
    return row
  }
  box.append(
    line("head", String((timeline && timeline.head) || "—").slice(0, 12)),
    line("known-good", String((timeline && timeline.knownGood) || "—").slice(0, 12)),
    line("known-good-prev", String((timeline && timeline.knownGoodPrev) || "—").slice(0, 12)),
  )
  return box
}

function timelineCard(entry) {
  const card = el("article", "timeline-card")
  card.dataset.known = entry.checkpoint === true ? "true" : "false"
  const reverted = Boolean(entry.audit && entry.audit.revertedAt)
  const head = el("div", "timeline-card-head")
  head.append(el("span", "timeline-sha", String(entry.sha || "").slice(0, 12)))
  head.append(el("span", "timeline-badge", reverted ? "已回退" : entry.checkpoint === true ? "known-good" : "升级"))
  card.appendChild(head)
  card.appendChild(el("p", "timeline-subject", entry.subject || "（没有说明）"))
  const meta = el("div", "timeline-meta")
  if (entry.at) meta.appendChild(el("span", "", absoluteTime(entry.at)))
  if (entry.proposalId) meta.appendChild(el("span", "", `提案 ${entry.proposalId}`))
  if (entry.branch) meta.appendChild(el("span", "", entry.branch))
  if (meta.childElementCount > 0) card.appendChild(meta)
  if (entry.diffstat) card.appendChild(el("pre", "timeline-diffstat", String(entry.diffstat).trim()))
  if (entry.tests) {
    const tests = el("div", "timeline-tests")
    for (const key of PROPOSAL_TEST_KEYS) {
      const stateName = proposalTestState(entry.tests[key])
      const chip = el("span", "timeline-test", `${key} ${proposalStateText(stateName)}`)
      chip.dataset.ok = stateName === "ok" ? "true" : "false"
      tests.appendChild(chip)
    }
    card.appendChild(tests)
  }
  if (entry.reviewResult) card.appendChild(el("p", "timeline-note", `reviewer: ${entry.reviewResult}`))
  if (entry.checkpoint === true && !reverted) {
    const armed = state.rollbackArmed === entry.sha
    const button = el("button", "timeline-rollback", armed ? "确认回退" : "回退到此检查点")
    button.type = "button"
    button.dataset.armed = armed ? "true" : "false"
    button.disabled = state.rollbackBusy
    button.title = armed ? `再点一次，把服务回退到 ${String(entry.sha).slice(0, 12)} 并重启` : `把服务回退到 ${String(entry.sha).slice(0, 12)}`
    button.addEventListener("click", () => {
      void rollbackToCheckpoint(entry.sha)
    })
    card.appendChild(button)
  }
  return card
}

function renderTimeline() {
  if (!els.proposalTimeline) return
  els.proposalTimeline.textContent = ""
  if (state.timeline) els.proposalTimeline.appendChild(timelineSummary())
  if (state.rollbackNote) els.proposalTimeline.appendChild(el("p", "timeline-note", state.rollbackNote))
  if (state.timelineBusy && !state.timeline) {
    els.proposalTimeline.appendChild(el("p", "timeline-note", "加载中…"))
    return
  }
  if (state.timelineError) {
    els.proposalTimeline.appendChild(el("p", "timeline-note is-fail", `拉不到时间线：${state.timelineError}`))
    return
  }
  const timeline = state.timeline
  if (!timeline || !Array.isArray(timeline.entries)) return
  if (timeline.entries.length === 0) {
    els.proposalTimeline.appendChild(el("p", "timeline-note", "还没有已知的升级记录"))
    return
  }
  for (const entry of timeline.entries) els.proposalTimeline.appendChild(timelineCard(entry))
}

async function rollbackToCheckpoint(sha) {
  const target = typeof sha === "string" ? sha : ""
  if (target === "" || state.rollbackBusy) return
  if (state.rollbackArmed !== target) {
    state.rollbackArmed = target
    state.rollbackNote = `再点一次确认回退到 ${target.slice(0, 12)}；会丢掉之后的合入`
    renderTimeline()
    return
  }
  state.rollbackBusy = true
  state.rollbackNote = "正在回退…"
  renderTimeline()
  try {
    const result = await request(ROLLBACK_API, { method: "POST", body: { sha: target } })
    const landed = result && typeof result.sha === "string" ? result.sha : target
    state.rollbackArmed = ""
    state.rollbackNote = `已回退到 ${landed.slice(0, 12)}，服务正在重启`
    toast("已回退，服务正在重启")
  } catch (error) {
    state.rollbackNote = `回退失败：${messageOf(error)}`
  } finally {
    state.rollbackBusy = false
    state.timelineLoaded = false
    renderTimeline()
  }
}

function closeProposalDrawer() {
  state.proposalDrawerOpen = false
  state.proposalDetailId = ""
  state.proposalDetail = null
  state.proposalDiff = ""
  state.proposalDetailError = ""
  state.proposalApplyState = ""
  state.proposalNote = ""
  state.proposalView = "detail"
  state.rollbackArmed = ""
  proposalViewSelected("detail")
  stopHealthWatch()
  els.proposalDrawer.hidden = true
}

let healthTimer = 0

function stopHealthWatch() {
  window.clearTimeout(healthTimer)
  healthTimer = 0
}

function scheduleHealthWatch(attempt) {
  stopHealthWatch()
  healthTimer = window.setTimeout(() => {
    healthTimer = 0
    void checkHealth(attempt)
  }, PROPOSAL_RESTART_MS)
}

async function checkHealth(attempt) {
  const id = state.proposalDetailId
  let reachable = false
  try {
    const data = await request(HEALTH_API)
    reachable = Boolean(data) && data.status !== "down"
  } catch {
    reachable = false
  }
  const wait = reachable ? await readRestartWait() : IDLE_RESTART_WAIT
  if (!id || state.proposalApplyState !== "restarting") return
  const tries = wait.pending ? 1 : attempt
  if (wait.note) {
    state.proposalNote = wait.note
    syncProposalFoot()
  }
  if (reachable && tries > 1) {
    state.proposalApplyState = "applied"
    state.proposalNote = "已应用"
    stopHealthWatch()
    syncProposalFoot()
    void refreshProposals()
    if (state.proposalDrawerOpen && state.proposalDetailId === id) void loadProposalDetail(id)
    return
  }
  if (tries >= PROPOSAL_HEALTH_MAX_TRIES) {
    state.proposalApplyState = ""
    state.proposalNote = "重启后一直没等到健康检查，刷新页面试试"
    stopHealthWatch()
    syncProposalFoot()
    return
  }
  scheduleHealthWatch(tries + 1)
}

const IDLE_RESTART_WAIT = { pending: false, note: "" }

async function readRestartWait() {
  try {
    return restartWaitOf(await request(API))
  } catch {
    return IDLE_RESTART_WAIT
  }
}

function restartWaitOf(data) {
  if (!data || data.restartPending !== true) return IDLE_RESTART_WAIT
  const deferred = data.restartDeferred
  const count = numberOf(deferred && deferred.count)
  const max = numberOf(deferred && deferred.max)
  if (count === null || max === null) return { pending: true, note: "" }
  return { pending: true, note: `重启推迟 ${count}/${max} · 等正在跑的任务结束` }
}

async function applyProposal(id) {
  if (!id || state.proposalBusy) return
  const proposal = currentProposal()
  if (!proposalCanApply(proposal)) return
  state.proposalBusy = true
  state.proposalNote = "正在应用…"
  syncProposalFoot()
  try {
    const data = await request(`${PROPOSALS_API}/${encodeURIComponent(id)}/apply`, { method: "POST", body: {} })
    if (data && data.applied === false) throw new Error("后端没有应用成功")
    state.proposalNote = "服务正在重启"
    if (data && data.restarting === false) {
      state.proposalApplyState = "applied"
      state.proposalNote = "已应用"
      void refreshProposals()
    } else {
      state.proposalApplyState = "restarting"
      scheduleHealthWatch(1)
    }
  } catch (error) {
    state.proposalApplyState = ""
    state.proposalNote = ""
    toast(`应用失败：${messageOf(error)}`)
  } finally {
    state.proposalBusy = false
    syncProposalFoot()
  }
}

async function discardProposal(id) {
  if (!id || state.proposalBusy) return
  const proposal = currentProposal()
  if (!proposal || proposal.status !== "open") return
  const preview = oneLine(proposal.task).slice(0, 80) || id
  if (!window.confirm(`丢弃这条提案？\n\n${preview}\n\n它对应的分支会被删掉，代码不会合进来。`)) return
  state.proposalBusy = true
  syncProposalFoot()
  try {
    const data = await request(`${PROPOSALS_API}/${encodeURIComponent(id)}/discard`, { method: "POST", body: {} })
    const updated = data && data.proposal ? readProposal(data.proposal) : null
    if (updated && state.proposalDetailId === id) state.proposalDetail = updated
    state.proposalNote = "已丢弃"
    state.proposalApplyState = ""
  } catch (error) {
    toast(`丢弃失败：${messageOf(error)}`)
  } finally {
    state.proposalBusy = false
    void refreshProposals()
    if (state.proposalDetailId === id && state.proposalDrawerOpen) void loadProposalDetail(id)
    syncProposalFoot()
  }
}

function openDrawer() {
  if (state.settingsOpen) closeSettingsDrawer()
  state.drawerOpen = true
  els.drawer.hidden = false
  els.drawerQuery.value = state.drawerQuery
  void refreshMemories()
  els.drawerQuery.focus()
}

function closeDrawer() {
  state.drawerOpen = false
  els.drawer.hidden = true
}

function setPanelOpen(open) {
  document.body.classList.toggle("panel-open", Boolean(open))
  syncRailToggle()
  if (!open) {
    if (state.drawerOpen) closeDrawer()
    if (state.settingsOpen) closeSettingsDrawer()
  }
}

const sideMenu = {
  containers: [],
  state: null,
}

function sideMenuNode(id) {
  for (const container of sideMenu.containers) {
    if (container.dataset.menu === id) return container
  }
  return null
}

function sideMenuParts(container) {
  return {
    trigger: container.querySelector("[data-menu-trigger]"),
    panel: container.querySelector("[data-menu-panel]"),
  }
}

function setSideMenuOpen(id, open) {
  const container = sideMenuNode(id)
  if (!container) return
  const parts = sideMenuParts(container)
  if (!parts.trigger || !parts.panel) return
  const hadFocus = parts.panel.contains(document.activeElement)
  parts.panel.hidden = !open
  parts.trigger.setAttribute("aria-expanded", open ? "true" : "false")
  container.classList.toggle("is-open", open)
  if (!open && hadFocus) parts.trigger.focus()
}

function sideMenuState() {
  if (sideMenu.state) return sideMenu.state
  sideMenu.state = createSideMenuState({
    onOpen: (id) => setSideMenuOpen(id, true),
    onClose: (id) => setSideMenuOpen(id, false),
  })
  return sideMenu.state
}

function sideMenuFocusPanel(id) {
  const container = sideMenuNode(id)
  if (!container) return
  const parts = sideMenuParts(container)
  if (!parts.panel || parts.panel.hidden) return
  const target = parts.panel.querySelector("button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])")
  if (target) target.focus()
  else parts.panel.focus()
}

function wireSideMenus() {
  sideMenu.containers = Array.from(document.querySelectorAll("[data-menu]"))
  for (const container of sideMenu.containers) {
    const id = String(container.dataset.menu || "")
    const parts = sideMenuParts(container)
    if (!id || !parts.trigger || !parts.panel) continue
    parts.trigger.addEventListener("click", () => sideMenuState().toggle(id))
    parts.trigger.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        event.preventDefault()
        sideMenuState().open(id)
        sideMenuFocusPanel(id)
        return
      }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowUp") return
      if (sideMenuState().openId() !== id) return
      event.preventDefault()
      sideMenuState().close()
    })
    parts.panel.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowUp") return
      event.preventDefault()
      sideMenuState().close()
      parts.trigger.focus()
    })
  }
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target && target.closest("[data-menu]")) return
    if (sideMenu.state) sideMenu.state.close()
  })
  if (typeof window.matchMedia === "function" && window.matchMedia("(min-width: 901px)").matches) {
    sideMenuState().open("focus")
  }
}

function isJobDrawerOpen() {
  const drawer = drawerEls()
  return Boolean(drawer.root && !drawer.root.hidden)
}

let escapedEvent = null

function closeInnermostLayer(event) {
  if (escapedEvent === event) return
  const menus = sideMenu.state
  const layer = nextEscapeTarget({
    sideMenu: Boolean(menus && menus.openId() !== null),
    jobDrawer: isJobDrawerOpen(),
    drawer: state.drawerOpen,
    proposalDrawer: state.proposalDrawerOpen,
    settingsDrawer: state.settingsOpen,
    panel: document.body.classList.contains("panel-open"),
  })
  if (layer === null) return
  escapedEvent = event
  if (event.cancelable) event.preventDefault()
  if (layer === "sideMenu") {
    menus.close()
    return
  }
  if (layer === "jobDrawer") {
    closeJobDrawer()
    return
  }
  if (layer === "drawer") {
    closeDrawer()
    return
  }
  if (layer === "proposalDrawer") {
    closeProposalDrawer()
    return
  }
  if (layer === "settingsDrawer") {
    closeSettingsDrawer()
    return
  }
  setPanelOpen(false)
}

function togglePanel() {
  setPanelOpen(!document.body.classList.contains("panel-open"))
}

const RAIL_KEY = "ctrl-rail"
const RAIL_HIDDEN = "hidden"

const railBreakpoint = window.matchMedia(`(max-width: ${NARROW_BREAKPOINT_PX}px)`)

function railHidden() {
  return document.documentElement.getAttribute("data-rail") === RAIL_HIDDEN
}

function railExpanded() {
  if (railBreakpoint.matches) return document.body.classList.contains("panel-open")
  return !railHidden()
}

function syncRailToggle() {
  const expanded = railExpanded()
  els.panelToggle.setAttribute("aria-expanded", expanded ? "true" : "false")
  els.panelToggle.title = railBreakpoint.matches ? "导航" : expanded ? "收起侧栏" : "展开侧栏"
}

function setRailHidden(hidden) {
  const root = document.documentElement
  if (hidden) root.setAttribute("data-rail", RAIL_HIDDEN)
  else root.removeAttribute("data-rail")
  try {
    if (hidden) window.localStorage.setItem(RAIL_KEY, RAIL_HIDDEN)
    else window.localStorage.removeItem(RAIL_KEY)
  } catch {}
  syncRailToggle()
}

function toggleRail() {
  setRailHidden(!railHidden())
}

railBreakpoint.addEventListener("change", () => {
  syncRailToggle()
})

document.addEventListener("keydown", (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
  if (event.key !== "b" && event.key !== "B") return
  if (railBreakpoint.matches) return
  event.preventDefault()
  toggleRail()
})

syncRailToggle()

function autosize() {
  const input = els.input
  input.style.height = "auto"
  const next = Math.min(input.scrollHeight || 0, MAX_INPUT_HEIGHT)
  input.style.height = `${next}px`
  input.style.overflowY = (input.scrollHeight || 0) > MAX_INPUT_HEIGHT ? "auto" : "hidden"
}

const narrowViewport = window.matchMedia("(max-width: 620px)")

narrowViewport.addEventListener("change", () => {
  updateComposer()
})

function updateComposer() {
  const running = Boolean(state.turn && state.turn.running)
  const label = running ? "排队" : "发送"
  if (els.sendLabel) els.sendLabel.textContent = label
  else els.send.textContent = label
  els.send.disabled = state.sending
  els.send.title = running ? "排队，这一轮结束就发出" : "发送（Enter）"
  els.input.placeholder = running ? "它在跑，说的下一句会排队…" : "输入消息…"
  els.hint.textContent = "Enter 发送 · Shift+Enter 换行 · 粘图/拖图/选图"
  if (els.queueBar) renderQueue()
}

function insertSnippet(snippet) {
  const input = els.input
  const start = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length
  const end = typeof input.selectionEnd === "number" ? input.selectionEnd : start
  const head = input.value.slice(0, start)
  const tail = input.value.slice(end)
  const lead = head === "" || /[ \t\n]$/.test(head) ? "" : " "
  const trail = tail === "" || /^[ \t\n]/.test(tail) ? "" : " "
  input.value = `${head}${lead}${snippet}${trail}${tail}`
  const caret = head.length + lead.length + snippet.length
  if (typeof input.setSelectionRange === "function") input.setSelectionRange(caret, caret)
  autosize()
  input.focus()
}

async function uploadImage(file) {
  const response = await fetch(UPLOAD_API, {
    method: "POST",
    headers: { "content-type": String(file.type || "") },
    body: file,
  })
  const raw = await response.text()
  let data = null
  if (raw) {
    try {
      data = JSON.parse(raw)
    } catch {
      data = null
    }
  }
  if (!response.ok) {
    const message = data && typeof data.error === "string" ? data.error : `HTTP ${response.status}`
    const error = new Error(message)
    error.status = response.status
    throw error
  }
  if (!data || typeof data.path !== "string") throw new Error("上传没有返回路径")
  return data
}

async function attachFiles(list) {
  const files = Array.from(list || []).filter((file) => file && isImageType(file.type))
  if (files.length === 0) {
    toast("只支持 PNG / JPEG / WebP 图片")
    return
  }
  for (const file of files) {
    if (Number(file.size) > IMAGE_MAX_BYTES) {
      toast(`${file.name || "图片"} 超过 5 MB`)
      continue
    }
    try {
      const saved = await uploadImage(file)
      insertSnippet(`[image:${saved.path}]`)
    } catch (error) {
      toast(`上传失败：${messageOf(error)}`)
    }
  }
}

function pastedImages(data) {
  const files = []
  if (!data) return files
  if (data.files && data.files.length) {
    for (const file of data.files) files.push(file)
    return files
  }
  if (data.items) {
    for (const item of data.items) {
      if (item && item.kind === "file" && String(item.type || "").startsWith("image/")) {
        const file = item.getAsFile ? item.getAsFile() : null
        if (file) files.push(file)
      }
    }
  }
  return files
}

function droppedImages(event) {
  const data = event.dataTransfer
  const files = []
  if (!data || !data.files) return files
  for (const file of data.files) {
    if (file && isImageType(file.type)) files.push(file)
  }
  return files
}

async function sendMessage(queued) {
  const fromInput = typeof queued !== "string"
  const text = fromInput ? els.input.value.trim() : queued.trim()
  if (!text || state.sending) return
  if (state.turn && state.turn.running) {
    if (!fromInput) return
    enqueueMessage(text)
    els.input.value = ""
    autosize()
    updateComposer()
    return
  }
  state.sending = true
  updateComposer()
  state.stickToBottom = true
  const optimistic = insertOptimisticUser(text)
  try {
    await api("/messages", { method: "POST", body: { text } })
    if (fromInput && els.input.value.trim() === text) {
      els.input.value = ""
      autosize()
    }
    state.turn = { running: true, startedAt: new Date().toISOString() }
    state.optimisticUntil = Date.now() + 1500
    state.stickToBottom = true
    scheduleStickToBottom()
    syncRunPanel()
    updateComposer()
    updateHead()
    schedulePoll(0)
  } catch (error) {
    dropOptimisticUser(optimistic)
    if (error && error.status === 409) {
      enqueueMessage(text)
      if (fromInput && els.input.value.trim() === text) {
        els.input.value = ""
        autosize()
      }
      state.turn = normalizeTurn({ ...(state.turn || {}), running: true })
      state.optimisticUntil = Date.now() + 1500
      syncRunPanel()
      updateComposer()
      schedulePoll(POLL_RUNNING_MS)
    } else {
      toast(`发送失败：${messageOf(error)}`)
    }
  } finally {
    state.sending = false
    updateComposer()
  }
}

async function abortTurn() {
  const data = await api("/abort", { method: "POST", body: {} })
  return Boolean(data && data.aborted)
}

function jobStopPath(id) {
  return `/jobs/${encodeURIComponent(id)}/stop`
}

async function stopRunningJob(id) {
  if (!id) return false
  const data = await apiRoot(jobStopPath(id), { method: "POST", body: {} })
  if (data && data.stopped) toast(`已停掉 worker ${id}`)
  return Boolean(data && data.stopped)
}

async function stopWorker(id) {
  if (!id) return
  try {
    await stopRunningJob(id)
    schedulePoll(0)
  } catch (error) {
    toast(`停止失败：${messageOf(error)}`)
  }
}

async function stopWork() {
  if (state.aborting) return
  if (!(state.turn && state.turn.running)) {
    toast("现在没有正在跑的一轮")
    return
  }
  state.aborting = true
  updateComposer()
  try {
    const stoppedTurn = await abortTurn()
    if (!stoppedTurn) toast("现在没有正在跑的一轮")
    schedulePoll(0)
  } catch (error) {
    toast(`停止失败：${messageOf(error)}`)
    schedulePoll(POLL_RUNNING_MS)
  } finally {
    state.aborting = false
    updateComposer()
  }
}

async function loadTail({ scroll = true } = {}) {
  try {
    const data = await api(`/events?tail=${TAIL}&view=conversation`)
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    const events = Array.isArray(data && data.events) ? data.events : []
    appendEvents(events)
    if (scroll && state.stickToBottom) scrollToBottom()
  } catch (error) {
    toast(`历史加载失败：${messageOf(error)}`)
  }
  if (state.oldest === null) state.since = Math.max(state.since, state.eventCount)
}

async function loadEarlier() {
  if (state.loadingEarlier || state.oldest === null || state.oldest <= 0) return
  const before = state.oldest
  state.loadingEarlier = true
  updateLoadEarlier()
  const offset = els.timeline.scrollHeight - els.timeline.scrollTop
  try {
    const data = await api(`/events?before=${before}&tail=${TAIL}&view=conversation`)
    const events = Array.isArray(data && data.events) ? data.events : []
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    if (!events.length) state.exhausted = true
    else prependEvents(events)
    if (state.oldest === null || state.oldest >= before) state.exhausted = true
    els.timeline.scrollTop = els.timeline.scrollHeight - offset
  } catch (error) {
    toast(`加载更早失败：${messageOf(error)}`)
  } finally {
    state.loadingEarlier = false
    updateLoadEarlier()
    updateHead()
  }
}

let pollTimer = 0
let polling = false
let surfacedTurnError = ""

let streamClient = null

const STREAM_SAFETY_MS = 15_000

function streamLive() {
  return state.streamLive === true
}

function applyStreamDelta(data) {
  if (!data || typeof data.text !== "string") return
  const base = state.turn && typeof state.turn === "object" ? state.turn : {}
  const reset = data.reset === true
  if (data.kind === "thinking") {
    const prior = reset ? "" : typeof base.thinking === "string" ? base.thinking : ""
    state.turn = { ...base, running: true, thinking: prior + data.text }
  } else {
    const prior = reset ? "" : typeof base.partial === "string" ? base.partial : ""
    state.turn = { ...base, running: true, partial: prior + data.text }
  }
  syncPartial()
  updateHead()
  updateComposer()
}

function applyStreamTurn(data) {
  const turn = data && typeof data.turn === "object" && data.turn ? data.turn : null
  if (!turn) return
  const wasRunning = Boolean(state.turn && state.turn.running)
  applyTurn(turn)
  syncPartial()
  updateHead()
  updateComposer()
  if (wasRunning && !(state.turn && state.turn.running)) flushQueue()
}

function streamPayload(frame) {
  const parsed = frame ? frame.data : null
  if (!parsed || typeof parsed !== "object") return parsed
  if (parsed.topic !== frame.topic) return parsed
  return Object.prototype.hasOwnProperty.call(parsed, "data") ? parsed.data : parsed
}

function applyStreamFrame(frame) {
  if (!frame || typeof frame.topic !== "string") return
  if (!STREAM_TOPICS.includes(frame.topic)) return
  const payload = streamPayload(frame)
  if (frame.topic === "turn.delta") {
    applyStreamDelta(payload)
    return
  }
  if (frame.topic === "turn.state") {
    applyStreamTurn(payload)
    schedulePoll(POLL_CATCHUP_MS, true)
    return
  }
  schedulePoll(POLL_CATCHUP_MS, true)
}

function setStreamLive(live) {
  const next = live === true
  const changed = streamLive() !== next
  state.streamLive = next
  if (!changed) return
  setConnected(next || state.errors === 0)
  schedulePoll(next ? POLL_IDLE_MS : POLL_RUNNING_MS)
}

let streamTried = false

function startStream() {
  if (streamClient) return streamClient
  if (streamTried) return null
  streamTried = true
  if (typeof window === "undefined" || typeof window.EventSource !== "function") {
    state.streamLive = false
    return null
  }
  streamClient = new StreamClient({ onFrame: applyStreamFrame, onState: setStreamLive })
  streamClient.open()
  document.addEventListener("visibilitychange", syncStreamVisibility)
  return streamClient
}

function stopStream() {
  if (streamClient) streamClient.close()
  streamClient = null
  state.streamLive = false
}

function syncStreamVisibility() {
  if (!streamClient) return
  if (document.visibilityState === "hidden") {
    streamClient.suspend()
    return
  }
  streamClient.resume()
  schedulePoll(POLL_CATCHUP_MS, true)
}

function trimTimeline(limit = TIMELINE_WINDOW) {
  const outcome = pruneTimeline(state, limit)
  if (!outcome.removed.length) return outcome
  for (const record of outcome.removed) {
    const node = record && record.el
    if (node && node.parentNode) node.remove()
  }
  while (els.rows.firstElementChild && els.rows.firstElementChild.classList.contains("sep")) {
    els.rows.firstElementChild.remove()
  }
  const first = state.rows[0]
  if (first && first.date instanceof Date) {
    els.rows.insertBefore(separator(first.date, first.day), els.rows.firstElementChild)
  }
  invalidatePillAnchor()
  updateLoadEarlier()
  return outcome
}

function schedulePoll(delay, urgent = false) {
  window.clearTimeout(pollTimer)
  const wait = streamLive() && !urgent ? Math.max(delay, STREAM_SAFETY_MS) : delay
  pollTimer = window.setTimeout(() => {
    void pollOnce()
  }, Math.max(0, wait))
}

async function pollOnce() {
  if (polling) return
  if (state.auth.locked) return
  polling = true
  const since = state.since
  const wasRunning = Boolean(state.turn && state.turn.running)
  let next = POLL_IDLE_MS
  try {
    const [data, jobsData, proposalsData, devModeData, autonomyData] = await Promise.all([
      api(`/events?since=${since}&view=conversation`),
      request(JOBS_API).catch(() => null),
      request(PROPOSALS_API).catch(() => null),
      request(DEV_MODE_API).catch(() => null),
      request(AUTONOMY_API).catch(() => null),
    ])
    state.errors = 0
    setConnected(true)
    startStream()

    if (data && data.turn !== undefined) applyTurn(data.turn)
    const events = Array.isArray(data && data.events) ? data.events : []
    if (events.length) {
      appendEvents(events)
      trimTimeline()
      if (state.stickToBottom) scheduleStickToBottom()
    }
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total, state.since)

    applyJobs(jobsData)

    applyDevMode(devModeData)

    applyAutonomy(autonomyData)

    if (proposalsData) applyProposals(proposalsData)
    else noteProposalsFailure()

    refreshPanel()

    const running = Boolean(state.turn && state.turn.running)
    const turnError = state.turn && typeof state.turn.error === "string" ? state.turn.error : ""
    if (turnError && turnError !== surfacedTurnError) {
      surfacedTurnError = turnError
      toast(`这一轮出错：${turnError}`)
    }
    const busy = running || state.workerCount > 0
    next = events.length >= 200 ? POLL_CATCHUP_MS : busy ? POLL_RUNNING_MS : POLL_IDLE_MS
    if (wasRunning && !running) {
      revealFlush()
      flushQueue()
      void refreshHead()
    }

    updateHead()
    updateEmpty()
    updateLoadEarlier()
    syncRunPanel()
    updateComposer()
  } catch {
    state.errors += 1
    setConnected(false)
    next = Math.min(1000 * state.errors, 6000)
  } finally {
    polling = false
    schedulePoll(next)
  }
}

async function refreshHead() {
  try {
    const [data] = await Promise.all([api(""), refreshJobs()])
    applyAgent(data)
    lastAgentSnapshot = Date.now()
    setConnected(true)
    renderDream()
    updateHead()
    updateEmpty()
    updateComposer()
  } catch {
  }
}

async function tryLoadAgent() {
  try {
    const data = await api("")
    applyAgent(data)
    lastAgentSnapshot = Date.now()
    setConnected(true)
    state.loaded = true
    updateHead()
    void refreshQuestions()
    await Promise.all([state.eventCount > 0 ? loadTail({ scroll: false }) : null, refreshJobs(), refreshDevMode()])
    if (state.stickToBottom) scrollToBottom()
    await refreshProposals()
    void refreshFocus()
    renderDream()
    updateHead()
    updateEmpty()
    updateLoadEarlier()
    syncRunPanel()
    updateComposer()
    scheduleStickToBottom()
    return true
  } catch {
    setConnected(false)
    return false
  }
}

function submitComposer(event) {
  event.preventDefault()
  void sendMessage()
}

function composerKey(event) {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
  if (event.metaKey || event.ctrlKey || event.altKey) return
  event.preventDefault()
  void sendMessage()
}

function bind() {
  watchTimelineGrowth()

  wireSideMenus()

  els.devModeToggle.addEventListener("click", () => {
    void toggleDevMode()
  })

  renderAutonomy()
  renderAuth()

  els.composer.addEventListener("submit", submitComposer)

  els.stopButton.addEventListener("click", () => {
    stopFromComposer()
  })

  els.queueCancel.addEventListener("click", () => {
    restoreQueued()
  })

  els.input.addEventListener("input", autosize)

  els.input.addEventListener("paste", (event) => {
    const images = pastedImages(event.clipboardData).filter((file) => isImageType(file.type))
    if (images.length === 0) return
    event.preventDefault()
    void attachFiles(images)
  })

  els.attach.addEventListener("click", () => {
    els.file.value = ""
    els.file.click()
  })

  els.file.addEventListener("change", () => {
    void attachFiles(els.file.files)
  })

  els.composer.addEventListener("dragover", (event) => {
    event.preventDefault()
    els.composer.classList.add("is-dragging")
  })

  els.composer.addEventListener("dragleave", () => {
    els.composer.classList.remove("is-dragging")
  })

  els.composer.addEventListener("drop", (event) => {
    els.composer.classList.remove("is-dragging")
    const data = event.dataTransfer
    const carriesFiles = Boolean(data && Array.from(data.types || []).includes("Files"))
    if (!carriesFiles) return
    event.preventDefault()
    const images = droppedImages(event)
    if (images.length === 0) {
      toast("只支持 PNG / JPEG / WebP 图片")
      return
    }
    void attachFiles(images)
  })
  els.input.addEventListener("keydown", composerKey)

  els.loadBtn.addEventListener("click", () => {
    void loadEarlier()
  })

  els.sideClose.addEventListener("click", () => {
    setPanelOpen(false)
  })

  els.panelToggle.addEventListener("click", () => {
    if (railBreakpoint.matches) togglePanel()
    else toggleRail()
  })

  els.panelBackdrop.addEventListener("click", () => {
    setPanelOpen(false)
  })

  els.focusForm.addEventListener("submit", submitFocusForm)
  els.focusInput.addEventListener("keydown", noteFocusComposition)
  els.focusInput.addEventListener("keyup", focusFieldKey)

  const activateFocus = (target) => {
    if (target.closest("[data-job-id]")) return
    if (target.closest(".focus-jobs")) return
    const row = target.closest("li.focus-item")
    if (!row || !row.dataset.id) return
    const selection = window.getSelection ? String(window.getSelection() || "") : ""
    if (selection) return
    void cycleFocus(row.dataset.id)
  }

  els.focusList.addEventListener("click", (event) => {
    if (event.target instanceof Element) activateFocus(event.target)
  })

  els.focusList.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return
    if (!(event.target instanceof Element)) return
    event.preventDefault()
    activateFocus(event.target)
  })

  els.workerList.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    if (!target.closest("button.worker-stop")) return
    const row = target.closest("li.worker-item")
    if (!row || !row.dataset.id) return
    void stopWorker(row.dataset.id)
  })

  els.memoryBtn.addEventListener("click", () => {
    openDrawer()
  })

  els.drawerClose.addEventListener("click", () => {
    closeDrawer()
  })

  els.drawer.addEventListener("click", (event) => {
    if (event.target === els.drawer) closeDrawer()
  })

  els.drawerForm.addEventListener("submit", (event) => {
    event.preventDefault()
    state.drawerQuery = els.drawerQuery.value
    void refreshMemories()
  })

  els.drawerAll.addEventListener("change", () => {
    state.drawerAll = els.drawerAll.checked
    void refreshMemories()
  })

  let searchTimer = 0
  els.drawerQuery.addEventListener("input", () => {
    window.clearTimeout(searchTimer)
    searchTimer = window.setTimeout(() => {
      searchTimer = 0
      state.drawerQuery = els.drawerQuery.value
      void refreshMemories()
    }, MEMORY_SEARCH_MS)
  })

  els.memoryList.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    if (!target.closest("button.memory-del")) return
    const row = target.closest("li.memory-item")
    if (!row || !row.dataset.id) return
    void deleteMemory(row.dataset.id)
  })

  const openProposalFrom = (target) => {
    if (!(target instanceof Element)) return
    const row = target.closest("li.proposal-item")
    if (!row || !row.dataset.id) return
    const selection = window.getSelection ? String(window.getSelection() || "") : ""
    if (selection) return
    openProposalDrawer(row.dataset.id)
  }

  els.proposalList.addEventListener("click", (event) => {
    openProposalFrom(event.target)
  })

  els.proposalTimelineOpen?.addEventListener("click", () => {
    openTimelineDrawer()
  })

  els.proposalViewDetail?.addEventListener("click", () => {
    setProposalView("detail")
  })

  els.proposalViewTimeline?.addEventListener("click", () => {
    setProposalView("timeline")
  })

  els.autonomyToggle?.addEventListener("click", () => {
    void toggleAutonomy()
  })

  els.authForm?.addEventListener("submit", (event) => {
    void submitAuth(event)
  })

  els.proposalList.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return
    event.preventDefault()
    openProposalFrom(event.target)
  })

  els.proposalClose.addEventListener("click", () => {
    closeProposalDrawer()
  })

  els.proposalDrawer.addEventListener("click", (event) => {
    if (event.target === els.proposalDrawer) closeProposalDrawer()
  })

  els.proposalApply.addEventListener("click", () => {
    void applyProposal(state.proposalDetailId)
  })

  els.proposalDiscard.addEventListener("click", () => {
    void discardProposal(state.proposalDetailId)
  })

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return
    closeInnermostLayer(event)
  })

  document.addEventListener("keydown", (event) => {
    if (event.key !== "End") return
    const target = event.target instanceof Element ? event.target : null
    const editing = Boolean(target && target.closest("input, textarea, [contenteditable]"))
    if (editing && !event.metaKey && !event.ctrlKey) return
    event.preventDefault()
    jumpToLatest()
  })

  els.timeline.addEventListener("scroll", noteTimelineScroll, { passive: true })

  els.jumpPill.addEventListener("click", jumpToLatest)

  els.rows.addEventListener("toggle", onRowToggle, true)

  els.rows.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const root = target.closest("div.tool.job")
    if (!root) return
    const card = cardOf.get(root)
    if (!card) return
    if (target.closest(".job-toggle")) {
      toggleJobTask(card)
      return
    }
    if (!target.closest(".job-task") || !card.taskOverflows) return
    if (root.dataset.open === "true") return
    const selection = window.getSelection ? String(window.getSelection() || "") : ""
    if (selection) return
    toggleJobTask(card, true)
  })

  window.addEventListener("resize", onViewportResize, { passive: true })
  watchViewportSize()

  for (const button of document.querySelectorAll(".prompt")) {
    button.addEventListener("click", () => {
      els.input.value = button.dataset.prompt || button.textContent || ""
      autosize()
      els.input.focus()
    })
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) revealStop()
    else revealResume()
    if (!document.hidden && state.loaded) schedulePoll(0)
  })

  window.addEventListener("focus", () => {
    if (state.loaded) schedulePoll(0)
  })

  watchSettingsMount()

  els.settingsToggle.addEventListener("click", () => {
    toggleSettingsDrawer()
  })

  els.updateInstall?.addEventListener("click", () => {
    void installUpdate()
  })

  els.settingsBack?.addEventListener("click", () => {
    closeSettingsDrawer()
  })

  els.settingsClose.addEventListener("click", () => {
    closeSettingsDrawer()
  })

  els.settingsDrawer.addEventListener("click", (event) => {
    if (event.target === els.settingsDrawer) closeSettingsDrawer()
  })
}

function readSetting(raw) {
  const setting = {
    key: String(raw && raw.key !== undefined ? raw.key : ""),
    group: String(raw && raw.group !== undefined ? raw.group : ""),
    block: String(raw && raw.block !== undefined ? raw.block : ""),
    tier: String(raw && raw.tier !== undefined ? raw.tier : "basic"),
    kind: String(raw && raw.kind !== undefined ? raw.kind : "string"),
    value: raw ? raw.value : undefined,
    fallback: raw ? raw.fallback : undefined,
    label: String(raw && raw.label !== undefined ? raw.label : ""),
    notes: String(raw && raw.notes !== undefined ? raw.notes : ""),
    overridden: Boolean(raw && raw.overridden === true),
    restartRequired: Boolean(raw && raw.restartRequired === true),
    valueUnknown: Boolean(raw && raw.valueUnknown === true),
  }
  if (raw && typeof raw.min === "number") setting.min = raw.min
  if (raw && typeof raw.max === "number") setting.max = raw.max
  if (raw && Array.isArray(raw.options)) setting.options = raw.options.map((option) => String(option))
  if (raw && typeof raw.unit === "string" && raw.unit !== "") setting.unit = raw.unit
  return setting
}

function settingOf(key) {
  return state.settings.find((setting) => setting.key === key) || null
}

function settingText(value) {
  if (value === null || value === undefined) return "—"
  return String(value)
}

function settingDraft(setting) {
  const raw = state.settingsDrafts[setting.key]
  return raw === undefined ? settingText(setting.value) : raw
}

function settingDirty(setting) {
  return settingDraft(setting) !== settingText(setting.value)
}

function settingAtFallback(setting) {
  return settingDraft(setting) === settingText(setting.fallback)
}

function settingBounds(setting) {
  const hasMin = typeof setting.min === "number"
  const hasMax = typeof setting.max === "number"
  if (hasMin && hasMax) return `${setting.min} – ${setting.max}`
  if (hasMin) return `≥ ${setting.min}`
  if (hasMax) return `≤ ${setting.max}`
  return ""
}

function settingPatch(setting, raw) {
  if (setting.kind !== "int") return raw
  if (String(raw).trim() === "") return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return null
  return Math.trunc(parsed)
}

const settingsAppliedHooks = []

function onSettingsApplied(hook) {
  settingsAppliedHooks.push(hook)
}

function notifySettingsApplied() {
  for (const hook of settingsAppliedHooks) hook(state.settings)
}

function applySettingsPayload(data) {
  if (data && Array.isArray(data.settings)) state.settings = data.settings.map(readSetting)
  if (data && Array.isArray(data.clamped)) state.settingsClamped = data.clamped
  notifySettingsApplied()
}

function settingsClampText(clamp) {
  const setting = settingOf(clamp.key)
  const name = setting && setting.label ? setting.label : String(clamp.key)
  return `${name} 超出范围，已调整为 ${clamp.applied}`
}

function renderSettingsFeedback() {
  if (!els.settingsError || !els.settingsClamped) return
  els.settingsError.hidden = state.settingsError === ""
  els.settingsError.textContent = state.settingsError
  els.settingsClamped.hidden = state.settingsClamped.length === 0
  els.settingsClamped.textContent = state.settingsClamped.map(settingsClampText).join("；")
}

const SETTING_NOTES_PHONE = "(max-width: 900px)"

let settingsNotesRows = []

function settingsNotesPhone() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia(SETTING_NOTES_PHONE).matches
}

function settingNotesClips(text) {
  const scroll = text.scrollHeight
  const client = text.clientHeight
  if (typeof scroll !== "number" || typeof client !== "number") return true
  if (scroll <= 0 || client <= 0) return true
  return scroll > client + 1
}

function settingsNotesFit() {
  const phone = settingsNotesPhone()
  for (const entry of settingsNotesRows) {
    if (phone && entry.mounted !== "notes") {
      entry.wrap.append(entry.toggle)
      entry.mounted = "notes"
    } else if (!phone && entry.mounted === "notes" && typeof entry.meta.insertBefore === "function") {
      entry.meta.insertBefore(entry.toggle, entry.meta.children[0] ?? null)
      entry.mounted = "meta"
    }
    entry.sync()
  }
}

function settingNotesEl(setting, toggle, meta) {
  const wrap = el("div", "setting-notes-wrap")
  const text = el("p", "setting-notes")
  const notes = String(setting.notes ?? "").trim()
  text.textContent = notes
  const sync = () => {
    const open = state.settingsNotesOpen[setting.key] === true
    if (settingsNotesPhone()) {
      wrap.hidden = notes === ""
      text.classList.toggle("is-open", open)
      toggle.hidden = notes === "" || !(open || settingNotesClips(text))
    } else {
      wrap.hidden = !open
      toggle.hidden = notes === ""
    }
    toggle.textContent = open ? "收起" : "详情"
    toggle.setAttribute("aria-expanded", open ? "true" : "false")
  }
  toggle.addEventListener("click", () => {
    state.settingsNotesOpen[setting.key] = state.settingsNotesOpen[setting.key] !== true
    sync()
  })
  wrap.append(text)
  settingsNotesRows.push({ wrap, text, toggle, meta, mounted: "meta", sync })
  sync()
  return wrap
}

function settingControlEl(setting, onChange) {
  const draft = settingDraft(setting)
  if (setting.kind === "enum" && Array.isArray(setting.options)) {
    const select = el("select", "setting-input setting-select")
    const options = setting.options.slice()
    if (draft !== "" && !options.includes(draft)) options.push(draft)
    for (const option of options) {
      const node = el("option")
      node.value = option
      node.textContent = option === draft && setting.valueUnknown === true ? `${option}（当前值已不可用）` : option
      select.append(node)
    }
    select.value = draft
    select.addEventListener("change", () => {
      state.settingsDrafts[setting.key] = select.value
      onChange()
    })
    return select
  }
  const input = el("input", "setting-input setting-number")
  input.type = setting.kind === "int" ? "number" : "text"
  if (setting.kind === "int") {
    if (typeof setting.min === "number") {
      input.min = String(setting.min)
      input.setAttribute("min", String(setting.min))
    }
    if (typeof setting.max === "number") {
      input.max = String(setting.max)
      input.setAttribute("max", String(setting.max))
    }
  }
  input.value = draft
  input.addEventListener("input", () => {
    state.settingsDrafts[setting.key] = input.value
    onChange()
  })
  return input
}

function settingRowEl(setting) {
  const row = el("div", "setting-row")
  row.dataset.key = setting.key
  row.dataset.block = setting.block
  row.dataset.tier = setting.tier

  const main = el("div", "setting-main")
  const head = el("div", "setting-head")
  head.append(el("span", "setting-label", setting.label))
  main.append(head)

  const save = el("button", "btn-setting-save", "保存")
  save.type = "button"

  const control = el("div", "setting-control")
  control.append(settingControlEl(setting, () => { syncActions() }))
  main.append(control)
  row.append(main)

  const bounds = settingBounds(setting)
  const more = el("button", "setting-more")
  more.type = "button"
  const meta = el("span", "setting-meta")
  meta.append(more)
  if (bounds !== "") meta.append(el("span", "setting-bounds", bounds))
  if (setting.unit) meta.append(el("span", "setting-unit", setting.unit))
  const fallback = el("span", "setting-default", `默认 ${settingText(setting.fallback)}`)
  meta.append(fallback)
  if (setting.restartRequired === true) meta.append(el("span", "setting-badge is-warn", "需重启"))
  if (setting.valueUnknown === true) meta.append(el("span", "setting-badge is-warn", "当前值已不可用"))
  if (setting.overridden === true) meta.append(el("span", "setting-badge", "已改"))

  const reset = el("button", "btn-setting-reset", "恢复默认")
  reset.type = "button"
  save.addEventListener("click", () => {
    void saveSetting(setting.key)
  })
  reset.addEventListener("click", () => {
    void resetSetting(setting.key)
  })

  function syncActions() {
    const dirty = settingDirty(setting)
    const atFallback = settingAtFallback(setting)
    save.hidden = !dirty
    reset.hidden = atFallback && !dirty
    reset.classList.toggle("is-idle", dirty && atFallback)
    fallback.hidden = atFallback
  }

  const bar = el("div", "setting-bar")
  bar.append(meta, save, reset)
  row.append(bar)

  row.append(settingNotesEl(setting, more, meta))
  syncActions()
  return row
}

let settingsAdvancedControl = null

function settingsAdvancedStored() {
  try {
    return window.localStorage.getItem(SETTINGS_ADVANCED_KEY) === "1"
  } catch {
    return false
  }
}

function settingsAdvancedSave(open) {
  try {
    if (open) window.localStorage.setItem(SETTINGS_ADVANCED_KEY, "1")
    else window.localStorage.removeItem(SETTINGS_ADVANCED_KEY)
  } catch {}
}

function settingsTierShown(tier) {
  return tier !== "advanced" || state.settingsAdvanced === true
}

const SETTINGS_FOLDS_KEY = "ctrl-settings-folds"

function settingsFoldedList() {
  const folds = state.settingsFolded
  return Array.isArray(folds) ? folds : []
}

function settingsFolded(blockId) {
  return settingsFoldedList().includes(blockId)
}

function settingsFoldsLoad() {
  try {
    const raw = window.localStorage.getItem(SETTINGS_FOLDS_KEY)
    state.settingsFolded = raw === null || raw === "" ? [] : raw.split(",")
  } catch {
    state.settingsFolded = []
  }
}

function settingsFoldsSave(folds) {
  try {
    if (folds.length === 0) window.localStorage.removeItem(SETTINGS_FOLDS_KEY)
    else window.localStorage.setItem(SETTINGS_FOLDS_KEY, folds.join(","))
  } catch {}
}

function settingsFoldToggle(blockId) {
  const folds = settingsFoldedList()
  const next = folds.includes(blockId) ? folds.filter((id) => id !== blockId) : [...folds, blockId]
  state.settingsFolded = next
  settingsFoldsSave(next)
  settingsApplyTier()
}

function settingsBlockOf(setting) {
  for (const block of SETTING_BLOCKS) {
    if (block.id === setting.block) return block
  }
  return SETTING_BLOCK_OTHER
}

function settingsAdvancedSync() {
  const button = settingsAdvancedControl
  if (button === null) return
  const open = state.settingsAdvanced === true
  button.textContent = `${settingsShownCount()} 项 · ${open ? "隐藏高级配置" : "显示高级配置"}`
  button.setAttribute("aria-pressed", open ? "true" : "false")
}

function settingsShownCount() {
  return state.settingsAdvanced === true ? state.settings.length : state.settings.filter((setting) => settingsTierShown(setting.tier)).length
}

function settingsAdvancedEl() {
  if (settingsAdvancedControl === null) {
    const button = el("button", "settings-advanced")
    button.type = "button"
    button.setAttribute("aria-controls", "settings-body")
    button.addEventListener("click", () => {
      state.settingsAdvanced = state.settingsAdvanced !== true
      settingsAdvancedSave(state.settingsAdvanced)
      settingsApplyTier()
    })
    settingsAdvancedControl = button
  }
  settingsAdvancedSync()
  return settingsAdvancedControl
}

function settingsApplyTier() {
  settingsAdvancedSync()
  const body = els.settingsBody
  if (!body) return
  for (const section of body.children) {
    if (section.dataset.block === undefined) continue
    const folded = settingsFolded(section.dataset.block)
    let allowed = 0
    for (const row of section.children) {
      const tier = row.dataset.tier
      if (tier === undefined) continue
      const open = settingsTierShown(tier)
      row.hidden = !open || folded
      if (open) allowed += 1
    }
    const title = section.children[0]
    const count = title === undefined ? undefined : [...title.children].find((node) => node.dataset.count === "1")
    if (count !== undefined) count.textContent = String(allowed)
    const toggle = title === undefined ? undefined : [...title.children].find((node) => node.dataset.toggle === "1")
    if (toggle !== undefined) {
      toggle.textContent = folded ? "展开" : "收起"
      toggle.setAttribute("aria-expanded", folded ? "false" : "true")
    }
    section.hidden = allowed === 0
  }
  settingsNotesFit()
}

function renderSettings() {
  renderSettingsFeedback()
  const body = els.settingsBody
  if (!body) return
  const tools = els.settingsTools ?? body
  settingsNotesRows = []
  body.replaceChildren()
  tools.replaceChildren(settingsAdvancedEl())
  for (const block of [...SETTING_BLOCKS, SETTING_BLOCK_OTHER]) {
    const items = state.settings.filter((setting) => settingsBlockOf(setting).id === block.id)
    if (items.length === 0) continue
    const section = el("section", "settings-group")
    section.dataset.block = block.id
    const title = el("h3", "settings-group-title")
    title.append(el("span", "settings-group-name", block.label))
    const count = el("span", "settings-group-count", String(items.length))
    count.dataset.count = "1"
    title.append(count)
    const fold = el("button", "settings-group-fold")
    fold.type = "button"
    fold.dataset.toggle = "1"
    fold.addEventListener("click", () => {
      settingsFoldToggle(block.id)
    })
    title.append(fold)
    section.append(title)
    for (const setting of items) section.append(settingRowEl(setting))
    body.append(section)
  }
  if (state.settingsLoaded && state.settings.length === 0) body.append(el("p", "panel-empty", "没有可调的设置。"))
  settingsApplyTier()
}

async function loadSettings() {
  try {
    applySettingsPayload(await request(SETTINGS_API))
    state.settingsLoaded = true
  } catch (error) {
    state.settingsError = `设置拉不到：${messageOf(error)}`
  }
  renderSettings()
}

async function saveSetting(key) {
  const setting = settingOf(key)
  if (!setting || state.settingsBusy) return
  const value = settingPatch(setting, settingDraft(setting))
  state.settingsError = ""
  state.settingsClamped = []
  if (value === null) {
    state.settingsError = "请输入数字"
    renderSettingsFeedback()
    return
  }
  state.settingsBusy = true
  renderSettingsFeedback()
  try {
    applySettingsPayload(await request(SETTINGS_API, { method: "POST", body: { values: { [key]: value } } }))
    delete state.settingsDrafts[key]
  } catch (error) {
    state.settingsError = error && error.status === 400 ? messageOf(error) : "保存失败，请重试"
    applySettingsPayload(error ? error.data : undefined)
  } finally {
    state.settingsBusy = false
  }
  renderSettings()
}

async function resetSetting(key) {
  const setting = settingOf(key)
  if (!setting || state.settingsBusy) return
  state.settingsBusy = true
  state.settingsError = ""
  state.settingsClamped = []
  renderSettingsFeedback()
  try {
    const data = await request(`${SETTINGS_API}?key=${encodeURIComponent(key)}`, { method: "DELETE" })
    const list = data && Array.isArray(data.settings) ? data.settings.map(readSetting) : []
    const replaced = new Map(list.map((item) => [item.key, item]))
    state.settings = state.settings.map((item) => replaced.get(item.key) || item)
    delete state.settingsDrafts[key]
    notifySettingsApplied()
  } catch (error) {
    state.settingsError = error && error.status === 400 ? messageOf(error) : "恢复失败，请重试"
  } finally {
    state.settingsBusy = false
  }
  renderSettings()
}

let settingsInlineMedia = null

function settingsInlineQuery() {
  if (settingsInlineMedia === null && typeof window.matchMedia === "function") {
    settingsInlineMedia = window.matchMedia(`(max-width: ${NARROW_BREAKPOINT_PX}px)`)
  }
  return settingsInlineMedia
}

function settingsInline() {
  const query = settingsInlineQuery()
  return query !== null && query.matches === true
}

function settingsA11y(inline) {
  const drawer = els.settingsDrawer
  if (drawer) {
    if (inline) {
      drawer.removeAttribute("role")
      drawer.removeAttribute("aria-modal")
    } else {
      drawer.setAttribute("role", "dialog")
      drawer.setAttribute("aria-modal", "true")
    }
  }
  if (els.settingsToggle) els.settingsToggle.setAttribute("aria-controls", inline ? "settings-panel" : "settings-drawer")
}

function settingsViewMark(inline) {
  const aside = els.aside
  if (!aside) return
  if (inline && state.settingsOpen === true) aside.setAttribute("data-view", "settings")
  else aside.removeAttribute("data-view")
}

function settingsMount() {
  const panel = els.settingsPanel
  if (!panel) return
  const inline = settingsInline()
  const host = inline ? els.asideScroll : els.settingsSlot
  if (host && panel.parentElement !== host) host.appendChild(panel)
  settingsA11y(inline)
  const expanded = state.settingsOpen === true ? "true" : "false"
  panel.hidden = inline && state.settingsOpen !== true
  if (els.settingsDrawer) els.settingsDrawer.hidden = inline || state.settingsOpen !== true
  if (els.settingsToggle) els.settingsToggle.setAttribute("aria-expanded", expanded)
  settingsViewMark(inline)
}

function settingsBreakpoint() {
  if (state.settingsOpen) closeSettingsDrawer()
  settingsMount()
}

function watchSettingsMount() {
  const query = settingsInlineQuery()
  if (query === null) return
  settingsMount()
  if (typeof query.addEventListener === "function") query.addEventListener("change", settingsBreakpoint)
}

function settingsReveal() {
  const panel = els.settingsPanel
  const scroll = els.asideScroll
  if (!panel || !scroll) return
  const top = panel.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
  scroll.scrollTop = top > 0 ? top : 0
}

function openSettingsDrawer() {
  if (state.drawerOpen) closeDrawer()
  if (state.proposalDrawerOpen) closeProposalDrawer()
  state.settingsOpen = true
  state.settingsDrafts = {}
  state.settingsError = ""
  state.settingsClamped = []
  state.settingsAdvanced = settingsAdvancedStored()
  settingsFoldsLoad()
  if (settingsInline()) {
    if (els.settingsPanel) els.settingsPanel.hidden = false
    els.settingsToggle.setAttribute("aria-expanded", "true")
    settingsViewMark(true)
    settingsReveal()
  } else {
    els.settingsDrawer.hidden = false
    els.settingsToggle.setAttribute("aria-expanded", "true")
  }
  renderSettings()
  void loadSettings()
}

function closeSettingsDrawer() {
  state.settingsOpen = false
  state.settingsDrafts = {}
  state.settingsError = ""
  state.settingsClamped = []
  els.settingsDrawer.hidden = true
  if (els.settingsPanel) els.settingsPanel.hidden = settingsInline()
  if (els.settingsToggle) els.settingsToggle.setAttribute("aria-expanded", "false")
  settingsViewMark(false)
}

function toggleSettingsDrawer() {
  if (state.settingsOpen) closeSettingsDrawer()
  else openSettingsDrawer()
}

const BOOT_REVEAL_FALLBACK_MS = 3000

function revealTimeline() {
  if (!els.timeline) return
  clearBootSkeleton()
  els.timeline.classList.remove("is-booting")
}

async function boot() {
  const iconHosts =
    typeof document !== "undefined" && typeof document.querySelectorAll === "function"
      ? document.querySelectorAll("[data-icon]")
      : []
  for (const host of iconHosts) {
    const iconName = host.getAttribute("data-icon")
    if (!iconName) continue
    host.outerHTML = iconMarkup(iconName)
  }
  bind()
  mountBootSkeleton()
  window.setTimeout(revealTimeline, BOOT_REVEAL_FALLBACK_MS)
  autosize()
  renderFocus()
  renderWorkers([])
  renderProposals()
  renderDream()
  renderAutonomy()
  updateHead()
  updateEmpty()
  updateLoadEarlier()
  updateComposer()

  await refreshAuth()
  if (state.auth.locked) {
    booting = false
    if (state.stickToBottom) scrollToBottom()
    revealTimeline()
    renderAuth()
    return
  }

  void loadSettings()
  void loadUpdateStatus()

  let attempt = 0
  while (!state.loaded) {
    attempt += 1
    const ok = await tryLoadAgent()
    if (ok) break
    if (attempt === 1) toast("连不上 ctrl，正在重试…")
    await sleep(Math.min(1200 * attempt, 8000))
  }

  booting = false
  if (state.stickToBottom) scrollToBottom()
  revealTimeline()
  revealSealBoot()
  schedulePoll(state.turn && state.turn.running ? POLL_RUNNING_MS : POLL_IDLE_MS)
}

void boot()

const UPDATE_API = "/api/update"

function renderUpdateStatus(status) {
  const row = els.updateRow
  const line = els.updateLine
  const button = els.updateInstall
  if (!row || !line || !button) return
  if (!status || typeof status.current !== "string") {
    row.hidden = true
    return
  }
  row.hidden = false
  if (status.error && !status.latest) {
    line.textContent = `当前 ${status.current}，更新查不到`
    button.hidden = true
    return
  }
  if (status.updateAvailable && status.latest) {
    line.textContent = status.installed
      ? `当前 ${status.current}，可更新到 ${status.latest}`
      : `当前 ${status.current}，${status.latest} 已发布（开发目录不在这里安装）`
    button.hidden = status.installed !== true
    button.disabled = false
    button.textContent = "安装更新"
    return
  }
  line.textContent = `当前 ${status.current}`
  button.hidden = true
}

async function loadUpdateStatus() {
  try {
    renderUpdateStatus(await request(UPDATE_API))
  } catch {
    renderUpdateStatus(null)
  }
}

async function installUpdate() {
  const button = els.updateInstall
  if (!button || button.disabled) return
  button.disabled = true
  button.textContent = "正在安装…"
  try {
    const applied = await request(UPDATE_API, { method: "POST", body: { confirm: true } })
    if (els.updateLine) els.updateLine.textContent = `已切到 ${applied.to}，正在重启`
    toast(`已更新到 ${applied.to}`)
  } catch (error) {
    button.disabled = false
    button.textContent = "安装更新"
    toast(error instanceof Error ? error.message : "安装失败")
  }
}

const JOB_DRAWER_API = "/api/jobs/"

let drawerJobId = ""
let drawerTimer = 0
let drawerReturn = null

function drawerEls() {
  return {
    root: document.getElementById("job-drawer"),
    backdrop: document.getElementById("job-drawer-backdrop"),
    close: document.getElementById("job-drawer-close"),
    title: document.getElementById("job-drawer-title"),
    badge: document.getElementById("job-drawer-badge"),
    task: document.getElementById("job-drawer-task"),
    meta: document.getElementById("job-drawer-meta"),
    lines: document.getElementById("job-drawer-lines"),
    hint: document.getElementById("job-drawer-hint"),
    focus: document.getElementById("job-drawer-focus"),
    log: document.getElementById("job-drawer-log"),
  }
}

function closeJobDrawer() {
  drawerJobId = ""
  drawerReturn = null
  window.clearTimeout(drawerTimer)
  drawerTimer = 0
  const els = drawerEls()
  if (els.root) els.root.hidden = true
}

function showDrawerFocus(els, returnTo) {
  if (!els.focus) return
  if (!returnTo || returnTo.kind !== "focus" || !returnTo.id) {
    els.focus.hidden = true
    els.focus.textContent = ""
    els.focus.dataset.id = ""
    return
  }
  els.focus.hidden = false
  els.focus.dataset.id = returnTo.id
  els.focus.textContent = `属于 focus ${returnTo.id}`
}

function backToFocus() {
  const drawer = drawerEls()
  const focusId = drawer.focus ? String(drawer.focus.dataset.id || "") : ""
  closeJobDrawer()
  setPanelOpen(true)
  refreshFocus()
  if (!focusId) return
  const row = els.focusList.querySelector(`li.focus-item[data-id="${focusId}"]`)
  if (!row) return
  row.scrollIntoView({ block: "nearest" })
  row.focus()
}

function fillJobDrawer(els, detail) {
  const job = detail.job || {}
  els.title.textContent = job.id || drawerJobId
  showDrawerFocus(els, drawerReturn)
  const state = job.state || ""
  els.badge.textContent = job.code === undefined || job.code === null ? state : state + " " + job.code
  els.badge.dataset.state = state
  els.task.textContent = job.task || ""
  els.meta.textContent = ""
  const rows = [
    ["状态", state],
    ["排队", queueWaitLabel(job)],
    ["耗时", job.elapsedMs ? Math.round(job.elapsedMs / 1000) + "s" : "—"],
    ["开始", job.startedAt ? new Date(job.startedAt).toLocaleString() : "—"],
    ["退出码", job.code === undefined || job.code === null ? "—" : String(job.code)],
  ]
  for (const [key, value] of rows) {
    const dt = el("dt", "", key)
    const dd = el("dd", "", value)
    els.meta.append(dt, dd)
  }
  els.lines.textContent = detail.lines ? "日志 " + detail.lines + " 行" : "日志"
  els.hint.textContent = detail.truncated ? "只显示末尾，完整日志在 job 目录" : ""
  const log = String(detail.log || "")
  const stick = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 24
  els.log.textContent = log === "" ? "(还没有输出)" : log
  if (stick) els.log.scrollTop = els.log.scrollHeight
}

async function refreshJobDrawer() {
  if (drawerJobId === "") return
  const els = drawerEls()
  try {
    const detail = await request(JOB_DRAWER_API + encodeURIComponent(drawerJobId))
    if (drawerJobId === "") return
    fillJobDrawer(els, detail)
    const state = detail.job && detail.job.state
    window.clearTimeout(drawerTimer)
    drawerTimer = state === "running" ? window.setTimeout(() => void refreshJobDrawer(), 2000) : 0
  } catch {
    els.log.textContent = "读不到这个 job 的日志"
  }
}

function openJobDrawer(id, returnTo) {
  const jobId = String(id || "").trim()
  if (jobId === "") return
  drawerJobId = jobId
  drawerReturn = returnTo && returnTo.kind === "focus" && returnTo.id ? { kind: "focus", id: String(returnTo.id) } : null
  const els = drawerEls()
  if (!els.root) return
  els.root.hidden = false
  els.log.replaceChildren(logSkeleton("读取中…"))
  showDrawerFocus(els, drawerReturn)
  void refreshJobDrawer()
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return
  closeInnermostLayer(event)
})

for (const [name, handler] of [
  ["job-drawer-close", closeJobDrawer],
  ["job-drawer-backdrop", closeJobDrawer],
  ["job-drawer-focus", backToFocus],
]) {
  const node = document.getElementById(name)
  if (node) node.addEventListener("click", handler)
}

const THEME_KEY = "ctrl-theme"
const THEME_MODES = ["auto", "light", "dark"]
const THEME_SETTING_KEY = "theme"

function applyThemeMode(mode) {
  const next = THEME_MODES.includes(mode) ? mode : "auto"
  const root = document.documentElement
  if (next === "auto") root.removeAttribute("data-theme")
  else root.setAttribute("data-theme", next)
  root.setAttribute("data-theme-mode", next)
  try {
    if (next === "auto") window.localStorage.removeItem(THEME_KEY)
    else window.localStorage.setItem(THEME_KEY, next)
  } catch {}
  return next
}

onSettingsApplied((settings) => {
  const setting = settings.find((entry) => entry.key === THEME_SETTING_KEY)
  if (setting === undefined) return
  applyThemeMode(setting.value)
})

document.addEventListener("click", (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const holder = target.closest("[data-job-id]")
  if (!holder) return
  const id = holder.getAttribute("data-job-id")
  if (!id) return
  event.preventDefault()
  const focusRow = holder.closest("li.focus-item")
  const focusId = focusRow ? String(focusRow.dataset.id || "") : ""
  openJobDrawer(id, focusId ? { kind: "focus", id: focusId } : undefined)
})

export const __testOnly = {
  revealTimeline,
  boot,
  fillBootRows,
  mountBootSkeleton,
  clearBootSkeleton,
  bootRow,
  buildRow,
  recordOf,
  buildThinking,
  setThinkingOpen,
  createCard,
  cardOf,
  createJobCard,
  registerJob,
  mermaidNote,
  mermaidSkeleton,
  noteSkeleton,
  oneLine,
  sendMessage,
  abortTurn,
  optimisticUserRows,
  stickObserver,
  updateLoadEarlier,
  appendEvents,
  prependEvents,
  updateHead,
  updateEmpty,
  clearPartial,
  partialText,
  syncPartial,
  syncThinking,
  buildPartial,
  applyJobToCard,
  fillJobCall,
  settingsViewMark,
  settingsBreakpoint,
  setPanelOpen,
  closeInnermostLayer,
  railHidden,
  railExpanded,
  syncRailToggle,
  setRailHidden,
  toggleRail,
  pad2,
  toDate,
  dayLabel,
  timeLabel,
  timeAgo,
  absoluteTime,
  formatDuration,
  TURN_PHASES,
  REVEAL_RATE_WINDOW_MS,
  BOOT_REVEAL_FALLBACK_MS,
  MERMAID_CDN,
  RAIL_KEY,
  RAIL_HIDDEN,
}
