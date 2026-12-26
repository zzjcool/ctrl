import Foundation
import XCTest
@testable import CtrlKit

final class TimeSyncTests: XCTestCase {
    private func sample(offset: Double, rtt: Double, start: Double = 1000) -> TimeSample {
        let end = start + rtt
        let serverNow = start + rtt / 2 + offset
        return computeSample(serverNowMs: serverNow, requestStartMonoMs: start, responseEndMonoMs: end)
    }

    func testComputeSampleFormula() {
        let sample = computeSample(serverNowMs: 1_760_000_000_000, requestStartMonoMs: 1000, responseEndMonoMs: 1200)
        XCTAssertEqual(sample.t0, 1000)
        XCTAssertEqual(sample.t3, 1200)
        XCTAssertEqual(sample.t1, 1_760_000_000_000)
        XCTAssertEqual(sample.t2, 1_760_000_000_000)
        XCTAssertEqual(sample.rttMs, 200)
        XCTAssertEqual(sample.offsetMs, 1_760_000_000_000 - 1100)
        let wallSample = computeSample(
            serverNowMs: 2_000,
            requestStartMonoMs: 100,
            responseEndMonoMs: 140,
            requestStartWallMs: 1_000
        )
        XCTAssertEqual(wallSample.t0, 1000)
        XCTAssertEqual(wallSample.t3, 1040)
        XCTAssertEqual(wallSample.rttMs, 40)
        XCTAssertEqual(wallSample.offsetMs, 2_000 - 1020)
    }

    func testMedianOfOddAndEvenSamples() {
        XCTAssertEqual(medianOf([1, 5, 3]), 3)
        XCTAssertEqual(medianOf([1, 2, 3, 4]), 2.5)
        XCTAssertEqual(medianOf([100, 120, 110, 130, 105]), 110)
        XCTAssertNil(medianOf([]))
    }

    func testMedianOfFiveAndNow() {
        let sync = ServerTimeSync(
            sampleCount: 5,
            wallNow: { 1_000_000 },
            monoNow: { 0 }
        )
        XCTAssertTrue(sync.applySample(sample(offset: 100, rtt: 40)))
        XCTAssertTrue(sync.applySample(sample(offset: 120, rtt: 40)))
        XCTAssertTrue(sync.applySample(sample(offset: 110, rtt: 40)))
        XCTAssertTrue(sync.applySample(sample(offset: 130, rtt: 40)))
        XCTAssertTrue(sync.applySample(sample(offset: 105, rtt: 40)))
        XCTAssertEqual(sync.sampleCount, 5)
        XCTAssertEqual(sync.currentOffsetMs, 110, accuracy: 0.0001)
        XCTAssertEqual(sync.now(monotonicMs: 2_000), 2_110, accuracy: 0.0001)
        XCTAssertEqual(sync.rttMs, 40)
        XCTAssertTrue(sync.isSynced)
        XCTAssertNil(sync.error)
        XCTAssertEqual(sync.totalSyncs, 5)
    }

    func testOutlierIgnoredThenAcceptedAfterTwoConsecutive() {
        let sync = ServerTimeSync(sampleCount: 5, wallNow: { 1_000_000 }, monoNow: { 0 })
        XCTAssertTrue(sync.applySample(sample(offset: 100, rtt: 40)))
        XCTAssertEqual(sync.currentOffsetMs, 100, accuracy: 0.0001)
        XCTAssertFalse(sync.applySample(sample(offset: 9_000, rtt: 50)))
        XCTAssertEqual(sync.currentOffsetMs, 100, accuracy: 0.0001)
        XCTAssertEqual(sync.sampleCount, 1)
        XCTAssertEqual(sync.error, "time sync outlier discarded")
        XCTAssertTrue(sync.applySample(sample(offset: 120, rtt: 60)))
        XCTAssertEqual(sync.currentOffsetMs, 110, accuracy: 0.0001)
        XCTAssertEqual(sync.sampleCount, 2)
        XCTAssertFalse(sync.applySample(sample(offset: 9_100, rtt: 50)))
        XCTAssertTrue(sync.applySample(sample(offset: 9_200, rtt: 50)))
        XCTAssertEqual(sync.currentOffsetMs, 9_200, accuracy: 0.0001)
        XCTAssertEqual(sync.sampleCount, 1)
        XCTAssertEqual(sync.error, nil)
    }

    func testSlowRTTRejected() {
        let sync = ServerTimeSync(sampleCount: 5, maxRttMs: 5000, wallNow: { 1_000_000 }, monoNow: { 0 })
        XCTAssertTrue(sync.applySample(sample(offset: 100, rtt: 40)))
        XCTAssertFalse(sync.applySample(sample(offset: 130, rtt: 9_000)))
        XCTAssertEqual(sync.currentOffsetMs, 100, accuracy: 0.0001)
        XCTAssertEqual(sync.sampleCount, 1)
        XCTAssertEqual(sync.error, "time sync rtt 9000ms rejected")
    }

    func testSampleOnceViaInjectedFetchAndClock() async {
        let serverNowMs = 1_760_000_000_000.0
        let ticks = LockedRecorder<Double>()
        let start = sample(offset: 0, rtt: 0, start: 1000)
        XCTAssertEqual(start.rttMs, 0)
        let sync = ServerTimeSync(
            fetch: {
                TimePayload(
                    serverNow: "2026-01-02T03:04:05.000Z",
                    nowMs: Int64(serverNowMs)
                )
            },
            sampleCount: 5,
            wallNow: { 1_000_000 },
            monoNow: {
                let count = ticks.append(0)
                if count == 2 { return 1000 }
                if count == 3 { return 1200 }
                return 0
            }
        )
        let accepted = await sync.sampleOnce()
        XCTAssertTrue(accepted)
        XCTAssertEqual(sync.sampleCount, 1)
        XCTAssertEqual(sync.rttMs, 200)
        XCTAssertEqual(sync.currentOffsetMs, serverNowMs - 1100, accuracy: 0.0001)
        XCTAssertEqual(sync.now(monotonicMs: 1200), serverNowMs + 100, accuracy: 0.0001)
    }

    func testFailedFetchKeepsPreviousOffset() async {
        let sync = ServerTimeSync(
            fetch: { throw TimeSyncError.unavailable },
            wallNow: { 1_000_000 },
            monoNow: { 0 }
        )
        XCTAssertTrue(sync.applySample(sample(offset: 700, rtt: 40)))
        let accepted = await sync.sampleOnce()
        XCTAssertFalse(accepted)
        XCTAssertEqual(sync.currentOffsetMs, 700, accuracy: 0.0001)
        XCTAssertEqual(sync.error, TimeSyncError.unavailable.localizedDescription)
    }

    func testTimePayloadISOFallback() {
        let payload = TimePayload(serverNow: "2026-01-02T03:04:05.000Z", nowMs: 0)
        XCTAssertEqual(payload.epochMs, 1_767_323_045_000)
        let invalid = TimePayload(serverNow: "not-a-date", nowMs: 0)
        XCTAssertNil(invalid.epochMs)
    }
}
