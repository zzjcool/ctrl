const STICK_GAP_PX = 4

function clamp01(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.max(0, Math.min(1, number))
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

function textOf(value) {
  return typeof value === "string" ? value : ""
}

export function emptyReadingPosition(sessionId = "main") {
  return {
    sessionId,
    revision: 0,
    anchor: null,
    atBottom: true,
    scrollRatio: null,
    seenThroughSeq: null,
    latestSeq: null,
    latestAt: null,
    updatedAt: null,
    origin: { deviceId: "", tabId: "" },
    ownerId: "",
    ownerEpoch: 0,
    ownerSince: null,
    ownerHeartbeatAt: null,
    ownerLeaseExpiresAt: null,
    ownerActive: false,
  }
}

function normalizeSeq(raw) {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return null
  return raw
}

function normalizeAnchor(raw) {
  if (!raw || typeof raw !== "object") return null
  const seq = raw.seq
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) return null
  const offset = typeof raw.offsetRatio === "number" && Number.isFinite(raw.offsetRatio) ? clamp01(raw.offsetRatio) : 0
  return { seq, offsetRatio: offset }
}

export function normalizeReadingPosition(raw) {
  if (!raw || typeof raw !== "object") return null
  if (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision < 0) return null
  const origin = raw.origin && typeof raw.origin === "object" ? raw.origin : {}
  const scroll = typeof raw.scrollRatio === "number" && Number.isFinite(raw.scrollRatio) ? clamp01(raw.scrollRatio) : null
  const ownerEpoch = typeof raw.ownerEpoch === "number" && Number.isInteger(raw.ownerEpoch) && raw.ownerEpoch >= 0 ? raw.ownerEpoch : 0
  const anchor = normalizeAnchor(raw.anchor)
  const seenThroughSeq = normalizeSeq(raw.seenThroughSeq) ?? (anchor ? anchor.seq : null)
  return {
    sessionId: typeof raw.sessionId === "string" && raw.sessionId !== "" ? raw.sessionId : "main",
    revision: raw.revision,
    anchor,
    atBottom: raw.atBottom === true,
    scrollRatio: scroll,
    seenThroughSeq,
    latestSeq: normalizeSeq(raw.latestSeq),
    latestAt: typeof raw.latestAt === "string" && raw.latestAt !== "" ? raw.latestAt : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    origin: { deviceId: textOf(origin.deviceId), tabId: textOf(origin.tabId) },
    ownerId: textOf(raw.ownerId),
    ownerEpoch,
    ownerSince: typeof raw.ownerSince === "string" ? raw.ownerSince : null,
    ownerHeartbeatAt: typeof raw.ownerHeartbeatAt === "string" ? raw.ownerHeartbeatAt : null,
    ownerLeaseExpiresAt: typeof raw.ownerLeaseExpiresAt === "string" ? raw.ownerLeaseExpiresAt : null,
    ownerActive: raw.ownerActive === true,
  }
}

export function updatedAtMsOf(position) {
  if (!position || typeof position !== "object") return null
  if (typeof position.updatedAt !== "string" || position.updatedAt === "") return null
  const parsed = Date.parse(position.updatedAt)
  return Number.isFinite(parsed) ? parsed : null
}

export function compareReadingRecency(left, right) {
  if (!left && !right) return 0
  if (!left) return -1
  if (!right) return 1
  const leftRevision = Number.isInteger(left.revision) && left.revision >= 0 ? left.revision : 0
  const rightRevision = Number.isInteger(right.revision) && right.revision >= 0 ? right.revision : 0
  if (leftRevision !== rightRevision) return leftRevision > rightRevision ? 1 : -1
  const leftMs = updatedAtMsOf(left)
  const rightMs = updatedAtMsOf(right)
  if (leftMs !== null && rightMs !== null && leftMs !== rightMs) return leftMs > rightMs ? 1 : -1
  const leftEpoch = Number.isInteger(left.ownerEpoch) && left.ownerEpoch >= 0 ? left.ownerEpoch : 0
  const rightEpoch = Number.isInteger(right.ownerEpoch) && right.ownerEpoch >= 0 ? right.ownerEpoch : 0
  if (leftEpoch !== rightEpoch) return leftEpoch > rightEpoch ? 1 : -1
  return 0
}

export function isNewerReadingPosition(candidate, reference) {
  return compareReadingRecency(candidate, reference) > 0
}

export function isOlderReadingPosition(candidate, reference) {
  return compareReadingRecency(candidate, reference) < 0
}

export function positionKey(position) {
  if (!position) return ""
  const anchor = position.anchor
  const anchorPart = anchor ? `${anchor.seq}:${round4(anchor.offsetRatio)}` : "n:0"
  const ratioPart = typeof position.scrollRatio === "number" && Number.isFinite(position.scrollRatio) ? String(round4(position.scrollRatio)) : "n"
  const seen = effectiveSeenSeq(position)
  return `${anchorPart}:${position.atBottom === true ? 1 : 0}:${ratioPart}:${seen === null ? "n" : seen}`
}

export function effectiveSeenSeq(position) {
  if (!position || typeof position !== "object") return null
  const explicit = normalizeSeq(position.seenThroughSeq)
  if (explicit !== null) return explicit
  const anchorSeq = position.anchor && typeof position.anchor.seq === "number" && Number.isInteger(position.anchor.seq) && position.anchor.seq >= 0 ? position.anchor.seq : null
  return anchorSeq
}

export function isLegacyAnchorless(position) {
  if (!position || typeof position !== "object") return false
  if (position.revision <= 0 || position.atBottom !== true) return false
  if (position.anchor !== null && position.anchor !== undefined) return false
  return position.seenThroughSeq === null || position.seenThroughSeq === undefined
}

export function freshSeenFloor(position) {
  if (!position || position.atBottom !== true || position.seenThroughSeq !== null) return null
  if (position.latestSeq === null || position.latestSeq === undefined) return null
  if (hasUnreadAfter(position, position.latestSeq)) return null
  return position.latestSeq
}

function legacyNewerThanSaved(position, latestAt) {
  const raw = latestAt === undefined ? position.latestAt : latestAt
  if (typeof raw !== "string" || raw === "") return true
  if (typeof position.updatedAt !== "string" || position.updatedAt === "") return true
  const latestMs = Date.parse(raw)
  const savedMs = Date.parse(position.updatedAt)
  if (!Number.isFinite(latestMs) || !Number.isFinite(savedMs)) return true
  return latestMs > savedMs
}

export function hasUnreadAfter(position, latestSeq, latestAt) {
  const latest = normalizeSeq(latestSeq)
  if (!position || latest === null) return false
  if (isLegacyAnchorless(position)) return latest > 0 && legacyNewerThanSaved(position, latestAt)
  const seen = effectiveSeenSeq(position)
  if (seen === null) return false
  return latest > seen
}

function localPendingAllowed(server, local, options) {
  if (!local || options.pending !== true) return false
  const selfClientId = typeof options.selfClientId === "string" ? options.selfClientId : ""
  const selfOrigin = options.selfOrigin && typeof options.selfOrigin === "object" ? options.selfOrigin : null
  if (selfOrigin && (local.origin.deviceId !== selfOrigin.deviceId || local.origin.tabId !== selfOrigin.tabId)) return false
  if (server && server.ownerActive === true && server.ownerId !== "" && server.ownerId !== selfClientId) return false
  if (server && local.revision < server.revision) return false
  if (server && server.anchor && !local.anchor) return false
  return !server || local.revision >= server.revision
}

export function chooseReadingPosition(serverRaw, localRaw, rawOptions = {}) {
  const server = normalizeReadingPosition(serverRaw)
  const local = normalizeReadingPosition(localRaw)
  const options = { ...rawOptions, pending: Boolean(localRaw && typeof localRaw === "object" && localRaw.pending === true) }
  if (!server && !local) return { position: emptyReadingPosition(), source: "default" }
  const selfClientId = typeof options.selfClientId === "string" ? options.selfClientId : ""
  if (server && server.ownerActive === true && server.ownerId !== "" && server.ownerId !== selfClientId) {
    return { position: server, source: "server" }
  }
  const localBlocked = Boolean(local && options.pending === true && !localPendingAllowed(server, local, options))
  if (local && !localBlocked && options.pending === true) return { position: local, source: "local" }
  if (server && local && !localBlocked) {
    if (server.revision > local.revision) return { position: server, source: "server" }
    if (local.revision > server.revision) return { position: local, source: "local" }
    const serverMs = updatedAtMsOf(server)
    const localMs = updatedAtMsOf(local)
    if (localMs !== null && serverMs !== null && localMs > serverMs) return { position: local, source: "local" }
    if (serverMs !== null && localMs !== null && serverMs > localMs) return { position: server, source: "server" }
    return { position: server, source: "server" }
  }
  if (server && (!local || localBlocked)) return { position: server, source: "server" }
  if (local && !localBlocked) return { position: local, source: "local" }
  return { position: server || emptyReadingPosition(), source: server ? "server" : "default" }
}

function rowChildren(rows) {
  const out = []
  if (!rows) return out
  const children = rows.children
  if (children && typeof children.length === "number") {
    for (let index = 0; index < children.length; index += 1) {
      const child = typeof children.item === "function" ? children.item(index) : children[index]
      if (child) out.push(child)
    }
    return out
  }
  if (typeof rows.querySelectorAll === "function") {
    const found = rows.querySelectorAll(".row[data-seq]")
    for (const node of found) out.push(node)
  }
  return out
}

function rowInfo(node) {
  if (!node || !node.classList || !node.classList.contains("row")) return null
  if (node.classList.contains("row-pending") || node.classList.contains("row-optimistic") || node.classList.contains("row-partial")) return null
  if (!node.dataset || node.dataset.seq === undefined || node.dataset.seq === "") return null
  const seq = Number(node.dataset.seq)
  if (!Number.isInteger(seq) || seq < 0) return null
  if (node.isConnected === false) return null
  if (typeof node.getBoundingClientRect !== "function") return null
  const rect = node.getBoundingClientRect()
  if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.height)) return null
  return { node, seq, rect }
}

function timelineMeasure(timeline) {
  if (!timeline || timeline.isConnected === false) return null
  const scrollHeight = Number(timeline.scrollHeight)
  const clientHeight = Number(timeline.clientHeight)
  const scrollTop = Number(timeline.scrollTop)
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight) || !Number.isFinite(scrollTop)) return null
  if (scrollHeight <= 0 || clientHeight <= 0) return null
  const rawWidth = timeline.clientWidth
  if (typeof rawWidth === "number" && (!Number.isFinite(rawWidth) || rawWidth <= 0)) return null
  return { scrollHeight, clientHeight, scrollTop }
}

function timelineBox(timeline, clientHeight) {
  const box = typeof timeline.getBoundingClientRect === "function" ? timeline.getBoundingClientRect() : null
  if (!box || !Number.isFinite(box.top) || !Number.isFinite(box.bottom)) return null
  if (box.bottom <= box.top) return null
  if (typeof box.width === "number" && (!Number.isFinite(box.width) || box.width <= 0)) return null
  if (Number.isFinite(box.height) && box.height <= 0) return null
  return box
}

export function captureReadingPosition(timeline, rows) {
  if (!timeline || !rows) return null
  const m = timelineMeasure(timeline)
  if (!m) return null
  const { scrollHeight, clientHeight, scrollTop } = m
  const box = timelineBox(timeline, clientHeight)
  if (!box) return null
  const max = Math.max(0, scrollHeight - clientHeight)
  const scrollRatio = max > 0 ? clamp01(scrollTop / max) : 1
  if (scrollHeight - clientHeight - scrollTop <= STICK_GAP_PX) return { anchor: null, atBottom: true, scrollRatio }
  let chosen = null
  for (const node of rowChildren(rows)) {
    const info = rowInfo(node)
    if (!info || info.rect.height <= 0.5) continue
    const rect = info.rect
    if (rect.bottom <= box.top + 0.5 || rect.top >= box.bottom - 0.5) continue
    chosen = { seq: info.seq, offsetRatio: clamp01((box.top - rect.top) / rect.height) }
    break
  }
  return { anchor: chosen, atBottom: false, scrollRatio }
}

function viewportState(timeline) {
  const m = timelineMeasure(timeline)
  if (!m) return null
  const { scrollHeight, clientHeight, scrollTop } = m
  const box = timelineBox(timeline, clientHeight)
  if (!box) return null
  const max = Math.max(0, scrollHeight - clientHeight)
  const scrollRatio = max > 0 ? clamp01(scrollTop / max) : 1
  const atBottom = scrollHeight - clientHeight - scrollTop <= STICK_GAP_PX
  return { scrollRatio, atBottom, box }
}

function visibleRowInfos(rows, box) {
  const visible = []
  if (!rows || !box) return visible
  for (const node of rowChildren(rows)) {
    const info = rowInfo(node)
    if (!info || info.rect.height <= 0.5) continue
    if (info.rect.bottom <= box.top + 0.5 || info.rect.top >= box.bottom - 0.5) continue
    visible.push(info)
  }
  return visible
}

export function captureReadingSnapshot(timeline, rows) {
  if (!timeline || !rows) return null
  const state = viewportState(timeline)
  if (!state) return null
  const visible = visibleRowInfos(rows, state.box)
  const first = visible.length > 0 ? visible[0] : null
  let seenThroughSeq = null
  for (const info of visible) {
    if (seenThroughSeq === null || info.seq > seenThroughSeq) seenThroughSeq = info.seq
  }
  const anchor = first && state.box ? { seq: first.seq, offsetRatio: clamp01((state.box.top - first.rect.top) / first.rect.height) } : null
  return { anchor, atBottom: state.atBottom, scrollRatio: state.scrollRatio, seenThroughSeq }
}

export function maxDurableSeq(rows) {
  if (!rows) return null
  let max = null
  for (const node of rowChildren(rows)) {
    const info = rowInfo(node)
    if (!info) continue
    if (max === null || info.seq > max) max = info.seq
  }
  return max
}

export function countUnreadRows(rows, seenSeq) {
  const seen = normalizeSeq(seenSeq)
  if (!rows || seen === null) return 0
  const seqs = new Set()
  for (const node of rowChildren(rows)) {
    if (node && node.dataset && (node.dataset.localSend === "true" || node.dataset.localSend === "1")) continue
    const info = rowInfo(node)
    if (info && info.seq > seen) seqs.add(info.seq)
  }
  return seqs.size
}

export function pickRowForAnchor(rows, seq) {
  let exact = null
  let nearest = null
  let maxSeq = -Infinity
  for (const node of rowChildren(rows)) {
    const info = rowInfo(node)
    if (!info) continue
    if (info.seq > maxSeq) maxSeq = info.seq
    if (info.seq === seq) {
      exact = info
      break
    }
    const distance = Math.abs(info.seq - seq)
    if (nearest === null || distance < nearest.distance) nearest = { info, distance }
  }
  if (exact) return { kind: "row", info: exact, exact: true }
  if (maxSeq !== -Infinity && seq > maxSeq) return { kind: "bottom" }
  if (nearest) return { kind: "row", info: nearest.info, exact: false }
  return { kind: "none" }
}

export function resolveReadingTarget(timeline, rows, position) {
  const maxTop = Math.max(0, Number(timeline.scrollHeight) - Number(timeline.clientHeight))
  if (position.anchor && Number.isInteger(position.anchor.seq)) {
    const picked = pickRowForAnchor(rows, position.anchor.seq)
    if (picked.kind === "bottom") return { kind: "bottom" }
    if (picked.kind === "row") {
      const rect = picked.info.rect
      const box = typeof timeline.getBoundingClientRect === "function" ? timeline.getBoundingClientRect() : null
      const boxTop = box && Number.isFinite(box.top) ? box.top : 0
      const ratio = clamp01(position.anchor.offsetRatio)
      const delta = rect.top - boxTop + ratio * rect.height
      const scrollTop = Math.max(0, Math.min(maxTop, Number(timeline.scrollTop) + delta))
      return { kind: "anchor", node: picked.info.node, seq: picked.info.seq, offsetRatio: ratio, scrollTop }
    }
  }
  if (typeof position.scrollRatio === "number" && Number.isFinite(position.scrollRatio)) {
    return { kind: "ratio", scrollTop: clamp01(position.scrollRatio) * maxTop }
  }
  return { kind: "bottom" }
}
