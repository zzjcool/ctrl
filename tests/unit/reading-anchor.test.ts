import assert from "node:assert/strict"
import { test } from "node:test"
const anchorModule = (await import(new URL("../../src/web/public/reading-anchor.js", import.meta.url).href)) as Record<string, any>

const { captureReadingPosition, captureReadingSnapshot, chooseReadingPosition, compareReadingRecency, countUnreadRows, effectiveSeenSeq, emptyReadingPosition, hasUnreadAfter, isLegacyAnchorless, maxDurableSeq, normalizeReadingPosition, positionKey, resolveReadingTarget } = anchorModule

function row(seq: number, top: number, height: number, classes: string[] = [], connected = true) {
  const names = new Set(["row", ...classes])
  return {
    classList: { contains: (name: string) => names.has(name) },
    dataset: { seq: String(seq) },
    isConnected: connected,
    getBoundingClientRect: () => ({ top, bottom: top + height, height, left: 0, right: 320, width: 320 }),
  }
}

function rowsOf(rows: unknown[]) {
  return { children: rows }
}

function timelineOf(scrollTop: number, scrollHeight: number, clientHeight: number, top = 100) {
  return {
    scrollTop,
    scrollHeight,
    clientHeight,
    getBoundingClientRect: () => ({ top, bottom: top + clientHeight, height: clientHeight, left: 0, right: 1280, width: 1280 }),
  }
}

test("capture picks the first intersecting row and records how far into it the fold sits", () => {
  const timeline = timelineOf(900, 3000, 600)
  const rows = rowsOf([
    row(10, 40, 80),
    row(11, 120, 100),
    row(12, 230, 100),
  ])
  const captured = captureReadingPosition(timeline, rows)
  assert.deepEqual(captured, { anchor: { seq: 10, offsetRatio: 0.75 }, atBottom: false, scrollRatio: 900 / 2400 })
  const atEdge = captureReadingPosition(timelineOf(0, 3000, 600), rowsOf([row(1, 104, 100), row(2, 204, 100)]))
  assert.deepEqual(atEdge.anchor, { seq: 1, offsetRatio: 0 })
})

test("capture keeps a row crossing the top fold as an inline ratio fallback", () => {
  const timeline = timelineOf(900, 3000, 600)
  const rows = rowsOf([row(7, 40, 80), row(8, 900, 100)])
  const captured = captureReadingPosition(timeline, rows)
  assert.deepEqual(captured.anchor, { seq: 7, offsetRatio: 0.75 })
  assert.equal(captured.atBottom, false)
})

test("capture clamps ratios and ignores pending, optimistic, partial and disconnected rows", () => {
  const timeline = timelineOf(600, 3000, 600)
  const rows = rowsOf([
    row(1, 120, 100, ["row-pending"]),
    row(2, 120, 100, ["row-optimistic"]),
    row(3, 120, 100, ["row-partial"]),
    row(4, 120, 100, [], false),
    row(5, 20, 100),
  ])
  const captured = captureReadingPosition(timeline, rows)
  assert.equal(captured.anchor.seq, 5)
  assert.ok(captured.anchor.offsetRatio <= 1 && captured.anchor.offsetRatio >= 0)
})

test("capture marks atBottom within the stick gap and falls back to scrollRatio when no row is visible", () => {
  const bottom = captureReadingPosition(timelineOf(2398, 3000, 600), rowsOf([]))
  assert.deepEqual(bottom, { anchor: null, atBottom: true, scrollRatio: 2398 / 2400 })
  const gap = captureReadingPosition(timelineOf(1400, 3000, 600), rowsOf([]))
  assert.deepEqual(gap, { anchor: null, atBottom: false, scrollRatio: 1400 / 2400 })
})

test("normalize validates payloads and chooseReadingPosition keeps newer server ownership over stale local pending", () => {
  assert.equal(normalizeReadingPosition(null), null)
  assert.equal(normalizeReadingPosition({ revision: -1 }), null)
  assert.equal(normalizeReadingPosition({ revision: 1.5 }), null)
  const normalized = normalizeReadingPosition({ sessionId: "", revision: 2, anchor: { seq: 9, offsetRatio: 2 }, atBottom: false, scrollRatio: -1, updatedAt: "2026-01-01T00:00:00.000Z", origin: { deviceId: "a", tabId: "b" } })
  assert.deepEqual(normalized, { sessionId: "main", revision: 2, anchor: { seq: 9, offsetRatio: 1 }, atBottom: false, scrollRatio: 0, seenThroughSeq: 9, latestSeq: null, latestAt: null, updatedAt: "2026-01-01T00:00:00.000Z", origin: { deviceId: "a", tabId: "b" }, ownerId: "", ownerEpoch: 0, ownerSince: null, ownerHeartbeatAt: null, ownerLeaseExpiresAt: null, ownerActive: false })
  const server = { revision: 3, atBottom: false, anchor: { seq: 30, offsetRatio: 0.5 }, scrollRatio: 0.5 }
  const local = { revision: 2, atBottom: false, anchor: { seq: 20, offsetRatio: 0.5 }, scrollRatio: 0.5 }
  assert.equal(chooseReadingPosition(server, local).source, "server")
  assert.equal(chooseReadingPosition(server, local).position.anchor.seq, 30)
  assert.equal(chooseReadingPosition(server, { ...local, pending: true }).source, "server")
  const sameRevision = { ...server, anchor: { seq: 20, offsetRatio: 0.5 } }
  const selfOrigin = { deviceId: "a", tabId: "b" }
  const serverAtBottom = { revision: 3, atBottom: true, anchor: null, scrollRatio: 1, ownerId: "dev-reset:tab-reset", ownerEpoch: 1, ownerActive: true, origin: { deviceId: "dev-reset", tabId: "tab-reset" } }
  const pendingLocal = { ...local, revision: 3, pending: true, origin: selfOrigin }
  const stalePending = { ...pendingLocal, revision: 2 }
  assert.equal(chooseReadingPosition(server, stalePending, { selfOrigin, selfClientId: "a:b" }).source, "server")
  assert.equal(chooseReadingPosition(serverAtBottom, pendingLocal, { selfOrigin, selfClientId: "a:b" }).source, "server")
  assert.equal(chooseReadingPosition(sameRevision, pendingLocal, { selfOrigin, selfClientId: "a:b" }).source, "local")
  assert.equal(chooseReadingPosition({ revision: 0, atBottom: true }, { revision: 4, atBottom: false, anchor: { seq: 5, offsetRatio: 0.2 } }).position.anchor.seq, 5)
  assert.deepEqual(chooseReadingPosition(null, null).position, emptyReadingPosition())
})

test("positionKey changes with anchor, inline ratio, bottom flag and scroll ratio", () => {
  const base = { atBottom: false, anchor: { seq: 5, offsetRatio: 0.25 }, scrollRatio: 0.4 }
  assert.equal(positionKey(base), positionKey({ ...base, anchor: { seq: 5, offsetRatio: 0.25001 }, scrollRatio: 0.40001 }))
  assert.notEqual(positionKey(base), positionKey({ ...base, anchor: { seq: 6, offsetRatio: 0.25 } }))
  assert.notEqual(positionKey(base), positionKey({ ...base, anchor: { seq: 5, offsetRatio: 0.5 } }))
  assert.notEqual(positionKey(base), positionKey({ ...base, atBottom: true }))
  assert.notEqual(positionKey(base), positionKey({ ...base, scrollRatio: 0.6 }))
  assert.equal(positionKey(null), "")
})

test("resolveReadingTarget restores exact seq plus inline ratio across viewport shapes", () => {
  const desktop = resolveReadingTarget(timelineOf(900, 3000, 600), rowsOf([row(11, 130, 100)]), { anchor: { seq: 11, offsetRatio: 0.25 }, atBottom: false, scrollRatio: 0.4 })
  assert.equal(desktop.kind, "anchor")
  assert.equal(desktop.seq, 11)
  assert.equal(desktop.scrollTop, 955)
  const mobile = resolveReadingTarget(timelineOf(500, 4200, 800, 60), rowsOf([row(11, 150, 200)]), { anchor: { seq: 11, offsetRatio: 0.25 }, atBottom: false, scrollRatio: 0.4 })
  assert.equal(mobile.kind, "anchor")
  assert.equal(mobile.scrollTop, 640)
})

test("resolveReadingTarget falls back to the nearest seq when trimmed, bottom when beyond the tail, and scrollRatio without rows", () => {
  const rows = rowsOf([row(20, 100, 100), row(30, 300, 100), row(40, 500, 100)])
  const trimmed = resolveReadingTarget(timelineOf(200, 3000, 600), rows, { anchor: { seq: 26, offsetRatio: 0.5 }, atBottom: false, scrollRatio: 0.1 })
  assert.equal(trimmed.kind, "anchor")
  assert.equal(trimmed.seq, 30)
  assert.equal(trimmed.scrollTop, 450)
  const future = resolveReadingTarget(timelineOf(200, 3000, 600), rows, { anchor: { seq: 99, offsetRatio: 0.5 }, atBottom: false, scrollRatio: 0.1 })
  assert.deepEqual(future, { kind: "bottom" })
  const ratio = resolveReadingTarget(timelineOf(200, 3000, 600), rowsOf([]), { anchor: { seq: 5, offsetRatio: 0.5 }, atBottom: false, scrollRatio: 0.25 })
  assert.deepEqual(ratio, { kind: "ratio", scrollTop: 600 })
  const bottom = resolveReadingTarget(timelineOf(200, 3000, 600), rowsOf([]), { anchor: null, atBottom: true, scrollRatio: null })
  assert.deepEqual(bottom, { kind: "bottom" })
})

test("captureReadingSnapshot persists a concrete anchor and seenThroughSeq even at bottom", () => {
  const timeline = timelineOf(2398, 3000, 600)
  const rows = rowsOf([row(10, -100, 100), row(11, 40, 120), row(12, 180, 100), row(13, 300, 100), row(14, 420, 100)])
  const bottom = captureReadingSnapshot(timeline, rows)
  assert.equal(bottom.atBottom, true)
  assert.deepEqual(bottom.anchor, { seq: 11, offsetRatio: 0.5 })
  assert.equal(bottom.seenThroughSeq, 14)
  const mid = captureReadingSnapshot(timelineOf(900, 3000, 600), rowsOf([row(10, 40, 80), row(11, 120, 100), row(12, 230, 100)]))
  assert.equal(mid.atBottom, false)
  assert.deepEqual(mid.anchor, { seq: 10, offsetRatio: 0.75 })
  assert.equal(mid.seenThroughSeq, 12)
  assert.equal(maxDurableSeq(rows), 14)
  assert.equal(countUnreadRows(rows, 11), 3)
  assert.equal(effectiveSeenSeq({ anchor: { seq: 9, offsetRatio: 0 }, seenThroughSeq: 14 }), 14)
})

test("hasUnreadAfter flags new messages beyond seenThroughSeq and legacy anchorless positions", () => {
  const saved = { revision: 4, atBottom: true, anchor: { seq: 30, offsetRatio: 0.5 }, seenThroughSeq: 35 }
  assert.equal(hasUnreadAfter(saved, 35), false)
  assert.equal(hasUnreadAfter(saved, 38), true)
  assert.equal(hasUnreadAfter({ ...saved, seenThroughSeq: null }, 30), false)
  assert.equal(hasUnreadAfter({ ...saved, seenThroughSeq: null }, 35), true)
  const legacy = { revision: 4, atBottom: true, anchor: null, seenThroughSeq: null }
  assert.equal(isLegacyAnchorless(legacy), true)
  assert.equal(hasUnreadAfter(legacy, 0), false)
  assert.equal(hasUnreadAfter(legacy, 12), true)
  const staleLegacy = { ...legacy, updatedAt: "2026-01-01T00:00:00.000Z" }
  assert.equal(hasUnreadAfter(staleLegacy, 12, "2026-01-02T00:00:00.000Z"), true)
  assert.equal(hasUnreadAfter(staleLegacy, 12, "2025-12-31T23:59:59.000Z"), false)
  const fresh = { revision: 0, atBottom: true, anchor: null, seenThroughSeq: null }
  assert.equal(isLegacyAnchorless(fresh), false)
  assert.equal(hasUnreadAfter(fresh, 12), false)
})


test("zero-size hidden timelines and invalid boxes never capture atBottom or a null-anchor cursor", () => {
  const hidden = {
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    clientWidth: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0 }),
  }
  const rows = rowsOf([row(1, 100, 100)])
  assert.equal(captureReadingPosition(hidden, rows), null)
  assert.equal(captureReadingSnapshot(hidden, rows), null)
  const collapsedWidth = { ...timelineOf(900, 3000, 600), clientWidth: 0 }
  assert.equal(captureReadingPosition(collapsedWidth, rows), null)
  assert.equal(captureReadingSnapshot(collapsedWidth, rows), null)
  const zeroBox = { ...timelineOf(900, 3000, 600), getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0 }) }
  assert.equal(captureReadingPosition(zeroBox, rows), null)
  assert.equal(captureReadingSnapshot(zeroBox, rows), null)
  const tinyHeight = { ...timelineOf(900, 3000, 600), clientHeight: 0 }
  assert.equal(captureReadingSnapshot(tinyHeight, rows), null)
})

test("chooseReadingPosition compares revision then updatedAt and protects newer local records", () => {
  const selfOrigin = { deviceId: "a", tabId: "b" }
  const older = { revision: 4, atBottom: false, anchor: { seq: 10, offsetRatio: 0.5 }, scrollRatio: 0.2, updatedAt: "2026-01-01T00:00:00.000Z", origin: selfOrigin }
  const newer = { ...older, anchor: { seq: 20, offsetRatio: 0.5 }, updatedAt: "2026-01-01T00:00:05.000Z" }
  assert.equal(chooseReadingPosition(older, newer, { selfOrigin, selfClientId: "a:b" }).source, "local")
  assert.equal(chooseReadingPosition(newer, older, { selfOrigin, selfClientId: "a:b" }).source, "server")
  const higherRevisionOlderTime = { revision: 5, atBottom: true, anchor: { seq: 30, offsetRatio: 0.5 }, scrollRatio: 1, updatedAt: "2025-12-31T23:59:59.000Z", origin: selfOrigin }
  assert.equal(chooseReadingPosition(higherRevisionOlderTime, newer, { selfOrigin, selfClientId: "a:b" }).source, "server")
  const badTimeServer = { ...older, updatedAt: "not-a-date" }
  const badTimeLocal = { ...newer, updatedAt: "also-bad" }
  assert.equal(chooseReadingPosition(badTimeServer, badTimeLocal, { selfOrigin, selfClientId: "a:b" }).source, "server")
  assert.equal(chooseReadingPosition(badTimeServer, { ...badTimeLocal, pending: true }, { selfOrigin, selfClientId: "a:b" }).source, "local")
  assert.equal(compareReadingRecency(newer, older), 1)
  assert.equal(compareReadingRecency(older, newer), -1)
  assert.equal(compareReadingRecency({ ...older, ownerEpoch: 2 }, { ...older, ownerEpoch: 1 }), 1)
})
