export const SMOOTH_FOLLOW_MIN_MS = 180
export const SMOOTH_FOLLOW_MAX_MS = 1100
export const SMOOTH_FOLLOW_BASE_MS = 180
export const SMOOTH_FOLLOW_SCALE_MS = 260
export const SMOOTH_FOLLOW_MAX_AVG_SPEED_PX_S = 5200

export function smoothFollowDuration(distancePx, viewportHeightPx) {
  const distance = Math.abs(Number(distancePx))
  if (!Number.isFinite(distance) || distance <= 0) return 0
  const height = Number(viewportHeightPx)
  const scale = Number.isFinite(height) && height > 0 ? Math.max(280, Math.min(1600, height)) : 600
  const curve = SMOOTH_FOLLOW_BASE_MS + SMOOTH_FOLLOW_SCALE_MS * Math.log2(1 + distance / (scale * 0.75))
  const speedCap = (distance / SMOOTH_FOLLOW_MAX_AVG_SPEED_PX_S) * 1000
  return Math.min(SMOOTH_FOLLOW_MAX_MS, Math.max(SMOOTH_FOLLOW_MIN_MS, curve, speedCap))
}

export function smoothFollowEase(progress) {
  const value = Number(progress)
  const clamped = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
  return 0.5 - 0.5 * Math.cos(Math.PI * clamped)
}

export function smoothFollowMaxStep(viewportHeightPx) {
  const height = Number(viewportHeightPx)
  const scale = Number.isFinite(height) && height > 0 ? height : 600
  return Math.max(18, Math.min(150, scale * 0.16))
}
