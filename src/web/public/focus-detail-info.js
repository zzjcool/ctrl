import { FOCUS_API } from "./constants.js"
import { request } from "./api.js"
import { el, oneLine, whenPageLoaded } from "./web-utils.js"
import { toDate, timeLabel } from "./time-format.js"
import { renderProse } from "./prose.js"
import { paintMarkdownInline } from "./markdown.js"
import { deliverableMarkdown } from "./deliverable.js"
import { openTimelineAt } from "./focus-unread.js"
import { focusStageEl, focusStageInfo, readStageNames } from "./focus-stage.js"
import { focusStatusLabel } from "./focus-status.js"
import { actorStatusWord, formatTokenCount } from "./focus-agent.js"
import { focusWorkerJobs, focusWorkerListEl } from "./workers.js"
import { createDisclosure } from "./disclosure.js"
import { iconMarkup } from "./icons.js"
import { mountPreviewCards } from "./deliverable-preview.js"
import { syncProgressSectionDom } from "./focus-detail-progress.js"

const FOCUS_DETAIL_ATOM = ["job", "proposal"]
const FOCUS_DETAIL_TITLE_CHARS = 48
const FOCUS_DETAIL_STAGE_CHARS = 40
const FOCUS_DETAIL_FOLD_CHARS = 240
const FOCUS_DETAIL_POLL_MS = 2500
const FOCUS_DETAIL_SYNC_MS = 10000
const detailWorkerOpen = new Map()

const FOCUS_DETAIL_REVISION_LABEL = { pending: "待生效", steered: "已注入", consumed: "已消化", superseded: "已作废" }

const FOCUS_DETAIL_REVISION_KIND = { append: "追加", redirect: "改向" }

const FOCUS_DETAIL_DELIVERABLE_HEADING = "交付产物"
const FOCUS_DETAIL_DELIVERABLE_EMPTY = "无交付产物"
const FOCUS_DETAIL_CHECK_KINDS = { command: "命令", file: "文件", url: "线上响应", git: "提交", deploy: "线上自证" }

export function sectionNode(heading, list) {
  const box = el("section", "focus-detail-section")
  box.append(el("h3", "focus-detail-heading", heading), list)
  return box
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
  const evidence = freshField("evidence", source, extra, fresh, () => (hasValue(source.evidence) ? source.evidence : hasValue(extra.evidence) ? extra.evidence : []))
  const usage = freshField("usage", source, extra, fresh, () => (extra.usage && typeof extra.usage === "object" ? extra.usage : null))
  const deliverable = freshField("deliverable", source, extra, fresh, () => fill("deliverable", source, extra))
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
  return {
    ...source,
    updatedAt,
    title: typeof title === "string" ? title : "",
    text: typeof text === "string" ? text : "",
    goal: detailText("goal", source, extra, fresh),
    stageSummary: pick("stageSummary") || "",
    stages,
    stageCurrent,
    actorState: pick("actorState") || "",
    actorStatus: pick("actorStatus") || "",
    repo: pick("repo") || "",
    model: detailText("model", source, extra, fresh),
    usage: usage && typeof usage === "object" ? usage : null,
    checks: Array.isArray(checks) ? checks : [],
    evidence: Array.isArray(evidence) ? evidence : [],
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
  const attempt = lease.attempt === null ? "" : ` · 第 ${lease.attempt} 次`
  return `${lease.jobId} · 至 ${until}${attempt}`
}

function heartbeatLine(item) {
  const renewals = typeof item.watchdogRenewals === "number" && Number.isFinite(item.watchdogRenewals) ? item.watchdogRenewals : 0
  const next = typeof item.nextCheckAt === "string" ? toDate(item.nextCheckAt) : null
  const note = typeof item.watchdogNote === "string" ? clip(item.watchdogNote, FOCUS_DETAIL_STAGE_CHARS) : ""
  if (next === null && renewals <= 0 && note === "") return ""
  const parts = []
  if (next !== null) parts.push(`下次体检 ${timeLabel(next)}`)
  if (renewals > 0) parts.push(`已续 ${renewals} 次`)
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
  if (at < 0) return `计划 ${plan.length} 步`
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
  if (tokens > 0) rows.push(["缓存率", percentText(usage.cacheRate)])
  if (number(usage.durationMs) > 0) {
    const avg = typeof usage.avgMs === "number" && Number.isFinite(usage.avgMs) ? ` · 平均 ${Math.round(usage.avgMs)} ms` : ""
    rows.push(["耗时", `${Math.round(number(usage.durationMs))} ms${avg}`])
  }
  if (Array.isArray(usage.byAgent) && usage.byAgent.length > 0) {
    const parts = usage.byAgent.map((entry) => {
      const input = number(entry.promptTokens)
      const output = number(entry.completionTokens)
      const calls = number(entry.calls)
      return `${entry.agentKind} ${formatTokenCount(input + output)} Token · ${percentText(entry.cacheRate)} · ${calls} 次`
    })
    rows.push(["Agent 消耗", parts.join(" · ")])
  }
  if (Array.isArray(usage.models) && usage.models.length > 0) {
    const parts = usage.models.map((entry) => `${entry.model} ${number(entry.calls)} 次`)
    rows.push(["模型消耗", parts.join(" · ")])
  }
  return rows
}

function whyText(item) {
  if (item.state === "done" || item.state === "dropped" || item.state === "failed") return ""
  const text = typeof item.why === "string" ? item.why.trim() : ""
  if (text === "") return ""
  if (/^accept 里没有可机器执行的检查/u.test(text)) return "验收项还没配齐"
  if (/^验收里没有线上自证检查/u.test(text)) return "还缺一条线上验证"
  if (/^线上自证还没跑过/u.test(text)) return "还没跑线上验证"
  return text
}

function metaRows(item) {
  const rows = [
    ["状态", `${item.state} · ${focusStatusLabel(item)}`],
    ["阶段", stageLine(item)],
    ["更新", typeof item.updatedAt === "string" ? item.updatedAt : ""],
    ["目录", typeof item.repo === "string" ? item.repo : ""],
    ["来源", originLine(item)],
    ["租约", leaseLine(item)],
    ["接力", item.relayCount > 0 ? `${item.relayCount} 轮` : ""],
    ["心跳", heartbeatLine(item)],
    ...usageMetaRows(item.usage),
    ["验收标准", typeof item.accept === "string" ? item.accept : "", true],
    ["卡在", whyText(item), true],
    ["放弃原因", typeof item.reason === "string" ? item.reason : "", true],
    ["检查点", typeof item.checkpoint === "string" ? item.checkpoint : "", true],
  ]
  return rows.filter(([, value]) => typeof value === "string" && value !== "")
}

function paintMeta(item) {
  const rows = metaRows(item)
  if (rows.length === 0) return null
  const box = el("dl", "focus-detail-meta")
  for (const [key, value, md] of rows) {
    const detail = el("dd", "focus-detail-value", value)
    if (md === true) {
      detail.classList.add("focus-md")
      renderProse(detail, value)
    }
    box.append(el("dt", "focus-detail-key", key), detail)
  }
  return sectionNode("信息", box)
}

function usageLine(usage) {
  if (usage === null || typeof usage !== "object") return ""
  const number = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0)
  const steps = number(usage.steps)
  const prompt = number(usage.promptTokens)
  const tokens = prompt + number(usage.completionTokens)
  const rate = typeof usage.cacheRate === "number" && Number.isFinite(usage.cacheRate) ? usage.cacheRate : prompt > 0 ? number(usage.cachedTokens) / prompt : 0
  const cache = tokens > 0 ? ` · 缓存 ${percentText(rate)}` : ""
  return `${steps} 步 · ${formatTokenCount(tokens)} Token${cache}`
}

function progressLine(item) {
  const status = typeof item.actorStatus === "string" ? item.actorStatus.trim() : ""
  const stats = usageLine(item.usage)
  const model = typeof item.model === "string" ? item.model.trim() : ""
  if (status === "" && stats === "" && model === "") return null
  const terminal = item.state === "done" || item.state === "dropped" || item.state === "failed"
  const line = el("div", "focus-detail-progress-line")
  if (status !== "") {
    const dot = el("span", status === "running" && !terminal ? "focus-detail-dot is-running" : "focus-detail-dot")
    dot.setAttribute("aria-hidden", "true")
    dot.dataset.status = status
    line.append(dot, el("span", "focus-detail-progress-word", actorStatusWord(status)))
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
  const section = sectionNode("进度", box)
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

function paintGoal(item) {
  const goal = typeof item.goal === "string" ? item.goal.trim() : ""
  if (goal === "") return null
  const box = el("div", "focus-detail-prose focus-md")
  renderProse(box, goal)
  return sectionNode("目标", box)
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

function paintChecks(item) {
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
  if (deploy) box.append(el("p", "focus-detail-deploy", "需要部署：完成后要确认线上生效"))
  if (box.childElementCount === 0) return null
  return sectionNode("验收", box)
}

function evidenceRow(entry) {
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
    const open = el("button", "focus-detail-evidence-open is-mono", `job ${id}`)
    open.type = "button"
    open.dataset.jobId = id
    row.append(open)
    return row
  }
  return el("li", "focus-detail-evidence", `proposal ${id}`)
}

function paintEvidence(item) {
  const list = el("ul", "focus-detail-list")
  for (const entry of Array.isArray(item.evidence) ? item.evidence : []) {
    const row = evidenceRow(entry)
    if (row !== null) list.append(row)
  }
  return list.childElementCount === 0 ? null : sectionNode("证据", list)
}

function paintBlocked(item) {
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  const list = el("ul", "focus-detail-list")
  for (const ref of refs) {
    if (ref === null || typeof ref !== "object") continue
    const met = ref.met === true ? "已满足" : "没满足"
    list.append(el("li", "focus-detail-blocked", `${ref.kind} ${ref.id} · ${met}`))
  }
  const ready = item.ready === false ? "还没解开" : "可以派单"
  list.append(el("li", "focus-detail-blocked", `调度：${ready}`))
  return sectionNode("在等", list)
}

function paintChildren(item, pool) {
  const kids = Array.isArray(item.children) ? item.children : []
  if (kids.length === 0) return null
  const rows = Array.isArray(pool) ? pool : []
  const list = el("ul", "focus-detail-list")
  for (const id of kids) {
    const kid = rows.find((entry) => entry !== null && typeof entry === "object" && entry.id === id)
    const state = kid === undefined ? "不在这一页" : kid.state
    const text = kid === undefined ? "" : ` · ${clip(kid.text, FOCUS_DETAIL_TITLE_CHARS)}`
    const row = el("li", "focus-detail-child", `${id} · ${state}${text}`)
    row.dataset.id = String(id)
    list.append(row)
  }
  return sectionNode("子项", list)
}

function paintJobs(item) {
  const jobs = Array.isArray(item.jobs) ? item.jobs : []
  if (jobs.length === 0) return null
  const list = el("ul", "focus-detail-list")
  for (const job of jobs) {
    if (job === null || typeof job !== "object") continue
    const row = el("li", "focus-detail-job")
    const open = el("button", "focus-detail-job-open", `${job.state} · ${clip(job.task, FOCUS_DETAIL_TITLE_CHARS)}`)
    open.type = "button"
    open.dataset.jobId = String(job.id)
    open.title = String(job.task)
    row.append(open)
    list.append(row)
  }
  return sectionNode("在跑的 job", list)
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

function paintRevisions(item) {
  const revisions = Array.isArray(item.revisions) ? item.revisions : []
  if (revisions.length === 0) return null
  const list = el("ol", "focus-detail-revisions")
  for (const revision of revisions) list.append(revisionRow(revision))
  return sectionNode("修订", list)
}

function deliveryLine(item) {
  const deliveredAt = typeof item.deliveredAt === "string" ? item.deliveredAt : ""
  if (deliveredAt === "") return ""
  if (item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed")) return `未读 · ${deliveredAt}`
  const ackedAt = typeof item.ackedAt === "string" ? item.ackedAt : ""
  return ackedAt === "" ? `已读 · ${deliveredAt}` : `已读 · ${deliveredAt} · ${ackedAt}`
}

function paintDelivery(item) {
  if (item === null || typeof item !== "object" || (item.state !== "done" && item.state !== "dropped" && item.state !== "failed")) return null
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
    const jump = el("button", "focus-detail-jump", `看对话 · seq ${seq}`)
    jump.type = "button"
    jump.dataset.seq = String(seq)
    jump.addEventListener("click", () => openTimelineAt(seq))
    box.appendChild(jump)
  }
  return sectionNode("交付", box)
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
  bar.append(el("h3", "focus-detail-heading", `worker agent · ${jobs.length} 个`))
  const head = el("button", "focus-detail-workers-toggle")
  head.type = "button"
  head.setAttribute("aria-label", "展开或收起 worker agent")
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
  createDisclosure({
    mode: "track",
    nodes: { root: box, head, content: panel },
    open,
    stopPropagation: true,
    onToggle: (nextOpen) => {
      if (focusId !== "") detailWorkerOpen.set(focusId, nextOpen === true)
      box.dataset.enter = nextOpen === true ? "1" : "0"
    },
  })
  return box
}

function paintDeliverable(item) {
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
  fold.append(el("summary", null, "任务全文"))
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
  return [
    tagSection(paintDeliverable(item), "deliverable"),
    tagSection(fold, "fold"),
    tagSection(progress, "progress"),
    tagSection(paintWorkers(item), "workers"),
    tagSection(paintGoal(item), "goal"),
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

function focusDetailEventsPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/events?limit=1`
}

function focusDetailStreamPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/stream`
}

function eventSourceCtor() {
  if (typeof window !== "undefined" && typeof window.EventSource === "function") return window.EventSource
  if (typeof EventSource === "function") return EventSource
  return null
}

function frameFocusId(event) {
  try {
    const raw = JSON.parse(String(event && event.data ? event.data : ""))
    if (typeof raw !== "object" || raw === null) return null
    return typeof raw.focusId === "string" ? raw.focusId : typeof raw.id === "string" ? raw.id : ""
  } catch {
    return null
  }
}

function detailStreamHost() {
  if (typeof window !== "undefined" && window && typeof window.setTimeout === "function") return window
  return globalThis
}

function detailStreamSchedule(stream, run) {
  if (stream.disposed) return
  const host = detailStreamHost()
  stream.pollTimer = host.setTimeout(() => {
    stream.pollTimer = null
    void run()
  }, stream.sseLive ? FOCUS_DETAIL_SYNC_MS : FOCUS_DETAIL_POLL_MS)
}

function detailStreamLoad(stream, id, onView) {
  if (stream.disposed) return Promise.resolve()
  if (stream.inflight !== null) {
    stream.pending = true
    return stream.inflight
  }
  stream.seq += 1
  const token = stream.seq
  const run = async () => {
    let data = null
    let ok = true
    try {
      data = await request(focusDetailEventsPath(id), {})
    } catch {
      ok = false
    }
    if (!stream.disposed && ok && token === stream.seq && typeof onView === "function") {
      try {
        onView(data)
      } catch {
        ok = false
      }
    }
    stream.inflight = null
    if (stream.disposed) return
    if (stream.pending) {
      stream.pending = false
      await detailStreamLoad(stream, id, onView)
    }
  }
  const promise = run()
  stream.inflight = promise
  return promise
}

export function createDetailViewStream(id, onView) {
  const stream = { id, seq: 0, disposed: false, pollTimer: null, source: null, sseLive: false, inflight: null, pending: false }
  const clearTimers = () => {
    if (stream.pollTimer !== null) detailStreamHost().clearTimeout(stream.pollTimer)
    stream.pollTimer = null
  }
  const schedule = () => detailStreamSchedule(stream, () => sync())
  const load = () => detailStreamLoad(stream, id, onView)
  const sync = async () => {
    await load()
    schedule()
  }
  let cancelOpen = () => {}
  cancelOpen = whenPageLoaded(() => {
    if (stream.disposed) return
    const Source = eventSourceCtor()
    if (Source === null) return
    try {
      const source = new Source(focusDetailStreamPath(id))
      const onFrame = (event) => {
        if (stream.disposed) return
        const focusId = frameFocusId(event)
        if (focusId === null || (focusId !== "" && focusId !== id)) return
        void load()
      }
      source.addEventListener("focus.actor.event", onFrame)
      source.addEventListener("focus.update", onFrame)
      source.addEventListener("error", () => {
        if (stream.disposed) return
        stream.sseLive = false
        if (stream.pollTimer === null) schedule()
      })
      stream.source = source
      stream.sseLive = true
    } catch {
      stream.source = null
    }
  })
  schedule()
  void load()
  return {
    reload: () => {
      if (!stream.disposed) void load()
    },
    dispose: () => {
      if (stream.disposed) return
      stream.disposed = true
      stream.seq += 1
      stream.pending = false
      cancelOpen()
      clearTimers()
      if (stream.source !== null) {
        try {
          stream.source.close()
        } catch {
          stream.source = null
        }
      }
      stream.source = null
    },
  }
}
