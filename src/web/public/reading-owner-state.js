export function ownershipFromPosition(position) {
  if (!position || typeof position !== "object") return null
  return {
    ownerId: typeof position.ownerId === "string" ? position.ownerId : "",
    ownerEpoch: typeof position.ownerEpoch === "number" && Number.isInteger(position.ownerEpoch) && position.ownerEpoch >= 0 ? position.ownerEpoch : 0,
    ownerSince: typeof position.ownerSince === "string" ? position.ownerSince : null,
    ownerHeartbeatAt: typeof position.ownerHeartbeatAt === "string" ? position.ownerHeartbeatAt : null,
    ownerLeaseExpiresAt: typeof position.ownerLeaseExpiresAt === "string" ? position.ownerLeaseExpiresAt : null,
    ownerActive: position.ownerActive === true,
  }
}

export function leaseLive(ownership, now = Date.now()) {
  if (!ownership || ownership.ownerActive !== true || ownership.ownerId === "") return false
  const until = Date.parse(ownership.ownerLeaseExpiresAt || "")
  return Number.isFinite(until) && until > now
}

export function hasActiveOwner(ownership, now = Date.now()) {
  return leaseLive(ownership, now)
}

export function sameOwnership(left, right) {
  return (
    left.ownerId === right.ownerId &&
    left.ownerEpoch === right.ownerEpoch &&
    left.ownerSince === right.ownerSince &&
    left.ownerHeartbeatAt === right.ownerHeartbeatAt &&
    left.ownerLeaseExpiresAt === right.ownerLeaseExpiresAt &&
    left.ownerActive === right.ownerActive
  )
}

export function ownershipTransition(previous, next, selfId, now = Date.now()) {
  if (!next) return { stale: true, ownership: previous }
  if (next.ownerEpoch < previous.ownerEpoch) return { stale: true, ownership: previous }
  if (next.ownerEpoch === previous.ownerEpoch && next.ownerId !== previous.ownerId && next.ownerId !== "" && previous.ownerId !== "") {
    return { stale: true, ownership: previous }
  }
  const wasOwner = previous.ownerId === selfId && leaseLive(previous, now)
  const nowOwner = next.ownerId === selfId && leaseLive(next, now)
  const changed = !sameOwnership(previous, next)
  return {
    stale: false,
    changed,
    previous,
    ownership: next,
    wasOwner,
    nowOwner,
    demoted: wasOwner && !nowOwner,
    acquired: nowOwner && !wasOwner,
  }
}
