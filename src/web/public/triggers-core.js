import { t, onLocaleChange } from "./i18n.js"
import { request } from "./api.js"
import { TRIGGERS_API } from "./constants.js"
import { el, oneLine } from "./web-utils.js"

let KIND_OPTIONS = [
  { value: "cron", label: t("triggers.cron-schedule"), placeholder: t("triggers.0-9-or-daily"), hint: t("triggers.5-field-cron-or-hourly-daily-weekly-monthly") },
  { value: "every", label: t("triggers.fixed-interval"), placeholder: "every 15m", hint: t("triggers.format-every-n-s-m-h-d-from-1-second-to-366") },
  { value: "once", label: t("triggers.one-time"), placeholder: t("triggers.2026-12-31t09-00-or-iso-time"), hint: t("triggers.iso-or-local-datetime-local-time-is-interpre") },
]
onLocaleChange(() => { KIND_OPTIONS = [
  { value: "cron", label: t("triggers.cron-schedule"), placeholder: t("triggers.0-9-or-daily"), hint: t("triggers.5-field-cron-or-hourly-daily-weekly-monthly") },
  { value: "every", label: t("triggers.fixed-interval"), placeholder: "every 15m", hint: t("triggers.format-every-n-s-m-h-d-from-1-second-to-366") },
  { value: "once", label: t("triggers.one-time"), placeholder: t("triggers.2026-12-31t09-00-or-iso-time"), hint: t("triggers.iso-or-local-datetime-local-time-is-interpre") },
] })

const KIND_LABELS = { cron: "cron", every: "every", once: "once" }

let STATUS_LABELS = { created: t("triggers.focus-created"), skipped: t("machines.skipped"), missed: t("triggers.missed"), failed: t("tools.failed") }
onLocaleChange(() => { STATUS_LABELS = { created: t("triggers.focus-created"), skipped: t("machines.skipped"), missed: t("triggers.missed"), failed: t("tools.failed") } })

let SKIP_REASON_LABELS = { overlap: t("triggers.a-focus-is-already-running"), daily_limit: t("triggers.daily-limit-reached"), missed: t("triggers.missed-scheduled-time") }
onLocaleChange(() => { SKIP_REASON_LABELS = { overlap: t("triggers.a-focus-is-already-running"), daily_limit: t("triggers.daily-limit-reached"), missed: t("triggers.missed-scheduled-time") } })

let CRON_TEXT = { "@hourly": t("triggers.every-hour-on-the-hour"), "@daily": t("triggers.daily-at-00-00"), "@weekly": t("triggers.sundays-at-00-00"), "@monthly": t("triggers.monthly-on-the-1st-at-00-00") }
onLocaleChange(() => { CRON_TEXT = { "@hourly": t("triggers.every-hour-on-the-hour"), "@daily": t("triggers.daily-at-00-00"), "@weekly": t("triggers.sundays-at-00-00"), "@monthly": t("triggers.monthly-on-the-1st-at-00-00") } })

let WEEKDAY_TEXT = { "0": t("triggers.every-sunday"), "1": t("triggers.mondays"), "2": t("triggers.every-tuesday"), "3": t("triggers.wednesdays"), "4": t("triggers.thursdays"), "5": t("triggers.fridays"), "6": t("triggers.every-saturday"), "7": t("triggers.every-sunday") }
onLocaleChange(() => { WEEKDAY_TEXT = { "0": t("triggers.every-sunday"), "1": t("triggers.mondays"), "2": t("triggers.every-tuesday"), "3": t("triggers.wednesdays"), "4": t("triggers.thursdays"), "5": t("triggers.fridays"), "6": t("triggers.every-saturday"), "7": t("triggers.every-sunday") } })

let CRON_PRESETS = [
  { label: "@daily", value: "@daily" },
  { label: "@hourly", value: "@hourly" },
  { label: t("triggers.daily-at-09-00"), value: "0 9 * * *" },
  { label: t("triggers.weekdays-at-09-00"), value: "0 9 * * 1-5" },
]
onLocaleChange(() => { CRON_PRESETS = [
  { label: "@daily", value: "@daily" },
  { label: "@hourly", value: "@hourly" },
  { label: t("triggers.daily-at-09-00"), value: "0 9 * * *" },
  { label: t("triggers.weekdays-at-09-00"), value: "0 9 * * 1-5" },
] })

let EVERY_PRESETS = [
  { label: t("triggers.every-15-minutes"), value: "every 15m" },
  { label: t("triggers.every-1-hour"), value: "every 1h" },
  { label: t("triggers.every-1-day"), value: "every 1d" },
]
onLocaleChange(() => { EVERY_PRESETS = [
  { label: t("triggers.every-15-minutes"), value: "every 15m" },
  { label: t("triggers.every-1-hour"), value: "every 1h" },
  { label: t("triggers.every-1-day"), value: "every 1d" },
] })

const GRACE_MAX_MS = 604800000

const PREVIEW_DEBOUNCE_MS = 200

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function text(value) {
  return typeof value === "string" ? value : ""
}

function pick(raw, camel, snake) {
  return raw[camel] !== undefined ? raw[camel] : raw[snake]
}

function stringOrNull(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null
}

function numberOr(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function numberOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function normalizeTemplate(raw) {
  const value = isRecord(raw) ? raw : {}
  const stages = Array.isArray(value.stages) ? value.stages.filter((entry) => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim()) : []
  const template = { title: text(value.title), goal: text(value.goal), stages, checks: Array.isArray(value.checks) ? value.checks : [], deployRequired: value.deployRequired === true || value.deploy_required === true }
  const role = text(value.role)
  const repo = text(value.repo)
  const cwd = text(value.cwd)
  if (role !== "") template.role = role
  if (repo !== "") template.repo = repo
  if (cwd !== "") template.cwd = cwd
  const tokenBudget = numberOr(pick(value, "tokenBudget", "token_budget"))
  const maxSteps = numberOr(pick(value, "maxSteps", "max_steps"))
  if (tokenBudget !== null) template.tokenBudget = tokenBudget
  if (maxSteps !== null) template.maxSteps = maxSteps
  if (isRecord(value.precheck)) {
    const command = text(value.precheck.command).trim()
    if (command !== "") {
      const precheck = { command }
      const timeoutMs = numberOr(pick(value.precheck, "timeoutMs", "timeout_ms"))
      if (timeoutMs !== null) precheck.timeoutMs = timeoutMs
      precheck.onError = pick(value.precheck, "onError", "on_error") === "fail" ? "fail" : "run"
      template.precheck = precheck
    }
  }
  return template
}

function normalizeUsage(raw) {
  const value = isRecord(raw) ? raw : {}
  return { calls: numberOr(value.calls) ?? 0, promptTokens: numberOr(value.promptTokens) ?? 0, completionTokens: numberOr(value.completionTokens) ?? 0, totalTokens: numberOr(value.totalTokens) ?? 0 }
}

export function normalizeTrigger(raw) {
  const value = isRecord(raw) ? raw : {}
  const kind = value.kind === "every" || value.kind === "once" ? value.kind : "cron"
  return {
    id: value.id === undefined || value.id === null ? "" : String(value.id), name: text(value.name), kind, expr: text(value.expr),
    timezone: text(value.timezone) || text(value.effectiveTimezone), timezoneInherited: value.timezoneInherited === true, enabled: value.enabled !== false,
    template: normalizeTemplate(value.template), overlap: value.overlap === "allow" ? "allow" : "skip",
    catchUp: pick(value, "catchUp", "catch_up") === "once_within" ? "once_within" : "skip",
    graceMs: numberOrNull(pick(value, "graceMs", "grace_ms")), maxRunsPerDay: numberOrNull(pick(value, "maxRunsPerDay", "max_runs_per_day")),
    notifyFailures: pick(value, "notifyFailures", "notify_failures") !== false,
    nextRunAt: stringOrNull(value.nextRunAt), lastRunAt: stringOrNull(value.lastRunAt), lastStatus: stringOrNull(value.lastStatus), lastError: stringOrNull(value.lastError),
    failureStreak: numberOr(value.failureStreak) ?? 0, createdBy: text(value.createdBy), createdAt: text(value.createdAt), updatedAt: text(value.updatedAt), usage: normalizeUsage(value.usage),
  }
}

export function normalizeRun(raw) {
  const value = isRecord(raw) ? raw : {}
  return {
    id: value.id === undefined || value.id === null ? "" : String(value.id), triggerId: text(value.triggerId), scheduledFor: text(value.scheduledFor), claimedAt: text(value.claimedAt),
    finishedAt: stringOrNull(value.finishedAt), durationMs: numberOr(value.durationMs) ?? 0, status: text(value.status) || "failed", focusId: stringOrNull(value.focusId),
    skipReason: stringOrNull(value.skipReason), error: stringOrNull(value.error), manual: value.manual === true,
  }
}

export function sortTriggers(list) {
  return list.sort((left, right) => {
    const leftMs = left.nextRunAt === null ? NaN : Date.parse(left.nextRunAt)
    const rightMs = right.nextRunAt === null ? NaN : Date.parse(right.nextRunAt)
    const a = Number.isFinite(leftMs) ? leftMs : Number.POSITIVE_INFINITY
    const b = Number.isFinite(rightMs) ? rightMs : Number.POSITIVE_INFINITY
    if (a !== b) return a - b
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

export function clipText(value, max) {
  const flat = oneLine(value)
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function localStamp(date) {
  const pad = (value) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function presetValueOf(spec) {
  return typeof spec.value === "function" ? spec.value() : spec.value
}

export function presetsFor(kind) {
  if (kind === "cron") return CRON_PRESETS
  if (kind === "every") return EVERY_PRESETS
  const now = new Date()
  const later = new Date(now.getTime() + 3600000)
  const tomorrow = new Date(now.getTime())
  tomorrow.setDate(tomorrow.getDate() + 1)
  tomorrow.setHours(9, 0, 0, 0)
  return [
    { label: t("triggers.in-1-hour"), value: () => localStamp(later) },
    { label: t("triggers.tomorrow-09-00"), value: () => localStamp(tomorrow) },
  ]
}

export function kindOption(kind) {
  return KIND_OPTIONS.find((option) => option.value === kind) ?? KIND_OPTIONS[0]
}

export function kindLabel(kind) {
  return Object.hasOwn(KIND_LABELS, kind) ? KIND_LABELS[kind] : kind
}

function hhmm(minute, hour) {
  const pad = (value) => String(Number(value)).padStart(2, "0")
  return `${pad(hour)}:${pad(minute)}`
}

function describeCron(expr) {
  const raw = expr.trim()
  const lower = raw.toLowerCase()
  if (Object.hasOwn(CRON_TEXT, lower)) return CRON_TEXT[lower]
  const parts = raw.split(/\s+/)
  if (parts.length !== 5) return t("triggers.cron-schedule-2")
  const [minute, hour, dom, month, dow] = parts
  if (minute === "*" && hour === "*" && dom === "*" && month === "*" && dow === "*") return t("triggers.every-minute")
  if (minute.startsWith("*/") && hour === "*" && dom === "*" && month === "*" && dow === "*") return t("triggers.every-0-minutes", [minute.slice(2)])
  const numeric = (value) => /^\d+$/.test(value)
  if (numeric(minute) && numeric(hour) && dom === "*" && month === "*" && dow === "*") return t("triggers.daily-at-0", [hhmm(minute, hour)])
  if (numeric(minute) && numeric(hour) && dom === "*" && month === "*" && dow === "1-5") return t("triggers.weekdays-0", [hhmm(minute, hour)])
  if (numeric(minute) && numeric(hour) && dom === "*" && month === "*" && Object.hasOwn(WEEKDAY_TEXT, dow)) return `${WEEKDAY_TEXT[dow]} ${hhmm(minute, hour)}`
  if (numeric(minute) && numeric(hour) && numeric(dom) && month === "*" && dow === "*") return t("triggers.monthly-on-day-0-at-1", [Number(dom), hhmm(minute, hour)])
  return `cron ${raw}`
}

export function describeTriggerSchedule(kind, expr) {
  const raw = text(expr).trim()
  if (raw === "") return t("triggers.no-expression-set")
  if (kind === "every") {
    const match = /^every\s+(\d+)\s*(s|m|h|d)$/i.exec(raw)
    if (!match) return t("triggers.fixed-interval")
    const unit = { s: t("observe.s"), m: t("triggers.minutes"), h: t("triggers.hours"), d: t("triggers.days") }[match[2].toLowerCase()]
    return t("triggers.every-0-1", [match[1], unit])
  }
  if (kind === "once") return t("triggers.one-time-run")
  if (kind === "cron") return describeCron(raw)
  return raw
}

function formatLocal(date) {
  const pad = (value) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function formatInZone(value, timeZone) {
  const raw = text(value)
  if (raw === "") return ""
  const date = new Date(raw)
  if (!Number.isFinite(date.getTime())) return raw
  if (text(timeZone).trim() === "") return formatLocal(date)
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(date)
    const map = {}
    for (const part of parts) map[part.type] = part.value
    return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`
  } catch {
    return formatLocal(date)
  }
}

export function templateSummary(template) {
  const title = template.title.trim() || t("triggers.untitled-template")
  const stages = template.stages.length === 0 ? "" : t("triggers.0-stages", [template.stages.length])
  const goal = clipText(template.goal, 72)
  return t("triggers.template-0", [[title, stages, goal].filter((part) => part !== "").join(" · ")])
}

export function lastResultText(item) {
  const status = item.lastStatus ? STATUS_LABELS[item.lastStatus] || item.lastStatus : ""
  const time = item.lastRunAt ? formatInZone(item.lastRunAt, item.timezone) : ""
  if (status === "" && time === "") return t("triggers.not-run-yet")
  const base = [status, time].filter((part) => part !== "").join(" · ")
  return item.failureStreak > 0 ? t("triggers.0-1-consecutive-failures", [base, item.failureStreak]) : base
}

export function nextRunText(item) {
  return item.nextRunAt ? formatInZone(item.nextRunAt, item.timezone) : t("triggers.none")
}

export function statusLabel(status) {
  return Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : status || t("machines.unknown")
}

export function skipReasonText(reason) {
  if (reason === "missed") return SKIP_REASON_LABELS.missed
  const raw = text(reason)
  if (raw === "precheck" || raw === "precheck: precheck_skip") return t("triggers.precheck-skipped")
  if (raw.startsWith("precheck: ")) {
    const rest = raw.slice("precheck: ".length).trim()
    return rest === "" || rest === "precheck_skip" ? t("triggers.precheck-skipped") : t("triggers.precheck-skipped-0", [rest])
  }
  return Object.hasOwn(SKIP_REASON_LABELS, reason) ? SKIP_REASON_LABELS[reason] : reason || t("machines.skipped")
}

export function focusLinkEl(id, label) {
  const href = `#/focus/${encodeURIComponent(id)}/agent`
  const link = el("a", "trig-focus-link", label || t("triggers.view-focus"))
  link.href = href
  link.setAttribute("href", href)
  link.dataset.focusId = id
  return link
}

export function showRunResult(node, outcome, run, error) {
  if (!node) return
  node.hidden = false
  node.classList.toggle("is-fail", error !== "")
  if (error !== "") {
    node.replaceChildren(el("span", null, t("triggers.test-run-failed-0", [error])))
    return
  }
  const label = outcome === "created" ? t("triggers.focus-created") : outcome === "skipped" ? t("triggers.skipped-0", [run && run.skipReason ? t("format.colonSuffix", [skipReasonText(run.skipReason)]) : ""]) : outcome === "failed" ? t("triggers.run-failed") : outcome === "missed" ? t("triggers.missed") : t("triggers.test-run-complete")
  const nodes = [el("span", null, t("triggers.dry-run-result-0", [label]))]
  if (run && run.focusId) nodes.push(focusLinkEl(run.focusId, t("triggers.view-focus")))
  node.replaceChildren(...nodes)
}

export async function triggerActionRequest(item, action) {
  const data = await request(`${TRIGGERS_API}/${encodeURIComponent(item.id)}/${action}`, { method: "POST", body: {} })
  return normalizeTrigger(data && data.item ? data.item : { ...item, enabled: action === "resume" })
}

export async function triggerRunRequest(item) {
  const data = await request(`${TRIGGERS_API}/${encodeURIComponent(item.id)}/run`, { method: "POST", body: {} })
  const updated = normalizeTrigger(data && data.item ? data.item : item)
  const run = normalizeRun(data && data.run ? data.run : null)
  const outcome = data && typeof data.outcome === "string" ? data.outcome : run.status === "created" ? "created" : "skipped"
  return { outcome, item: updated, run }
}

export async function loadTrigger(id) {
  try {
    const data = await request(`${TRIGGERS_API}/${encodeURIComponent(id)}`)
    const rawItem = isRecord(data) && isRecord(data.item) ? data.item : data
    const item = normalizeTrigger(rawItem)
    if (item.id === "") return { item: null, runs: [], error: t("triggers.trigger-not-found") }
    const runs = isRecord(data) && Array.isArray(data.runs) ? data.runs.map(normalizeRun).filter((run) => run.id !== "") : []
    return { item, runs, error: "" }
  } catch (error) {
    return { item: null, runs: [], error: error && typeof error.message === "string" ? error.message : String(error) }
  }
}

export { KIND_OPTIONS, GRACE_MAX_MS, PREVIEW_DEBOUNCE_MS, TRIGGERS_API, isRecord, text }
