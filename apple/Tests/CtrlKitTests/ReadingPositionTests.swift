import XCTest
@testable import CtrlKit

final class ReadingPositionTests: XCTestCase {
    func testTimelineAnchorPicksFirstRowNearTop() {
        let picked = TimelineAnchor.pick(tops: [10: -220, 11: 16, 12: 120], viewportHeight: 600)
        XCTAssertEqual(picked, 11)
    }

    func testTimelineAnchorKeepsPartiallyVisibleTopRow() {
        let picked = TimelineAnchor.pick(tops: [10: -18, 11: 90], viewportHeight: 600)
        XCTAssertEqual(picked, 10)
        XCTAssertNil(TimelineAnchor.pick(tops: [:], viewportHeight: 600))
    }

    func testStaleEventReplayIsIgnoredOnIncrementalLoad() async throws {
        let events = [
            AgentEvent(id: "e1", seq: 1, ts: "2026-01-01T00:00:00Z", type: "message", v: 1),
            AgentEvent(id: "e2", seq: 2, ts: "2026-01-01T00:00:01Z", type: "message", v: 1),
            AgentEvent(id: "e3", seq: 3, ts: "2026-01-01T00:00:02Z", type: "message", v: 1)
        ]
        let stale = AgentEventPager.newerOnly(events, after: 2)
        XCTAssertEqual(stale.map(\.seq), [3])
        let fresh = AgentEventPager.newerOnly(events, after: 0)
        XCTAssertEqual(fresh.map(\.seq), [1, 2, 3])
        let none = AgentEventPager.newerOnly([events[0], events[1]], after: 2)
        XCTAssertTrue(none.isEmpty)
    }
}
