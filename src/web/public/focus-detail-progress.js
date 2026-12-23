import { focusNodeSignature } from "./focus-sync.js"

function sameProgressNode(existing, candidate) {
  if (!existing || !candidate) return false
  return focusNodeSignature(existing) === focusNodeSignature(candidate)
}

function detachProgressNode(node) {
  if (!node) return
  if (typeof node.remove === "function") {
    node.remove()
    return
  }
  const parent = node.parentElement || node.parentNode
  if (parent && typeof parent.removeChild === "function") parent.removeChild(node)
}

function replaceProgressNode(oldNode, nextNode) {
  const parent = oldNode && (oldNode.parentElement || oldNode.parentNode)
  if (!parent || !nextNode) return
  if (typeof parent.insertBefore === "function") parent.insertBefore(nextNode, oldNode)
  else if (typeof parent.appendChild === "function") parent.appendChild(nextNode)
  detachProgressNode(oldNode)
}

function appendProgressNode(parent, node) {
  if (!parent || !node) return
  if (typeof parent.appendChild === "function") parent.appendChild(node)
  else if (typeof parent.insertBefore === "function") parent.insertBefore(node, null)
}

function syncProgressChild(box, selector, candidate, reference) {
  const old = typeof box.querySelector === "function" ? box.querySelector(selector) : null
  if (old === null) {
    if (candidate !== null) {
      if (reference && typeof box.insertBefore === "function") box.insertBefore(candidate, reference)
      else appendProgressNode(box, candidate)
    }
    return candidate
  }
  if (candidate === null) {
    detachProgressNode(old)
    return null
  }
  if (sameProgressNode(old, candidate)) return old
  replaceProgressNode(old, candidate)
  return candidate
}

function sameStageStatus(existing, candidate, rolling) {
  if (!existing || !candidate) return false
  const hasRoll = Boolean(existing.classList && existing.classList.contains("is-roll"))
  if (hasRoll !== (rolling === true)) return false
  const oldGhost = typeof existing.querySelector === "function" && existing.querySelector(".focus-percent-ghost") !== null
  const nextGhost = typeof candidate.querySelector === "function" && candidate.querySelector(".focus-percent-ghost") !== null
  if (oldGhost !== nextGhost) return false
  return sameProgressNode(existing, candidate)
}

function stageReplaceOptions(progress, options) {
  const opts = options !== null && typeof options === "object" ? options : {}
  const prev = opts.prev
  const nextPrev = prev && typeof prev === "object" && prev.stage === progress.key ? { ...prev, stage: "" } : prev
  return { ...opts, stageBar: null, prev: nextPrev }
}

function syncStageStatus(stagesBox, progress, options, api) {
  const old = typeof stagesBox.querySelector === "function" ? stagesBox.querySelector(".focus-detail-stage-status") : null
  const candidate = api.status(progress, options)
  const rolling = options !== null && typeof options === "object" && options.rolling === true
  if (old !== null && sameStageStatus(old, candidate, rolling)) return
  if (old !== null) replaceProgressNode(old, candidate)
  else appendProgressNode(stagesBox, candidate)
}

function syncStageVisual(box, item, options, plan, api) {
  const stagesBox = box.querySelector(".focus-detail-stages")
  const legacy = box.querySelector(".focus-detail-plan")
  const progress = api.stageInfo(item)
  if (progress === null) {
    if (stagesBox !== null) detachProgressNode(stagesBox)
    if (plan === null) {
      if (legacy !== null) detachProgressNode(legacy)
      return
    }
    if (legacy !== null && sameProgressNode(legacy, plan)) return
    if (legacy !== null) replaceProgressNode(legacy, plan)
    else appendProgressNode(box, plan)
    return
  }
  if (stagesBox !== null) {
    const bar = stagesBox.querySelector(".focus-stage")
    const sameKey = bar !== null && bar.dataset !== undefined && bar.dataset.stage === progress.key
    if (sameKey) {
      syncStageStatus(stagesBox, progress, options, api)
      if (legacy !== null) detachProgressNode(legacy)
      return
    }
    const nextStages = api.stages(item, stageReplaceOptions(progress, options))
    replaceProgressNode(stagesBox, nextStages)
    if (legacy !== null) detachProgressNode(legacy)
    return
  }
  const nextStages = api.stages(item, stageReplaceOptions(progress, options))
  if (legacy !== null) replaceProgressNode(legacy, nextStages)
  else appendProgressNode(box, nextStages)
}

function syncProgressSectionDom(existingSection, item, options, api) {
  const opts = options !== null && typeof options === "object" ? options : {}
  if (!existingSection || typeof existingSection !== "object") return api.create(item, opts)
  const box = typeof existingSection.querySelector === "function" ? existingSection.querySelector(".focus-detail-progress") : null
  if (box === null) return api.create(item, opts)
  const line = api.line(item)
  const summary = api.summary(item)
  const progress = api.stageInfo(item)
  const plan = progress === null ? api.plan(item) : null
  if (line === null && summary === null && progress === null && plan === null) return null
  const oldSummary = box.querySelector(".focus-detail-stage-summary")
  const visual = box.querySelector(".focus-detail-stages") || box.querySelector(".focus-detail-plan")
  syncProgressChild(box, ".focus-detail-progress-line", line, oldSummary || visual)
  syncProgressChild(box, ".focus-detail-stage-summary", summary, box.querySelector(".focus-detail-stages") || box.querySelector(".focus-detail-plan"))
  syncStageVisual(box, item, opts, plan, api)
  return existingSection
}

export { syncProgressSectionDom }
