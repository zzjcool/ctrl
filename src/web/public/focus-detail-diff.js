import { focusNodeSignature } from "./focus-sync.js"
import { detailSections, syncProgressSection } from "./focus-detail-info.js"

const DETAIL_RENDER_FIELDS = [
  "id",
  "title",
  "text",
  "goal",
  "state",
  "stageSummary",
  "stages",
  "stageCurrent",
  "actorState",
  "actorStatus",
  "repo",
  "cwd",
  "machineId",
  "machineName",
  "model",
  "usage",
  "checks",
  "evidence",
  "deliverable",
  "roleId",
  "roleName",
  "deployRequired",
  "activeSubagents",
  "jobs",
  "plan",
  "stage",
  "relayCount",
  "updatedAt",
  "originSeqs",
  "source",
  "lease",
  "watchdogRenewals",
  "nextCheckAt",
  "watchdogNote",
  "accept",
  "why",
  "reason",
  "checkpoint",
  "blockedBy",
  "ready",
  "asking",
  "children",
  "revisions",
  "deliveredAt",
  "unread",
  "ackedAt",
  "noticeSummary",
  "noticeSeq",
  "questions",
  "messages",
  "activity",
  "limits",
]

function stableDetailValue(value) {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) {
    return value.map((entry) => {
      const next = stableDetailValue(entry)
      return next === undefined ? null : next
    })
  }
  const out = {}
  for (const key of Object.keys(value).sort()) {
    const next = stableDetailValue(value[key])
    if (next !== undefined) out[key] = next
  }
  return out
}

function detailPoolChildRows(data, pool) {
  const children = Array.isArray(data.children) ? data.children : []
  const rows = Array.isArray(pool) ? pool : []
  return children.map((id) => {
    const kid = rows.find((entry) => entry !== null && typeof entry === "object" && entry.id === id)
    if (kid === undefined) return { id, present: false, state: null, text: null }
    return { id: kid.id, present: true, state: kid.state, text: kid.text }
  })
}

export function detailRenderKey(data, pool) {
  const source = data !== null && typeof data === "object" ? data : {}
  const selected = {}
  for (const key of DETAIL_RENDER_FIELDS) {
    const value = stableDetailValue(source[key])
    if (value !== undefined) selected[key] = value
  }
  selected.poolChildren = stableDetailValue(detailPoolChildRows(source, pool))
  return JSON.stringify(stableDetailValue(selected))
}

function sectionKeyOf(node) {
  return node && node.dataset && typeof node.dataset.section === "string" ? node.dataset.section : ""
}

function sameDetailSection(existing, candidate) {
  if (!existing || !candidate) return false
  return focusNodeSignature(existing) === focusNodeSignature(candidate)
}

function sectionParent(node) {
  return node ? node.parentElement || node.parentNode || null : null
}

function removeSectionNode(node) {
  if (!node) return
  if (typeof node.remove === "function") {
    node.remove()
    return
  }
  const parent = sectionParent(node)
  if (parent && typeof parent.removeChild === "function") parent.removeChild(node)
}

function replaceSectionNode(oldNode, nextNode) {
  const parent = sectionParent(oldNode)
  if (!parent || !nextNode) return
  if (typeof parent.insertBefore === "function") parent.insertBefore(nextNode, oldNode)
  else if (typeof parent.appendChild === "function") parent.appendChild(nextNode)
  removeSectionNode(oldNode)
}

function sameSiblingBefore(want, reference, container) {
  const kids = Array.from(container.children ?? [])
  const wantAt = kids.indexOf(want)
  const refAt = kids.indexOf(reference)
  return wantAt >= 0 && refAt >= 0 && wantAt + 1 === refAt
}

function placeWithoutAnchor(container, desired) {
  for (let index = 0; index < desired.length; index += 1) {
    const want = desired[index]
    if (container.children[index] === want) continue
    if (sectionParent(want) === container) removeSectionNode(want)
    container.insertBefore(want, container.children[index] ?? null)
  }
}

function placeAroundAnchor(container, desired, anchor) {
  const at = desired.indexOf(anchor)
  const before = at > 0 ? desired.slice(0, at) : []
  const after = at >= 0 ? desired.slice(at + 1) : desired
  for (let index = before.length - 1; index >= 0; index -= 1) {
    const want = before[index]
    const reference = index + 1 < before.length ? before[index + 1] : anchor
    if (sameSiblingBefore(want, reference, container)) continue
    if (sectionParent(want) === container) removeSectionNode(want)
    container.insertBefore(want, reference)
  }
  for (let index = after.length - 1; index >= 0; index -= 1) {
    const want = after[index]
    if (index === after.length - 1) {
      const kids = Array.from(container.children ?? [])
      if (kids[kids.length - 1] === want) continue
      if (sectionParent(want) === container) removeSectionNode(want)
      if (typeof container.appendChild === "function") container.appendChild(want)
      else container.insertBefore(want, null)
      continue
    }
    const reference = after[index + 1]
    if (sameSiblingBefore(want, reference, container)) continue
    if (sectionParent(want) === container) removeSectionNode(want)
    container.insertBefore(want, reference)
  }
}

function placeSections(container, desired, anchor) {
  const current = Array.from(container.children ?? [])
  if (current.length === desired.length && current.every((child, index) => child === desired[index])) return
  const locked = anchor && sectionParent(anchor) === container && desired.includes(anchor) ? anchor : null
  if (locked === null) placeWithoutAnchor(container, desired)
  else placeAroundAnchor(container, desired, locked)
}

export function syncDetailSections(container, item, pool, fold, options = {}) {
  if (!container) return
  const opts = options !== null && typeof options === "object" ? options : {}
  const existing = new Map()
  for (const node of Array.from(container.children ?? [])) {
    const key = sectionKeyOf(node)
    if (key !== "" && !existing.has(key)) existing.set(key, node)
  }
  const progress = syncProgressSection(existing.get("progress") || null, item, opts)
  const candidates = detailSections(item, pool, fold, { ...opts, progressNode: progress })
  const desired = []
  const desiredSet = new Set()
  for (const candidate of candidates) {
    const key = sectionKeyOf(candidate)
    if (key === "") {
      desired.push(candidate)
      desiredSet.add(candidate)
      continue
    }
    if (key === "progress") {
      const node = progress !== null && progress !== undefined ? progress : candidate
      desired.push(node)
      desiredSet.add(node)
      continue
    }
    const old = existing.get(key)
    if (old !== undefined && sameDetailSection(old, candidate)) {
      desired.push(old)
      desiredSet.add(old)
      continue
    }
    if (old !== undefined) {
      replaceSectionNode(old, candidate)
      desired.push(candidate)
      desiredSet.add(candidate)
      continue
    }
    desired.push(candidate)
    desiredSet.add(candidate)
  }
  for (const child of Array.from(container.children ?? [])) {
    if (!desiredSet.has(child)) removeSectionNode(child)
  }
  const anchor = progress !== null && progress !== undefined && desiredSet.has(progress) ? progress : null
  placeSections(container, desired, anchor)
}
