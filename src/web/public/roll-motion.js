export const ROLL_EASING = "cubic-bezier(0.333333, 1, 0.666667, 1)"

export function cancelRecordAnimations(record) {
  const animations = record && Array.isArray(record.animations) ? record.animations : []
  for (const animation of animations) {
    if (animation && typeof animation.cancel === "function") {
      try { animation.cancel() } catch {}
    }
  }
  if (record) record.animations = []
}

export function animateStep(node, fromStep, toStep, duration) {
  if (!node || typeof node.animate !== "function") return null
  const inRunPanel = Boolean(node.closest && node.closest(".run-panel"))
  const token = inRunPanel ? "var(--space-run-row-line)" : "var(--text-micro)"
  const factor = (step) => (Number(step) * (inRunPanel ? 1 : 1.5)).toFixed(4)
  const value = (step) => `translateY(calc(${token} * ${factor(step)}))`
  return node.animate(
    [{ transform: value(fromStep) }, { transform: value(toStep) }],
    { duration, easing: ROLL_EASING, fill: "both" },
  )
}

function mod10(value) {
  return ((value % 10) + 10) % 10
}

function revealLeadingCell(desc, duration) {
  if (!desc.hidden || !desc.cell) return null
  if (mod10(desc.startCoord + desc.steps) === 0) return null
  if (desc.cell.classList && typeof desc.cell.classList.remove === "function") desc.cell.classList.remove("is-empty")
  return desc.cell.animate(
    [
      { opacity: 0, offset: 0 },
      { opacity: 0, offset: 0.45 },
      { opacity: 1, offset: 0.55 },
      { opacity: 1, offset: 1 },
    ],
    { duration, easing: "linear", fill: "both" },
  )
}

export function startCompositorWheels(record) {
  const plan = record && record.plan
  const descriptors = plan && Array.isArray(plan.descriptors) ? plan.descriptors : []
  const moving = descriptors.filter((desc) => desc.kind === "digit" && desc.moving && desc.wheelEl)
  if (moving.some((desc) => Math.abs(desc.steps) > 9)) return null
  const animations = []
  for (const desc of moving) {
    const startT = ((desc.startCoord % 10) + 10) % 10 + 10
    const endT = startT + desc.steps
    const animation = animateStep(desc.wheelEl, -startT, -endT, record.tweenDuration)
    if (!animation) return null
    animations.push(animation)
    const reveal = revealLeadingCell(desc, record.tweenDuration)
    if (reveal) animations.push(reveal)
  }
  record.animations = animations
  return animations
}

export function finishCompositorRecord(record, render) {
  cancelRecordAnimations(record)
  record.tweenActive = false
  record.settling = false
  record.tweenStart = null
  record.plan = null
  record.timeline = null
  record.activeUnit = null
  record.rollPlan = null
  render()
  record.displayValue = record.tweenTo
}
