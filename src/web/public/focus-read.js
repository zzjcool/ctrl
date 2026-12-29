import { numberOf, toDate } from "./time-format.js"
import { readStages } from "./focus-stage.js"

const FOCUS_RANK = { doing: 0, queued: 1, open: 2, waiting: 3, blocked: 4, stopped: 5, review: 6, done: 7, dropped: 8, failed: 9 }

export function normalizeFocusState(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return Object.hasOwn(FOCUS_RANK, raw) ? raw : "open"
}

export function readFocusJobs(value) {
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

export function readFocusParent(value) {
  if (typeof value !== "string") return ""
  return value.trim()
}

export function readFocusIds(value) {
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

export function readFocusBlocked(value) {
  if (!Array.isArray(value)) return []
  const readQuestion = (raw) => {
    if (!raw || typeof raw !== "object") return null
    const text = typeof raw.text === "string" ? raw.text.trim() : ""
    if (!text) return null
    if (/^(?:accept 里没有可机器执行的检查|验收里没有线上自证检查|线上自证还没跑过)/u.test(text)) return null
    const options = Array.isArray(raw.options) ? raw.options.filter((option) => typeof option === "string" && option.trim() !== "").map((option) => option.trim()) : []
    const answer = typeof raw.answer === "string" ? raw.answer.trim() : ""
    return {
      text,
      options,
      askedAt: typeof raw.askedAt === "string" ? raw.askedAt : "",
      status: typeof raw.status === "string" ? raw.status : "",
      ...(answer === "" ? {} : { answer }),
    }
  }
  const refs = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue
    const kind = typeof entry.kind === "string" ? entry.kind.trim() : ""
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    if (!kind || !id) continue
    const detail = kind === "signal" && typeof entry.detail === "string" ? entry.detail.trim() : ""
    const asked = kind === "user" ? readQuestion(entry.question) : null
    refs.push({ kind, id, met: entry.met === true, ...(detail ? { detail } : {}), ...(asked === null ? {} : { question: asked }) })
  }
  return refs
}

export function readFocusTexts(entry) {
  const out = {}
  for (const key of ["accept", "why", "reason", "checkpoint", "repo"]) {
    const value = typeof entry[key] === "string" ? entry[key].trim() : ""
    if (value !== "") out[key] = value
  }
  return out
}

export function readFocusLedger(entry) {
  const lease = entry.lease && typeof entry.lease === "object" ? entry.lease : null
  const originSeqs = (Array.isArray(entry.originSeqs) ? entry.originSeqs : []).map(numberOf).filter((seq) => seq !== null)
  const relayCount = numberOf(entry.relayCount)
  const leased =
    lease === null || typeof lease.jobId !== "string"
      ? {}
      : { lease: { jobId: lease.jobId, until: typeof lease.until === "string" ? lease.until : "", attempt: numberOf(lease.attempt) } }
  return { ...(originSeqs.length === 0 ? {} : { originSeqs }), ...leased, relayCount: relayCount === null ? 0 : relayCount }
}

export function readFocusRevisions(entry) {
  const list = Array.isArray(entry.revisions) ? entry.revisions : []
  const text = (value, fallback = "") => (typeof value === "string" ? value : fallback)
  const revisions = []
  for (const revision of list) {
    if (!revision || typeof revision !== "object" || revision.id === undefined || revision.id === null) continue
    const id = String(revision.id).trim()
    if (id === "") continue
    revisions.push({
      id,
      kind: text(revision.kind, "append"),
      status: text(revision.status, "pending"),
      text: text(revision.text),
      seq: numberOf(revision.seq),
      deliveredJobId: revision.deliveredJobId === undefined || revision.deliveredJobId === null ? "" : String(revision.deliveredJobId),
      createdAt: text(revision.createdAt),
    })
  }
  return revisions
}

function deliveredTime(item) {
  const date = toDate(item && typeof item === "object" ? item.deliveredAt : "")
  return date === null ? 0 : date.getTime()
}

export function unreadFocusRows(items) {
  const list = Array.isArray(items) ? items : []
  const unread = list.filter((item) => item !== null && typeof item === "object" && item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed"))
  return unread.sort((left, right) => deliveredTime(right) - deliveredTime(left))
}

export function readFocusQuestions(value) {
  if (!Array.isArray(value)) return []
  const items = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    const text = typeof entry.text === "string" ? entry.text.trim() : ""
    if (!id || !text) continue
    if (/^(?:accept 里没有可机器执行的检查|验收里没有线上自证检查|线上自证还没跑过)/u.test(text)) continue
    const options = Array.isArray(entry.options) ? entry.options.filter((option) => typeof option === "string" && option.trim() !== "").map((option) => option.trim()) : []
    const askedAt = typeof entry.askedAt === "string" ? entry.askedAt : ""
    const status = typeof entry.status === "string" ? entry.status : ""
    const answer = typeof entry.answer === "string" ? entry.answer.trim() : ""
    const closedAt = typeof entry.closedAt === "string" ? entry.closedAt : ""
    const closedReason = typeof entry.closedReason === "string" ? entry.closedReason : ""
    const focusId = typeof entry.focusId === "string" ? entry.focusId.trim() : ""
    items.push({ id, text, options, askedAt, status, answer, closedAt, closedReason, focusId })
  }
  return items
}

export function readFocusWaitingOn(value) {
  if (!Array.isArray(value)) return []
  const items = []
  const seen = new Set()
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue
    const id = raw.id === undefined || raw.id === null ? "" : String(raw.id).trim()
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    const title = typeof raw.title === "string" ? raw.title.trim() : ""
    const state = typeof raw.state === "string" ? raw.state.trim() : ""
    items.push({ id, title: title === "" ? id : title, state })
  }
  return items
}

export function readFocus(data) {
  const list = data && Array.isArray(data.items) ? data.items : null
  if (!list) return null
  const delivery = (entry) => {
    const deliveredAt = typeof entry.deliveredAt === "string" ? entry.deliveredAt.trim() : "", ackedAt = typeof entry.ackedAt === "string" ? entry.ackedAt.trim() : "", noticeSeq = numberOf(entry.noticeSeq), noticeSummary = typeof entry.noticeSummary === "string" ? String(entry.noticeSummary).replace(/\s+/gu, " ").trim() : ""
    return { unread: entry.unread === true, ...(deliveredAt === "" ? {} : { deliveredAt }), ...(ackedAt === "" ? {} : { ackedAt }), ...(noticeSeq === null ? {} : { noticeSeq }), ...(noticeSummary === "" ? {} : { noticeSummary }) }
  }
  const watchdog = (entry) => {
    const nextCheckAt = typeof entry.nextCheckAt === "string" ? entry.nextCheckAt.trim() : "", note = typeof entry.watchdogNote === "string" ? entry.watchdogNote.replace(/\s+/gu, " ").trim() : "", renewals = numberOf(entry.watchdogRenewals)
    return { ...(nextCheckAt === "" ? {} : { nextCheckAt }), ...(renewals === null || renewals <= 0 ? {} : { watchdogRenewals: renewals }), ...(note === "" ? {} : { watchdogNote: note }) }
  }
  const statNumber = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
  const stats = (entry) => {
    const raw = entry && typeof entry === "object" ? entry.stats : null
    if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null
    return { tokens: statNumber(raw.tokens) ?? 0, startedAt: typeof raw.startedAt === "string" ? raw.startedAt : null, endedAt: typeof raw.endedAt === "string" ? raw.endedAt : null, durationMs: statNumber(raw.durationMs), tps: statNumber(raw.tps) }
  }
  const items = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    const text = typeof entry.text === "string" ? entry.text.trim() : ""
    if (!id || !text) continue
    const title = typeof entry.title === "string" ? entry.title.trim() : ""
    const kind = typeof entry.kind === "string" ? entry.kind.trim() : ""
    const progress = entry.childProgress && typeof entry.childProgress === "object" ? entry.childProgress : null
    const plan = readStages(entry.plan), questions = readFocusQuestions(entry.questions), waitingOnFocus = readFocusWaitingOn(entry.waitingOnFocus)
    const stage = typeof entry.stage === "string" ? entry.stage.trim() : "", stages = Array.isArray(entry.stages) ? entry.stages.filter((name) => typeof name === "string" && name.trim() !== "").map((name) => name.trim()) : "", stageCurrent = typeof entry.stageCurrent === "string" ? entry.stageCurrent.trim() : ""
    const itemStats = stats(entry)
    items.push({
      id, text, roleId: typeof entry.roleId === "string" ? entry.roleId.trim() : "", roleName: typeof entry.roleName === "string" ? entry.roleName.trim() : "",
      ...Object.fromEntries(["machineId", "machineName", "cwd"].filter((key) => typeof entry[key] === "string" && entry[key].trim() !== "").map((key) => [key, entry[key].trim()])),
      ...(title === "" ? {} : { title }),
      state: normalizeFocusState(entry.state),
      asking: entry.asking === true,
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
      seq: numberOf(entry.seq),
      parent: readFocusParent(entry.parent),
      children: readFocusIds(entry.children),
      blockedBy: readFocusBlocked(entry.blockedBy),
      ...(waitingOnFocus.length === 0 ? {} : { waitingOnFocus }),
      ...(questions.length === 0 ? {} : { questions }),
      jobs: readFocusJobs(entry.jobs),
      kind,
      ...(typeof entry.triggerId === "string" && entry.triggerId.trim() !== "" ? { triggerId: entry.triggerId.trim() } : {}),
      ...(typeof entry.triggerName === "string" && entry.triggerName.trim() !== "" ? { triggerName: entry.triggerName.trim() } : {}),
      ...(plan.length === 0 ? {} : { plan }),
      ...(stage === "" ? {} : { stage }), ...(stages.length === 0 ? {} : { stages }), ...(stageCurrent === "" ? {} : { stageCurrent }),
      ...(typeof entry.deliverable === "string" && entry.deliverable.trim() !== "" ? { deliverable: entry.deliverable } : {}),
      ...readFocusTexts(entry),
      ...Object.fromEntries(["actorState", "actorStatus", "stageSummary"].filter((key) => typeof entry[key] === "string" && entry[key].trim() !== "").map((key) => [key, entry[key].trim()])),
      ...(typeof entry.deployRequired === "boolean" ? { deployRequired: entry.deployRequired } : {}),
      ...Object.fromEntries(["source", "ackedBy", "key", "queuedAt"].filter((key) => typeof entry[key] === "string" && entry[key].trim() !== "").map((key) => [key, entry[key].trim()])),
      ...Object.fromEntries(["queuePosition", "tokenBudget", "maxSteps"].map((key) => [key, numberOf(entry[key])]).filter(([, value]) => value !== null)),
      ...(Array.isArray(entry.dependsOn) && entry.dependsOn.length > 0 ? { dependsOn: readFocusIds(entry.dependsOn) } : {}),
      ...(Array.isArray(entry.waitingOn) && entry.waitingOn.length > 0 ? { waitingOn: readFocusIds(entry.waitingOn) } : {}),
      ...(Array.isArray(entry.checks) && entry.checks.length > 0 ? { checks: entry.checks } : {}),
      ...(Array.isArray(entry.proposals) ? { proposals: entry.proposals.filter((p) => p && typeof p === "object" && typeof p.id === "string").map((p) => ({ id: p.id, status: typeof p.status === "string" ? p.status : "" })) } : {}),
      ...(entry.usage && typeof entry.usage === "object" && !Array.isArray(entry.usage) ? { usage: entry.usage } : {}),
      ...readFocusLedger(entry),
      ...watchdog(entry),
      ...delivery(entry),
      ...(itemStats === null ? {} : { stats: itemStats }),
      revisions: readFocusRevisions(entry),
      ...(Array.isArray(entry.evidence) && entry.evidence.length > 0 ? { evidence: entry.evidence } : {}),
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
  return items
}
