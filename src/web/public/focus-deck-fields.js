import { el } from "./web-utils.js"
import { absoluteTime, formatDuration, toDate } from "./time-format.js"
import { formatTokenCount } from "./focus-agent.js"

const CANONICAL_GROUPS = [
  ["身份", ["focusId", "title", "state", "unread", "roleId", "roleName", "source", "kind", "schedule", "parent", "children", "originSeqs", "seq"]],
  ["关联", ["jobId", "questionId", "proposalId"]],
  ["任务与目标", ["goal", "text"]],
  ["阶段与运行环境", ["stages", "stageCurrent", "stageSummary", "actorState", "actorStatus", "model", "repo", "cwd", "sessionDir", "activeSubagents"]],
  ["交付与证据", ["deliverable", "evidence"]],
  ["验收与部署", ["checks", "deployRequired"]],
  ["问句与阻塞", ["questions", "blockedBy", "ready", "asking", "waitingOnFocus"]],
  ["调度与依赖", ["attempts", "dispatchedToday", "backedOff", "whyNotDispatchable", "jobs", "proposals", "limits", "tokenBudget", "maxSteps"]],
  ["时间与回执", ["updatedAt", "deliveredAt", "ackedAt", "ackedBy", "noticeSeq", "noticeSummary", "lease", "relayCount", "watchdogRenewals", "nextCheckAt", "watchdogNote", "checkpoint"]],
  ["原因与修订", ["why", "reason", "accept", "revisions"]],
  ["用量与统计", ["usage", "stats"]],
]

const EXTRA_GROUP = ["补充字段", ["key", "dependsOn", "waitingOn", "queuedAt", "queuePosition", "plan", "stage", "childProgress", "messages", "activity"]]

export const CANONICAL_FIELD_KEYS = CANONICAL_GROUPS.flatMap(([, keys]) => keys)

function timeText(value) {
  const date = toDate(value)
  return date === null ? "" : absoluteTime(date)
}

function idsOf(value) {
  if (!Array.isArray(value)) return value
  return value.map((entry) => {
    if (entry === null || entry === undefined) return ""
    if (typeof entry === "string" || typeof entry === "number") return String(entry)
    if (typeof entry === "object") return String(entry.id ?? entry.focusId ?? entry.jobId ?? "")
    return String(entry)
  }).filter((entry) => entry !== "")
}

function stateText(data) {
  const state = typeof data.actorState === "string" && data.actorState !== "" ? data.actorState : data.state
  const status = typeof data.actorStatus === "string" && data.actorStatus !== "" ? ` · ${data.actorStatus}` : ""
  return `${state ?? ""}${status}`
}

function usageText(usage) {
  if (usage === null || typeof usage !== "object") return ""
  const parts = []
  if (typeof usage.totalTokens === "number") parts.push(`${formatTokenCount(usage.totalTokens)} tokens`)
  if (typeof usage.cacheRate === "number") parts.push(`缓存 ${Math.round(usage.cacheRate * 100)}%`)
  if (typeof usage.calls === "number") parts.push(`${usage.calls} calls`)
  if (typeof usage.steps === "number") parts.push(`${usage.steps} steps`)
  if (typeof usage.durationMs === "number") parts.push(formatDuration(usage.durationMs))
  return parts.join(" · ")
}

function fieldValue(key, data, questions) {
  switch (key) {
    case "focusId": return data.id
    case "state": return stateText(data)
    case "unread": return data.unread === true ? "未读" : "已读"
    case "source": return data.source === "focus_actor" ? "focus_actor · 新 actor" : data.source
    case "kind": return data.kind ?? "focus"
    case "schedule": return data.schedule ?? (data.ready === false ? (data.whyNotDispatchable || "blocked") : "ready")
    case "parent": return data.parentId ?? data.parent
    case "children": return data.children ?? idsOf(data.childIds)
    case "jobId": return idsOf((Array.isArray(data.jobs) ? data.jobs : []).map((job) => job && job.id))
    case "questionId": return idsOf((Array.isArray(questions) ? questions : []).map((question) => question && question.id))
    case "proposalId": return idsOf((Array.isArray(data.proposals) ? data.proposals : []).map((proposal) => proposal && proposal.id))
    case "goal": return data.goal
    case "model": return data.model
    case "updatedAt": return timeText(data.updatedAt) || data.updatedAt
    case "deliveredAt": return timeText(data.deliveredAt) || data.deliveredAt
    case "ackedAt": return timeText(data.ackedAt) || data.ackedAt
    case "nextCheckAt": return timeText(data.nextCheckAt) || data.nextCheckAt
    case "waitingOnFocus": return data.waitingOnFocus ?? data.waitingOn
    case "queuedAt": return timeText(data.queuedAt) || data.queuedAt
    case "questions": return Array.isArray(questions) ? questions : data.questions
    case "usage": return usageText(data.usage) || data.usage
    case "stats": return data.stats
    case "stage": return data.stage ?? data.stageCurrent
    case "messages": return Array.isArray(data.messages) ? data.messages.map((entry) => ({ sender: entry.sender, mode: entry.mode, text: entry.text, createdAt: entry.createdAt })) : data.messages
    case "activity": return Array.isArray(data.activity) ? data.activity.slice(-40) : data.activity
    case "documents":
      return undefined
    default:
      return data[key]
  }
}

function valueText(value) {
  if (value === undefined || value === null || value === "") return "—"
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function fieldRows(data, questions) {
  const groups = []
  for (const [title, keys] of CANONICAL_GROUPS) {
    groups.push({ title, canonical: true, rows: keys.map((key) => ({ key, value: valueText(fieldValue(key, data, questions)) })) })
  }
  const [extraTitle, extraKeys] = EXTRA_GROUP
  groups.push({ title: extraTitle, canonical: false, rows: extraKeys.map((key) => ({ key, value: valueText(fieldValue(key, data, questions)) })) })
  return groups
}

function fieldNode(group, row, onCopy) {
  const wrap = el("div", "fd-field")
  if (group.canonical) wrap.dataset.field = row.key
  else wrap.dataset.extra = row.key
  const head = el("div", "fd-field-head")
  const key = el("dt", "fd-key", row.key)
  const copy = el("button", "c-btn is-quiet is-sm fd-copy", "复制")
  copy.type = "button"
  copy.setAttribute("aria-label", `复制 ${row.key}`)
  copy.addEventListener("click", () => {
    if (typeof onCopy === "function") onCopy(row.value, row.key)
  })
  head.append(key, copy)
  const value = el("dd", "fd-value", row.value)
  wrap.append(head, value)
  return wrap
}

function groupNode(group, onCopy) {
  const box = el("section", "fd-group")
  box.dataset.group = group.title
  const head = el("h2", "fd-group-title", `${group.title} · ${group.rows.length}`)
  const list = el("dl", "fd-list")
  for (const row of group.rows) list.append(fieldNode(group, row, onCopy))
  box.append(head, list)
  return box
}

function filterPanel(root, countEl, query) {
  const needle = String(query ?? "").trim().toLowerCase()
  let shown = 0
  let canonicalTotal = 0
  for (const group of Array.from(root.querySelectorAll(".fd-group"))) {
    const heading = group.querySelector(".fd-group-title")
    let groupShown = 0
    for (const field of Array.from(group.querySelectorAll(".fd-field"))) {
      const canonical = field.dataset.field !== undefined
      canonicalTotal += 1
      const haystack = `${field.dataset.field ?? field.dataset.extra ?? ""} ${field.textContent ?? ""}`.toLowerCase()
      const visible = needle === "" || haystack.includes(needle)
      field.hidden = !visible
      if (visible) {
        groupShown += 1
        if (canonical) shown += 1
      }
    }
    group.hidden = groupShown === 0
    if (heading) heading.dataset.shown = String(groupShown)
  }
  if (countEl) countEl.textContent = needle === "" ? `${CANONICAL_FIELD_KEYS.length} / ${CANONICAL_FIELD_KEYS.length} 字段` : `${shown} / ${canonicalTotal} 字段`
}

export function buildFieldsPanel(data, questions, options = {}) {
  const opts = options !== null && typeof options === "object" ? options : {}
  const root = el("div", "fd-panel")
  const bar = el("div", "fd-bar")
  const search = el("input", "fd-search-input")
  search.type = "search"
  search.placeholder = "过滤字段名或值…"
  search.setAttribute("aria-label", "过滤字段")
  const count = el("span", "fd-count", `${CANONICAL_FIELD_KEYS.length} / ${CANONICAL_FIELD_KEYS.length} 字段`)
  bar.append(search, count)
  const groupsEl = el("div", "fd-groups")
  for (const group of fieldRows(data, questions)) groupsEl.append(groupNode(group, opts.onCopy))
  search.addEventListener("input", () => filterPanel(groupsEl, count, search.value))
  root.append(bar, groupsEl)
  return { root, search, count, groupsEl }
}
