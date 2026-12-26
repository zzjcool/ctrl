import assert from "node:assert/strict"
import { test } from "node:test"

const anchorModule = (await import(new URL("../../src/web/public/reading-anchor.js", import.meta.url).href)) as Record<string, any>
const followModule = (await import(new URL("../../src/web/public/reading-follow.js", import.meta.url).href)) as Record<string, any>
const stateModule = (await import(new URL("../../src/web/public/reading-owner-state.js", import.meta.url).href)) as Record<string, any>
const { chooseReadingPosition, normalizeReadingPosition, positionKey } = anchorModule
const { classifyRemotePosition } = followModule
const { hasActiveOwner, leaseLive, ownershipFromPosition, ownershipTransition } = stateModule

function futureIso(ms: number): string {
  return new Date(Date.now() + ms).toISOString()
}

function owned(overrides: Record<string, unknown> = {}) {
  const origin = { deviceId: "dev-a", tabId: "tab-a" }
  return {
    sessionId: "main",
    revision: 5,
    anchor: { seq: 20, offsetRatio: 0.5 },
    atBottom: false,
    scrollRatio: 0.4,
    updatedAt: "2026-01-01T00:00:00.000Z",
    origin,
    ownerId: "dev-a:tab-a",
    ownerEpoch: 3,
    ownerSince: "2026-01-01T00:00:00.000Z",
    ownerHeartbeatAt: "2026-01-01T00:00:00.000Z",
    ownerLeaseExpiresAt: futureIso(60_000),
    ownerActive: true,
    ...overrides,
  }
}

test("ownership fields normalize and lease liveness follows active flag and expiry", () => {
  const normalized = normalizeReadingPosition(owned({ ownerEpoch: undefined, ownerActive: undefined, seenThroughSeq: undefined }))
  assert.equal(normalized.seenThroughSeq, 20)
  assert.equal(positionKey(normalized), "20:0.5:0:0.4:20")
  assert.notEqual(positionKey(normalized), positionKey({ ...normalized, seenThroughSeq: 25 }))
  assert.equal(normalized.ownerId, "dev-a:tab-a")
  assert.equal(normalized.ownerEpoch, 0)
  assert.equal(normalized.ownerActive, false)
  const state = ownershipFromPosition(owned())
  assert.equal(leaseLive(state, Date.now()), true)
  assert.equal(hasActiveOwner(state, Date.now()), true)
  assert.equal(leaseLive({ ...state, ownerActive: false }, Date.now()), false)
  assert.equal(leaseLive({ ...state, ownerLeaseExpiresAt: new Date(Date.now() - 1000).toISOString() }, Date.now()), false)
  assert.equal(leaseLive({ ...state, ownerId: "" }, Date.now()), false)
})

test("classify accepts new owner epoch and release at same revision while dropping stale epochs and old self echoes", () => {
  const base = {
    selfOrigin: { deviceId: "dev-b", tabId: "tab-b" },
    selfClientId: "dev-b:tab-b",
    sessionId: "main",
    knownRevision: 5,
    knownEpoch: 3,
    ownerId: "dev-a:tab-a",
    ownerActive: true,
    appliedKey: "20:0.5:0:0.4:20",
    baselineKey: "20:0.5:0:0.4:20",
  }
  assert.equal(classifyRemotePosition(owned(), base).kind, "duplicate")
  assert.equal(classifyRemotePosition(owned({ ownerEpoch: 2, origin: { deviceId: "dev-x", tabId: "tab-x" }, ownerId: "dev-x:tab-x" }), base).kind, "stale")
  const takeover = classifyRemotePosition(owned({ ownerEpoch: 4, ownerId: "dev-b:tab-b", origin: { deviceId: "dev-b", tabId: "tab-b" } }), base)
  assert.equal(takeover.kind, "accept")
  assert.equal(takeover.ownerOnly, true)
  const otherOwner = classifyRemotePosition(owned({ ownerEpoch: 4, ownerId: "dev-c:tab-c", origin: { deviceId: "dev-c", tabId: "tab-c" } }), base)
  assert.equal(otherOwner.kind, "accept")
  assert.equal(otherOwner.ownerOnly, true)
  assert.equal(classifyRemotePosition(owned({ origin: { deviceId: "dev-b", tabId: "tab-b" } }), base).kind, "self")
  assert.equal(classifyRemotePosition(owned({ ownerEpoch: 4, ownerId: "dev-b:tab-b", origin: { deviceId: "dev-b", tabId: "tab-b" } }), { ...base, knownEpoch: 4 }).kind, "self")
  const released = classifyRemotePosition(owned({ ownerId: "", ownerActive: false, origin: { deviceId: "dev-c", tabId: "tab-c" } }), base)
  assert.equal(released.kind, "accept")
  assert.equal(released.ownerOnly, true)
  const leaseDropped = classifyRemotePosition(owned({ ownerActive: false, origin: { deviceId: "dev-c", tabId: "tab-c" } }), base)
  assert.equal(leaseDropped.kind, "accept")
  assert.equal(leaseDropped.ownerOnly, true)
})

test("chooseReadingPosition rejects stale pending cache and other active owners while allowing same-revision self recovery", () => {
  const selfOrigin = { deviceId: "dev-a", tabId: "tab-a" }
  const server = owned({ revision: 6, ownerActive: false, ownerId: "", origin: { deviceId: "", tabId: "" } })
  const pending = owned({ revision: 5, pending: true })
  assert.equal(chooseReadingPosition(server, pending, { selfOrigin, selfClientId: "dev-a:tab-a" }).source, "server")
  const same = owned({ revision: 6, pending: true })
  assert.equal(chooseReadingPosition(server, same, { selfOrigin, selfClientId: "dev-a:tab-a" }).source, "local")
  const foreign = owned({ revision: 6, pending: true, origin: { deviceId: "dev-z", tabId: "tab-z" } })
  assert.equal(chooseReadingPosition(server, foreign, { selfOrigin, selfClientId: "dev-a:tab-a" }).source, "server")
  const activeOther = owned({ revision: 4, ownerActive: true, ownerId: "dev-z:tab-z", ownerLeaseExpiresAt: futureIso(60_000), origin: { deviceId: "dev-z", tabId: "tab-z" } })
  const localNewer = owned({ revision: 9, pending: true })
  assert.equal(chooseReadingPosition(activeOther, localNewer, { selfOrigin, selfClientId: "dev-a:tab-a" }).source, "server")
  const serverAnchor = owned({ revision: 6, seenThroughSeq: 20 })
  const localLegacy = owned({ revision: 9, pending: true, anchor: null, atBottom: true, scrollRatio: 1, seenThroughSeq: null })
  assert.equal(chooseReadingPosition(serverAnchor, localLegacy, { selfOrigin, selfClientId: "dev-a:tab-a" }).source, "server")
  const sameSeen = owned({ revision: 6, pending: true, seenThroughSeq: 20 })
  assert.equal(chooseReadingPosition(serverAnchor, sameSeen, { selfOrigin, selfClientId: "dev-a:tab-a" }).source, "local")
})

test("ownership transition acquires, demotes, rejects stale epochs and ignores expired leases", () => {
  const empty = ownershipFromPosition(owned({ ownerId: "", ownerEpoch: 0, ownerActive: false }))
  const other = ownershipFromPosition(owned({ ownerEpoch: 1, ownerId: "dev-a:tab-a", ownerActive: true, ownerLeaseExpiresAt: futureIso(60_000) }))
  const outside = ownershipTransition(empty, other, "dev-b:tab-b", Date.now())
  assert.equal(outside.stale, false)
  assert.equal(outside.acquired, false)
  const mine = ownershipFromPosition(owned({ ownerEpoch: 2, ownerId: "dev-b:tab-b", ownerActive: true, ownerLeaseExpiresAt: futureIso(60_000) }))
  const acquired = ownershipTransition(other, mine, "dev-b:tab-b", Date.now())
  assert.equal(acquired.stale, false)
  assert.equal(acquired.acquired, true)
  const stale = ownershipTransition(mine, other, "dev-b:tab-b", Date.now())
  assert.equal(stale.stale, true)
  const stolen = ownershipFromPosition(owned({ ownerEpoch: 3, ownerId: "dev-c:tab-c", ownerActive: true, ownerLeaseExpiresAt: futureIso(60_000) }))
  const lost = ownershipTransition(mine, stolen, "dev-b:tab-b", Date.now())
  assert.equal(lost.demoted, true)
  assert.equal(lost.acquired, false)
  const expired = ownershipFromPosition(owned({ ownerEpoch: 4, ownerId: "dev-b:tab-b", ownerActive: true, ownerLeaseExpiresAt: new Date(Date.now() - 1000).toISOString() }))
  const none = ownershipTransition(mine, expired, "dev-b:tab-b", Date.now())
  assert.equal(none.demoted, true)
  const selfAgain = ownershipTransition(stolen, ownershipFromPosition(owned({ ownerEpoch: 5, ownerId: "dev-b:tab-b", ownerActive: true, ownerLeaseExpiresAt: futureIso(60_000) })), "dev-b:tab-b", Date.now())
  assert.equal(selfAgain.acquired, true)
})
