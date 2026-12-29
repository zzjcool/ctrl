import { t, onLocaleChange } from "./i18n.js"
import { el, oneLine } from "./web-utils.js"
import { toDate, timeLabel, absoluteTime } from "./time-format.js"
import { renderProse } from "./prose.js"
import { paintMarkdownInline } from "./markdown.js"
import { deliverableMarkdown } from "./deliverable.js"
import { openTimelineAt } from "./focus-unread.js"
import { focusStageEl, focusStageInfo, readStageNames } from "./focus-stage.js"
import { focusNeedsHuman, focusStatusLabel } from "./focus-status.js"
import { actorStatusWord, formatTokenCount } from "./focus-agent.js"
import { focusWorkerJobs, focusWorkerListEl } from "./workers.js"
import { createDisclosure } from "./disclosure.js"
import { iconMarkup } from "./icons.js"
import { mountPreviewCards } from "./deliverable-preview.js"
import { syncProgressSectionDom } from "./focus-detail-progress.js"
import { focusMachineInfo, focusMachineMetaRows } from "./focus-machine.js"

const FOCUS_DETAIL_ATOM = ["job", "proposal"]
const FOCUS_DETAIL_TITLE_CHARS = 48
const FOCUS_DETAIL_STAGE_CHARS = 40
const FOCUS_DETAIL_FOLD_CHARS = 240
const detailWorkerOpen = new Map()

let FOCUS_DETAIL_REVISION_LABEL = { pending: t("focus.pending"), steered: t("focus.injected"), consumed: t("focus.consumed"), superseded: t("focus.superseded") }
onLocaleChange(() => { FOCUS_DETAIL_REVISION_LABEL = { pending: t("focus.pending"), steered: t("focus.injected"), consumed: t("focus.consumed"), superseded: t("focus.superseded") } })

let FOCUS_DETAIL_REVISION_KIND = { append: t("focus.append"), redirect: t("focus.redirect") }
onLocaleChange(() => { FOCUS_DETAIL_REVISION_KIND = { append: t("focus.append"), redirect: t("focus.redirect") } })

let FOCUS_DETAIL_DELIVERABLE_HEADING = t("focus.deliverable")
onLocaleChange(() => { FOCUS_DETAIL_DELIVERABLE_HEADING = t("focus.deliverable") })
let FOCUS_DETAIL_DELIVERABLE_EMPTY = t("focus.no-deliverables")
onLocaleChange(() => { FOCUS_DETAIL_DELIVERABLE_EMPTY = t("focus.no-deliverables") })
let FOCUS_DETAIL_CHECK_KINDS = { command: t("capabilities.command"), file: t("composer.file"), url: t("focus.live-response"), git: t("focus.commit"), deploy: t("focus.live-verification") }
onLocaleChange(() => { FOCUS_DETAIL_CHECK_KINDS = { command: t("capabilities.command"), file: t("composer.file"), url: t("focus.live-response"), git: t("focus.commit"), deploy: t("focus.live-verification") } })

export function sectionNode(heading, list) {
  const box = el("section", "focus-detail-section")
  box.append(el("h2", "focus-detail-heading", heading), list)
  return box
}

export function actorFocusViewState(actorState, actorStatus) {
  const state = typeof actorState === "string" ? actorState.trim() : ""
  const status = typeof actorStatus === "string" ? actorStatus.trim() : ""
  if (state === "active") return status === "running" ? "doing" : "waiting"
  if (state === "waiting_human") return "blocked"
  if (state === "stopped") return "stopped"
  if (state === "queued") return "queued"
  if (state === "done" || state === "dropped") return state
  return ""
}

export function clip(text, chars) {
  const flat = oneLine(text)
  return flat.length > chars ? `${flat.slice(0, chars - 1)}…` : flat
}

function hasValue(value) {
  if (value === undefined || value === null || value === "") return false
  return !(Array.isArray(value) && value.length === 0)
}

function fill(key, item, view) {
  return hasValue(item[key]) ? item[key] : view[key]
}

function pickFresh(key, item, view, sourceFirst) {
  if (sourceFirst === true && Object.hasOwn(item, key) && item[key] !== undefined) return item[key]
  return hasValue(view[key]) ? view[key] : item[key]
}

function detailText(key, source, extra, sourceFirst) {
  if (sourceFirst === true && Object.hasOwn(source, key) && typeof source[key] === "string") return source[key]
  if (typeof extra[key] === "string") return extra[key]
  return typeof source[key] === "string" ? source[key] : ""
}

function freshField(key, source, extra, fresh, read) {
  if (fresh === true && Object.hasOwn(source, key) && source[key] !== undefined) return source[key]
  return read()
}

export function detailData(item, view) {
  const raw = view && typeof view === "object" ? view : {}
  const extra = raw.item && typeof raw.item === "object" ? { ...raw, ...raw.item } : raw
  const source = item && typeof item === "object" ? item : {}
  const sourceAt = toDate(source.updatedAt)
  const extraAt = toDate(extra.updatedAt)
  const fresh = sourceAt !== null && extraAt !== null && sourceAt.getTime() > extraAt.getTime()
  const pick = (key) => pickFresh(key, source, extra, fresh)
  const checks = freshField("checks", source, extra, fresh, () => (hasValue(extra.checks) ? extra.checks : hasValue(source.checks) ? source.checks : []))
  const evidence = pickFresh("evidence", source, extra, fresh)
  const usage = freshField("usage", source, extra, fresh, () => (extra.usage && typeof extra.usage === "object" ? extra.usage : null))
  const deliverable = pickFresh("deliverable", source, extra, fresh)
  const roleId = pick("roleId")
  const roleName = pick("roleName")
  const stages = readStageNames(pick("stages"))
  const stageCurrentRaw = pick("stageCurrent")
  const stageCurrent = typeof stageCurrentRaw === "string" ? stageCurrentRaw.trim() : ""
  const deployRequired = freshField("deployRequired", source, extra, fresh, () => source.deployRequired === true || extra.deployRequired === true)
  const activeSubagents = freshField("activeSubagents", source, extra, fresh, () => (Array.isArray(extra.activeSubagents) ? extra.activeSubagents : []))
  const title = freshField("title", source, extra, fresh, () => fill("title", source, extra) || "")
  const text = freshField("text", source, extra, fresh, () => (hasValue(source.text) ? source.text : typeof extra.text === "string" ? extra.text : ""))
  const updatedAt = freshField("updatedAt", source, extra, fresh, () => (typeof extra.updatedAt === "string" && extra.updatedAt !== "" ? extra.updatedAt : source.updatedAt))
  const actorState = pick("actorState") || ""
  const actorStatus = pick("actorStatus") || ""
  const derived = actorFocusViewState(actorState, actorStatus)
  const goal = detailText("goal", source, extra, fresh)
  const limits = extra.limits && typeof extra.limits === "object" && !Array.isArray(extra.limits) ? extra.limits : source.limits
  const messages = Array.isArray(extra.messages) ? extra.messages : Array.isArray(source.messages) ? source.messages : []
  const activity = Array.isArray(extra.activity) ? extra.activity : Array.isArray(source.activity) ? source.activity : []
  return {
    ...source,
    ...extra,
    id: source.id || extra.id || "",
    state: derived !== "" ? derived : source.state,
    actorState,
    actorStatus,
    updatedAt,
    title: typeof title === "string" ? title : "",
    text: typeof text === "string" ? text : "",
    goal: typeof goal === "string" ? goal : "",
    stageSummary: pick("stageSummary") || "",
    stages,
    stageCurrent,
    repo: pick("repo") || "",
    cwd: typeof pick("cwd") === "string" ? pick("cwd") : "",
    sessionDir: typeof pick("sessionDir") === "string" ? pick("sessionDir") : "",
    model: detailText("model", source, extra, fresh),
    usage: usage && typeof usage === "object" ? usage : null,
    limits: limits && typeof limits === "object" ? limits : {},
    checks: Array.isArray(checks) ? checks : [],
    evidence: Array.isArray(evidence) ? evidence : [],
    messages,
    activity,
    deliverable: typeof deliverable === "string" ? deliverable : "",
    roleId: typeof roleId === "string" ? roleId.trim() : "",
    roleName: typeof roleName === "string" ? roleName.trim() : "",
    deployRequired: deployRequired === true,
    activeSubagents: Array.isArray(activeSubagents) ? activeSubagents : [],
  }
}

function originLine(item) {
  const seqs = Array.isArray(item.originSeqs) ? item.originSeqs : []
  if (seqs.length > 0) return `seq ${seqs.join(", ")}`
  return typeof item.source === "string" ? item.source : ""
}

function leaseLine(item) {
  const lease = item.lease
  if (lease === null || typeof lease !== "object" || typeof lease.jobId !== "string") return ""
  const until = lease.until === "" ? "-" : lease.until
  const attempt = lease.attempt === null ? "" : t("focus.attempt-0", [lease.attempt])
  return t("focus.0-until-1-2", [lease.jobId, until, attempt])
}

function heartbeatLine(item) {
  const renewals = typeof item.watchdogRenewals === "number" && Number.isFinite(item.watchdogRenewals) ? item.watchdogRenewals : 0
  const next = typeof item.nextCheckAt === "string" ? toDate(item.nextCheckAt) : null
  const note = typeof item.watchdogNote === "string" ? clip(item.watchdogNote, FOCUS_DETAIL_STAGE_CHARS) : ""
  if (next === null && renewals <= 0 && note === "") return ""
  const parts = []
  if (next !== null) parts.push(t("focus.next-checkup-0", [timeLabel(next)]))
  if (renewals > 0) parts.push(t("focus.renewed-0-times", [renewals]))
  if (note !== "") parts.push(note)
  return parts.join(" · ")
}

function newStageProgress(item) {
  return focusStageInfo(item)
}

function stageLine(item) {
  const progress = newStageProgress(item)
  if (progress !== null) {
    const name = clip(progress.names[progress.at], FOCUS_DETAIL_STAGE_CHARS)
    return `${progress.at + 1}/${progress.names.length} ${name}`
  }
  const plan = Array.isArray(item.plan) ? item.plan : []
  if (plan.length === 0) return ""
  const at = plan.findIndex((stage) => stage !== null && typeof stage === "object" && stage.id === item.stage)
  if (at < 0) return t("focus.planned-0-steps", [plan.length])
  const stage = plan[at]
  const name = typeof stage.title === "string" ? clip(stage.title, FOCUS_DETAIL_STAGE_CHARS) : ""
  const walked = item.state === "done" || (Number(item.relayCount) || 0) > 0
  return walked ? `${at + 1}/${plan.length} ${name}` : name
}

function percentText(rate) {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return "0%"
  return `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%`
}

function usageMetaRows(usage) {
  if (usage === null || typeof usage !== "object") return []
  const number = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0)
  const tokens = number(usage.promptTokens) + number(usage.completionTokens)
  const rows = []
  if (tokens > 0) rows.push([t("focus.cache-rate"), percentText(usage.cacheRate)])
  if (number(usage.durationMs) > 0) {
    const avg = typeof usage.avgMs === "number" && Number.isFinite(usage.avgMs) ? t("focus.avg-0-ms", [Math.round(usage.avgMs)]) : ""
    rows.push([t("focus.duration"), `${Math.round(number(usage.durationMs))} ms${avg}`])
  }
  if (Array.isArray(usage.byAgent) && usage.byAgent.length > 0) {
    const parts = usage.byAgent.map((entry) => {
      const input = number(entry.promptTokens)
      const output = number(entry.completionTokens)
      const calls = number(entry.calls)
      return t("focus.0-1-tokens-2-3-calls", [entry.agentKind, formatTokenCount(input + output), percentText(entry.cacheRate), calls])
    })
    rows.push([t("focus.agent-usage"), parts.join(" · ")])
  }
  if (Array.isArray(usage.models) && usage.models.length > 0) {
    const parts = usage.models.map((entry) => t("focus.0-1-calls", [entry.model, number(entry.calls)]))
    rows.push([t("focus.model-usage"), parts.join(" · ")])
  }
  return rows
}

function whyText(item) {
  if (item.state === "done" || item.state === "dropped" || item.state === "failed") return ""
  const text = typeof item.why === "string" ? item.why.trim() : ""
  if (text === "") return ""
  if (/^accept 里没有可机器执行的检查/u.test(text)) return t("focus.acceptance-criteria-incomplete")
  if (/^验收里没有线上自证检查/u.test(text)) return t("focus.missing-live-verification")
  if (/^线上自证还没跑过/u.test(text)) return t("focus.live-verification-hasn-t-run-yet")
  return text
}

function readableTime(value) {
  const date = toDate(value)
  return date === null ? "" : absoluteTime(date)
}

function metaRows(item) {
  const info = focusMachineInfo(item)
  const rows = [
    [t("focus.status"), `${item.state} · ${focusStatusLabel(item)}`],
    [t("focus.stage"), stageLine(item)],
    [t("focus.updated"), readableTime(item.updatedAt)],
    [t("focus.machine"), info.remote ? info.name : ""],
    [t("focus.directory"), typeof item.repo === "string" ? item.repo : ""],
    [t("capabilities.working-directory"), typeof item.cwd === "string" ? item.cwd : ""],
    [t("focus.session-directory"), typeof item.sessionDir === "string" ? item.sessionDir : ""],
    [t("focus.model"), typeof item.model === "string" ? item.model : ""],
    [t("capabilities.source"), originLine(item)],
    [t("focus.lease"), leaseLine(item)],
    [t("focus.relay"), item.relayCount > 0 ? t("focus.0-rounds", [item.relayCount]) : ""],
    [t("charts.heartbeat"), heartbeatLine(item)],
    [t("focus.limits"), item.limits !== null && typeof item.limits === "object" && Object.keys(item.limits).length > 0 ? JSON.stringify(item.limits) : ""],
    ...usageMetaRows(item.usage),
    [t("focus.acceptance-criteria"), typeof item.accept === "string" ? item.accept : "", true],
    [t("focus.stuck-at"), whyText(item), true],
    [item.state === "stopped" || item.actorState === "stopped" ? t("focus.stop-reason") : t("focus.drop-reason"), typeof item.reason === "string" ? item.reason : "", true],
    [t("focus.checkpoint"), typeof item.checkpoint === "string" ? item.checkpoint : "", true],
  ]
  return rows.filter(([, value]) => typeof value === "string" && value !== "")
}

export function paintMeta(item) {
  const rows = metaRows(item)
  if (rows.length === 0) return null
  const box = el("dl", "focus-detail-meta")
  const info = focusMachineInfo(item)
  for (const [key, value, md] of rows) {
    const detail = el("dd", "focus-detail-value", value)
    if (info.remote && (key === t("capabilities.working-directory") || key === t("focus.directory"))) detail.title = value
    if (md === true) {
      detail.classList.add("focus-md")
      renderProse(detail, value)
    }
    box.append(el("dt", "focus-detail-key", key), detail)
  }
  return sectionNode(t("focus.info"), box)
}

function usageLine(usage) {
  if (usage === null || typeof usage !== "object") return ""
  const number = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0)
  const steps = number(usage.steps)
  const prompt = number(usage.promptTokens)
  const tokens = prompt + number(usage.completionTokens)
  const rate = typeof usage.cacheRate === "number" && Number.isFinite(usage.cacheRate) ? usage.cacheRate : prompt > 0 ? number(usage.cachedTokens) / prompt : 0
  const cache = tokens > 0 ? t("focus.cache-0-2", [percentText(rate)]) : ""
  return t("focus.0-steps-1-token-2", [steps, formatTokenCount(tokens), cache])
}

function progressLine(item) {
  const stats = usageLine(item.usage)
  const model = typeof item.model === "string" ? item.model.trim() : ""
  if (!item.actorState && !item.actorStatus && stats === "" && model === "") return null
  const terminal = item.state === "done" || item.state === "dropped" || item.state === "failed" || item.state === "stopped" || item.actorState === "stopped"
  const line = el("div", "focus-detail-progress-line")
  if (item.actorState || item.actorStatus) {
    const word = actorStateWord(item.actorState, item.actorStatus, item)
    const dot = el("span", item.actorStatus === "running" && !terminal ? "focus-detail-dot is-running" : "focus-detail-dot")
    dot.setAttribute("aria-hidden", "true")
    dot.dataset.status = item.actorStatus || ""
    line.append(dot, el("span", "focus-detail-progress-word", word))
  }
  if (stats !== "") line.append(el("span", "focus-detail-progress-stat", stats))
  if (model !== "") line.append(el("span", "focus-detail-progress-model", model))
  return line
}

function stagePercentEl(info, prev) {
  const current = `${info.percent}%`
  const old = prev !== undefined && prev !== null && typeof prev.percent === "string" ? prev.percent : ""
  const wrap = el("span", old !== "" && old !== current ? "focus-percent is-roll" : "focus-percent")
  wrap.append(el("span", "focus-percent-value", current))
  if (old !== "" && old !== current) {
    const ghost = el("span", "focus-percent-ghost", old)
    ghost.setAttribute("aria-hidden", "true")
    wrap.append(ghost)
  }
  return wrap
}

function stageStatusEl(progress, options) {
  const opts = options !== null && typeof options === "object" ? options : {}
  const status = el("div", opts.rolling === true ? "focus-detail-stage-status is-roll" : "focus-detail-stage-status")
  const summary = el("span", "focus-stage-summary")
  summary.append(el("span", "focus-stage-name", progress.name))
  if (!progress.finished) {
    const pct = el("b", "focus-stage-pct")
    pct.append(stagePercentEl(progress, opts.prev))
    summary.append(pct)
  }
  status.append(summary)
  return status
}

function stagePlanEl(item, options) {
  const progress = newStageProgress(item)
  if (progress === null) return null
  const opts = options !== null && typeof options === "object" ? options : {}
  const box = el("div", "focus-detail-stages")
  const kept = opts.stageBar !== undefined && opts.stageBar !== null && opts.stageBar.dataset !== undefined && opts.stageBar.dataset !== null && opts.stageBar.dataset.stage === progress.key ? opts.stageBar : null
  box.append(kept ?? focusStageEl(item, opts.prev, { labels: true }))
  box.append(stageStatusEl(progress, opts))
  return box
}

function planList(item) {
  const plan = Array.isArray(item.plan) ? item.plan : []
  if (plan.length === 0) return null
  const at = plan.findIndex((stage) => stage !== null && typeof stage === "object" && stage.id === item.stage)
  const list = el("ol", "focus-detail-plan")
  plan.forEach((stage, index) => {
    const name = stage !== null && typeof stage === "object" && typeof stage.title === "string" ? stage.title : ""
    const row = el("li", index === at ? "focus-detail-stage is-now" : "focus-detail-stage", name)
    row.dataset.stage = stage !== null && typeof stage === "object" && stage.id !== undefined ? String(stage.id) : ""
    if (index === at) row.dataset.now = "1"
    list.append(row)
  })
  return list
}

function progressSummaryEl(item) {
  const summary = typeof item.stageSummary === "string" ? item.stageSummary.trim() : ""
  if (summary === "") return null
  const prose = el("div", "focus-detail-stage-summary focus-md")
  renderProse(prose, summary)
  return prose
}

export function paintProgress(item, options) {
  const box = el("div", "focus-detail-progress")
  const line = progressLine(item)
  if (line !== null) box.append(line)
  const summary = progressSummaryEl(item)
  if (summary !== null) box.append(summary)
  const next = stagePlanEl(item, options)
  const plan = next === null ? planList(item) : next
  if (plan !== null) box.append(plan)
  if (box.childElementCount === 0) return null
  const section = sectionNode(t("focus.progress"), box)
  section.dataset.section = "progress"
  return section
}

export function syncProgressSection(existingSection, item, options = {}) {
  return syncProgressSectionDom(existingSection, item, options, {
    line: progressLine,
    summary: progressSummaryEl,
    stageInfo: newStageProgress,
    status: stageStatusEl,
    stages: stagePlanEl,
    plan: planList,
    create: paintProgress,
  })
}

function actorStateWord(actorState, actorStatus, item) {
  const state = typeof actorState === "string" ? actorState.trim() : ""
  if (state === "queued") return t("tools.queued")
  if (state === "waiting_human") return item !== null && typeof item === "object" && focusNeedsHuman(item) === false ? t("focus.blocked-state") : t("focus.waiting-for-your-answer")
  if (state === "stopped") return t("focus.stopped")
  if (state === "done") return t("tools.done")
  if (state === "dropped") return t("focus.dropped")
  if (state === "active") return actorStatus === "running" ? t("tools.running") : actorStatus === "idle" ? t("focus.idle") : actorStatusWord(actorStatus)
  return actorStatusWord(actorStatus)
}

export function paintGoal(item) {
  const goal = typeof item.goal === "string" ? item.goal.trim() : ""
  if (goal === "") return null
  const box = el("div", "focus-detail-prose focus-md")
  renderProse(box, goal)
  return sectionNode(t("focus.goal"), box)
}

function checkRow(check) {
  if (typeof check === "string") {
    const text = check.trim()
    if (text === "") return null
    const row = el("li", "focus-detail-check focus-md", text)
    renderProse(row, text)
    return row
  }
  if (check === null || typeof check !== "object") return null
  const kind = typeof check.kind === "string" ? check.kind.trim() : ""
  const label = typeof check.label === "string" ? check.label.trim() : ""
  const target =
    typeof check.run === "string"
      ? check.run.trim()
      : typeof check.path === "string"
        ? check.path.trim()
        : typeof check.url === "string"
          ? check.url.trim()
          : typeof check.sha === "string"
            ? check.sha.trim()
            : ""
  const expect = typeof check.expect === "string" ? check.expect.trim() : ""
  if (kind === "" && label === "" && target === "") return null
  const row = el("li", "focus-detail-check")
  row.dataset.kind = kind
  if (kind !== "") row.append(el("span", "focus-detail-check-kind", FOCUS_DETAIL_CHECK_KINDS[kind] || kind))
  if (label !== "") {
    const name = el("span", "focus-detail-check-label")
    paintMarkdownInline(name, label)
    row.append(name)
  }
  if (target !== "") row.append(el("code", "focus-detail-check-target", target))
  if (expect !== "") row.append(el("span", "focus-detail-check-expect", `=> ${expect}`))
  return row
}

export function paintChecks(item) {
  const checks = Array.isArray(item.checks) ? item.checks : []
  const deploy = item.deployRequired === true
  if (checks.length === 0 && !deploy) return null
  const box = el("div", "focus-detail-checks")
  if (checks.length > 0) {
    const list = el("ul", "focus-detail-check-list")
    for (const check of checks) {
      const row = checkRow(check)
      if (row !== null) list.append(row)
    }
    if (list.childElementCount > 0) box.append(list)
  }
  if (deploy) box.append(el("p", "focus-detail-deploy", t("focus.deployment-required-confirm-it-is-live-when")))
  if (box.childElementCount === 0) return null
  return sectionNode(t("focus.acceptance"), box)
}

export function evidenceRow(entry) {
  if (typeof entry === "string") {
    const row = el("li", "focus-detail-evidence focus-md", entry)
    renderProse(row, entry)
    return row
  }
  if (entry === null || typeof entry !== "object") return null
  const kind = FOCUS_DETAIL_ATOM.includes(entry.kind) ? entry.kind : ""
  const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
  if (kind === "" || id === "") return null
  if (kind === "job") {
    const row = el("li", "focus-detail-evidence")
    const open = el("button", "c-btn is-quiet is-sm focus-detail-evidence-open is-mono", `job ${id}`)
    open.type = "button"
    open.dataset.jobId = id
    row.append(open)
    return row
  }
  return el("li", "focus-detail-evidence", `proposal ${id}`)
}

export function paintEvidence(item) {
  const list = el("ul", "focus-detail-list")
  const id = item !== null && typeof item === "object" && typeof item.id === "string" ? item.id : ""
  if (id !== "") list.id = `focus-evidence-list-${id}`
  for (const entry of Array.isArray(item.evidence) ? item.evidence : []) {
    const row = evidenceRow(entry)
    if (row !== null) list.append(row)
  }
  return list.childElementCount === 0 ? null : sectionNode(t("focus.evidence"), list)
}

export function paintBlocked(item) {
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  const unmet = refs.filter((ref) => ref && typeof ref === "object" && ref.met !== true)
  const terminal = item.state === "done" || item.state === "dropped" || item.state === "failed" || item.state === "stopped" || item.actorState === "stopped"
  if (terminal && unmet.length === 0) return null
  const list = el("ul", "focus-detail-list")
  for (const ref of refs) {
    if (ref === null || typeof ref !== "object") continue
    const met = ref.met === true ? t("focus.met") : t("focus.not-met")
    list.append(el("li", "focus-detail-blocked", `${ref.kind} ${ref.id} · ${met}`))
  }
  if (!terminal) {
    const ready = item.ready === false ? t("focus.not-yet-resolved") : t("focus.ready-to-dispatch-2")
    list.append(el("li", "focus-detail-blocked", t("focus.scheduling-0", [ready])))
  }
  return list.childElementCount === 0 ? null : sectionNode(terminal ? t("focus.blocking-records") : t("focus.waiting-on"), list)
}

export function paintChildren(item, pool) {
  const kids = Array.isArray(item.children) ? item.children : []
  if (kids.length === 0) return null
  const rows = Array.isArray(pool) ? pool : []
  const list = el("ul", "focus-detail-list")
  for (const id of kids) {
    const kid = rows.find((entry) => entry !== null && typeof entry === "object" && entry.id === id)
    const state = kid === undefined ? t("focus.not-on-this-page") : kid.state
    const text = kid === undefined ? "" : ` · ${clip(kid.text, FOCUS_DETAIL_TITLE_CHARS)}`
    const row = el("li", "focus-detail-child", `${id} · ${state}${text}`)
    row.dataset.id = String(id)
    list.append(row)
  }
  return sectionNode(t("focus.sub-items"), list)
}

export function paintJobs(item) {
  const jobs = Array.isArray(item.jobs) ? item.jobs : []
  if (jobs.length === 0) return null
  const anyRunning = jobs.some((job) => job && typeof job === "object" && String(job.state ?? "") === "running")
  const list = el("ul", "focus-detail-list")
  for (const job of jobs) {
    if (job === null || typeof job !== "object") continue
    const row = el("li", "focus-detail-job")
    const open = el("button", "c-btn is-quiet focus-detail-job-open", `${job.state} · ${clip(job.task, FOCUS_DETAIL_TITLE_CHARS)}`)
    open.type = "button"
    open.dataset.jobId = String(job.id)
    open.title = String(job.task)
    const fold = el("details", "focus-detail-job-full")
    fold.append(el("summary", null, t("focus.full-task-text")), el("p", "focus-detail-job-task", String(job.task ?? "")))
    row.append(open, fold)
    list.append(row)
  }
  return sectionNode(anyRunning ? t("focus.running-jobs") : t("focus.job-history"), list)
}

function revisionRow(revision) {
  const row = el("li", "focus-detail-revision")
  row.dataset.status = revision.status
  row.dataset.kind = revision.kind
  const head = el("div", "focus-detail-revision-head")
  head.append(
    el("span", "focus-detail-revision-chip", FOCUS_DETAIL_REVISION_LABEL[revision.status] || revision.status),
    el("span", "focus-detail-revision-kind", FOCUS_DETAIL_REVISION_KIND[revision.kind] || revision.kind),
  )
  if (revision.deliveredJobId !== "") head.append(el("span", "focus-detail-revision-job", `job ${revision.deliveredJobId}`))
  if (revision.seq !== null) head.append(el("span", "focus-detail-revision-seq", `seq ${revision.seq}`))
  const text = el("p", "focus-detail-revision-text", revision.text)
  paintMarkdownInline(text, revision.text)
  row.append(head, text)
  return row
}

export function paintRevisions(item) {
  const revisions = Array.isArray(item.revisions) ? item.revisions : []
  if (revisions.length === 0) return null
  const list = el("ol", "focus-detail-revisions")
  for (const revision of revisions) list.append(revisionRow(revision))
  return sectionNode(t("focus.revisions"), list)
}

function deliveryLine(item) {
  const deliveredAt = typeof item.deliveredAt === "string" ? item.deliveredAt : ""
  if (deliveredAt === "") return ""
  if (item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed" || item.state === "stopped")) return t("focus.unread-0", [deliveredAt])
  const ackedAt = typeof item.ackedAt === "string" ? item.ackedAt : ""
  return ackedAt === "" ? t("focus.read-0-2", [deliveredAt]) : t("focus.read-0-1", [deliveredAt, ackedAt])
}

export function paintDelivery(item) {
  if (item === null || typeof item !== "object" || (item.state !== "done" && item.state !== "dropped" && item.state !== "failed" && item.state !== "stopped" && item.actorState !== "stopped")) return null
  const deliveredAt = typeof item.deliveredAt === "string" ? item.deliveredAt : ""
  const summary = typeof item.noticeSummary === "string" ? item.noticeSummary : ""
  const seq = typeof item.noticeSeq === "number" ? item.noticeSeq : null
  if (deliveredAt === "" && summary === "" && seq === null) return null
  const box = el("div", "focus-detail-delivery")
  const line = deliveryLine(item)
  if (line !== "") box.appendChild(el("p", "focus-detail-delivery-line", line))
  if (summary !== "") {
    const prose = el("div", "focus-detail-delivery-summary focus-md")
    renderProse(prose, summary)
    box.appendChild(prose)
  }
  if (seq !== null) {
    const jump = el("button", "c-btn is-secondary focus-detail-jump", t("focus.view-chat-seq-0", [seq]))
    jump.type = "button"
    jump.dataset.seq = String(seq)
    jump.addEventListener("click", () => openTimelineAt(seq))
    box.appendChild(jump)
  }
  return sectionNode(t("focus.delivery"), box)
}

export function paintWorkers(item) {
  const jobs = focusWorkerJobs(item)
  if (jobs.length === 0) return null
  const list = focusWorkerListEl(item, { showAll: true })
  if (list === null) return null
  const focusId = item !== null && typeof item === "object" && item.id !== undefined && item.id !== null ? String(item.id).trim() : ""
  const running = jobs.some((job) => String(job.state ?? "") === "running")
  const open = detailWorkerOpen.has(focusId) ? detailWorkerOpen.get(focusId) === true : running
  const box = el("section", "focus-detail-section focus-detail-workers")
  box.dataset.focusId = focusId
  box.dataset.enter = "0"
  const bar = el("div", "focus-detail-workers-bar")
  bar.append(el("h3", "focus-detail-heading", t("focus.worker-agents-0", [jobs.length])))
  const head = el("button", "c-btn is-quiet is-icon focus-detail-workers-toggle")
  head.type = "button"
  head.setAttribute("aria-label", t("focus.expand-or-collapse-worker-agent"))
  const chev = el("span", "focus-detail-workers-chev")
  chev.setAttribute("aria-hidden", "true")
  chev.innerHTML = iconMarkup("chevron-down")
  head.append(chev)
  bar.append(head)
  const panel = el("div", "focus-detail-workers-panel")
  const clip = el("div", "focus-detail-workers-clip")
  clip.append(list)
  panel.append(clip)
  box.append(bar, panel)
  const syncPanel = (nextOpen) => {
    panel.inert = nextOpen !== true
    panel.setAttribute("aria-hidden", nextOpen === true ? "false" : "true")
  }
  syncPanel(open)
  createDisclosure({
    mode: "track",
    nodes: { root: box, head, content: panel },
    open,
    stopPropagation: true,
    onToggle: (nextOpen) => {
      if (focusId !== "") detailWorkerOpen.set(focusId, nextOpen === true)
      box.dataset.enter = nextOpen === true ? "1" : "0"
      syncPanel(nextOpen)
    },
  })
  return box
}

export function paintDeliverable(item) {
  const text = typeof item.deliverable === "string" ? item.deliverable.trim() : ""
  if (item.state !== "done" && text === "") return null
  const box = el("div", text === "" ? "focus-detail-deliverable is-empty" : "focus-detail-deliverable focus-md")
  if (text === "") box.textContent = FOCUS_DETAIL_DELIVERABLE_EMPTY
  else renderProse(box, deliverableMarkdown(text))
  const section = sectionNode(FOCUS_DETAIL_DELIVERABLE_HEADING, box)
  if (text !== "") {
    const delivery = typeof item.noticeSummary === "string" ? item.noticeSummary : ""
    const stage = typeof item.stageSummary === "string" ? item.stageSummary : ""
    mountPreviewCards(section, [text, delivery, stage])
  }
  return section
}

export function detailTextFold(item) {
  const text = typeof item.text === "string" ? item.text : ""
  if (text.trim().length <= FOCUS_DETAIL_FOLD_CHARS) return null
  const fold = el("details", "ui-fold focus-detail-fold")
  fold.append(el("summary", null, t("focus.full-task-text")))
  const body = el("div", "ui-fold-body focus-md")
  renderProse(body, text)
  fold.append(body)
  return fold
}

function tagSection(node, key) {
  if (node && node.dataset && node.dataset.section !== key) node.dataset.section = key
  return node
}

export function detailSections(item, pool, fold = detailTextFold(item), options = {}) {
  const opts = options !== null && typeof options === "object" ? options : {}
  const progress = opts.progressNode !== undefined && opts.progressNode !== null ? opts.progressNode : paintProgress(item, opts)
  const goal = typeof item.goal === "string" && item.goal.trim() !== "" && item.goal.trim() !== "" && item.goal.trim() !== String(item.text ?? "").trim() ? paintGoal(item) : null
  return [
    tagSection(paintDeliverable(item), "deliverable"),
    tagSection(fold, "fold"),
    tagSection(progress, "progress"),
    tagSection(paintWorkers(item), "workers"),
    tagSection(goal, "goal"),
    tagSection(paintChecks(item), "checks"),
    tagSection(paintMeta(item), "meta"),
    tagSection(paintDelivery(item), "delivery"),
    tagSection(paintEvidence(item), "evidence"),
    tagSection(paintRevisions(item), "revisions"),
    tagSection(paintBlocked(item), "blocked"),
    tagSection(paintChildren(item, pool), "children"),
    tagSection(paintJobs(item), "jobs"),
  ].filter((node) => node !== null)
}

export { createDetailViewStream } from "./focus-detail-stream.js"
