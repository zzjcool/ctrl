import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import CtrlKit

private final class MockTransportBox: @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (Int, Data)

    private let lock = NSLock()
    private var handler: Handler?
    private var recorded: [URLRequest] = []

    func configure(_ handler: @escaping Handler) {
        lock.lock()
        self.handler = handler
        self.recorded = []
        lock.unlock()
    }

    func handle(_ request: URLRequest) throws -> (Int, Data) {
        lock.lock()
        recorded.append(request)
        let current = handler
        lock.unlock()
        guard let current else {
            throw URLError(.badServerResponse)
        }
        return try current(request)
    }

    var requests: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }
}

private final class MockTransport: URLProtocol {
    static let box = MockTransportBox()

    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.host == "ctrl.test"
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        do {
            let (status, data) = try Self.box.handle(request)
            guard
                let url = request.url,
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: status,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "application/json"]
                )
            else {
                throw URLError(.badServerResponse)
            }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

private func makeEvent(seq: Int, type: String = "user_message", data: JSONValue? = nil) -> AgentEvent {
    AgentEvent(
        id: "evt-\(seq)",
        seq: seq,
        ts: "2026-01-02T03:04:\(String(format: "%02d", seq % 60)).000Z",
        type: type,
        v: 1,
        data: data
    )
}

private func respond(_ events: [AgentEvent], total: Int, since: Int = 1) throws -> (Int, Data) {
    let response = AgentEventsResponse(events: events, total: total, since: since)
    return (200, try JSONEncoder().encode(response))
}

private func queryItems(_ request: URLRequest) -> [URLQueryItem] {
    guard let url = request.url, let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
        return []
    }
    return components.queryItems ?? []
}

final class EventsTests: XCTestCase {
    private let baseURL = URL(string: "http://ctrl.test")!

    private func makeClient() -> CtrlAPIClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MockTransport.self]
        let session = URLSession(configuration: configuration)
        return CtrlAPIClient(baseURL: baseURL, token: "test-token", session: session)
    }

    func testPagerLoadLatestPaginationBeforeTailAndStopsAtSeqOne() async throws {
        let all = (1...6).map { makeEvent(seq: $0) }
        MockTransport.box.configure { request in
            let items = queryItems(request)
            let before = items.first { $0.name == "before" }?.value
            if let before {
                XCTAssertEqual(before, "4")
                return try respond(Array(all[0..<3]), total: 6)
            }
            return try respond(Array(all[3..<6]), total: 6)
        }

        let pager = AgentEventPager(client: makeClient(), pageSize: 3)
        try await pager.loadLatest()
        let latest = await pager.events
        let latestTotal = await pager.total
        let latestMore = await pager.hasMoreOlder
        XCTAssertEqual(latest.map(\.seq), [4, 5, 6])
        XCTAssertEqual(latestTotal, 6)
        XCTAssertTrue(latestMore)

        try await pager.loadOlder()
        let merged = await pager.events
        let moreAfterOlder = await pager.hasMoreOlder
        XCTAssertEqual(merged.map(\.seq), [1, 2, 3, 4, 5, 6])
        XCTAssertFalse(moreAfterOlder)

        let countBeforeExtraCall = MockTransport.box.requests.count
        try await pager.loadOlder()
        XCTAssertEqual(MockTransport.box.requests.count, countBeforeExtraCall)

        let requests = MockTransport.box.requests
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].url?.path, "/api/v1/agent/events")
        let firstItems = queryItems(requests[0])
        XCTAssertEqual(firstItems.first { $0.name == "tail" }?.value, "3")
        XCTAssertEqual(firstItems.first { $0.name == "view" }?.value, "conversation")
        XCTAssertNil(firstItems.first { $0.name == "before" })
        let secondItems = queryItems(requests[1])
        XCTAssertEqual(secondItems.first { $0.name == "tail" }?.value, "3")
        XCTAssertEqual(secondItems.first { $0.name == "before" }?.value, "4")
        XCTAssertEqual(secondItems.first { $0.name == "view" }?.value, "conversation")
    }

    func testPagerMergesDeduplicatesUnsortedPagesAndIngest() async throws {
        let pageOne = [makeEvent(seq: 4), makeEvent(seq: 3)]
        let pageTwo = [makeEvent(seq: 2), makeEvent(seq: 1), makeEvent(seq: 3)]
        MockTransport.box.configure { request in
            let before = queryItems(request).first { $0.name == "before" }?.value
            if before != nil {
                XCTAssertEqual(before, "3")
                return try respond(pageTwo, total: 4)
            }
            return try respond(pageOne, total: 4)
        }

        let pager = AgentEventPager(client: makeClient())
        try await pager.loadLatest()
        let latest = await pager.events
        XCTAssertEqual(latest.map(\.seq), [3, 4])
        let moreLatest = await pager.hasMoreOlder
        XCTAssertTrue(moreLatest)

        try await pager.loadOlder()
        let merged = await pager.events
        let moreAfter = await pager.hasMoreOlder
        XCTAssertEqual(merged.map(\.seq), [1, 2, 3, 4])
        XCTAssertEqual(Set(merged.map(\.seq)).count, merged.count)
        XCTAssertFalse(moreAfter)

        await pager.ingest(makeEvent(seq: 2))
        let afterDuplicate = await pager.events
        XCTAssertEqual(afterDuplicate.map(\.seq), [1, 2, 3, 4])

        await pager.ingest(makeEvent(seq: 5, type: "assistant_message"))
        let afterNew = await pager.events
        let totalAfterNew = await pager.total
        XCTAssertEqual(afterNew.map(\.seq), [1, 2, 3, 4, 5])
        XCTAssertEqual(totalAfterNew, 5)

        let requests = MockTransport.box.requests
        XCTAssertEqual(requests.count, 2)
        let firstItems = queryItems(requests[0])
        XCTAssertEqual(firstItems.first { $0.name == "tail" }?.value, "50")
        XCTAssertEqual(firstItems.first { $0.name == "view" }?.value, "conversation")
        let secondItems = queryItems(requests[1])
        XCTAssertEqual(secondItems.first { $0.name == "before" }?.value, "3")
        XCTAssertEqual(secondItems.first { $0.name == "tail" }?.value, "50")

        await pager.reset()
        let resetEvents = await pager.events
        let resetTotal = await pager.total
        let resetMore = await pager.hasMoreOlder
        let resetLoading = await pager.isLoading
        XCTAssertTrue(resetEvents.isEmpty)
        XCTAssertEqual(resetTotal, 0)
        XCTAssertFalse(resetMore)
        XCTAssertFalse(resetLoading)
    }

    func testPagerLoadSinceUsesNewestPlusOneAndMerges() async throws {
        MockTransport.box.configure { request in
            let items = queryItems(request)
            let since = items.first { $0.name == "since" }?.value
            if since == "4" {
                return try respond([makeEvent(seq: 3), makeEvent(seq: 4), makeEvent(seq: 5)], total: 5)
            }
            if since == "6" {
                return try respond([], total: 5)
            }
            XCTAssertNil(since)
            return try respond([makeEvent(seq: 1), makeEvent(seq: 2), makeEvent(seq: 3)], total: 3)
        }

        let pager = AgentEventPager(client: makeClient(), pageSize: 10, view: "conversation")
        try await pager.loadLatest()
        try await pager.loadSince()
        let firstSince = await pager.events
        XCTAssertEqual(firstSince.map(\.seq), [1, 2, 3, 4, 5])
        let totalAfterSince = await pager.total
        XCTAssertEqual(totalAfterSince, 5)

        try await pager.loadSince()
        let secondSince = await pager.events
        XCTAssertEqual(secondSince.map(\.seq), [1, 2, 3, 4, 5])
        let more = await pager.hasMoreOlder
        XCTAssertFalse(more)

        let requests = MockTransport.box.requests
        XCTAssertEqual(requests.count, 3)
        let secondItems = queryItems(requests[1])
        XCTAssertEqual(secondItems.first { $0.name == "since" }?.value, "4")
        XCTAssertEqual(secondItems.first { $0.name == "view" }?.value, "conversation")
        let thirdItems = queryItems(requests[2])
        XCTAssertEqual(thirdItems.first { $0.name == "since" }?.value, "6")
        XCTAssertEqual(thirdItems.first { $0.name == "view" }?.value, "conversation")
    }

    func testPagerStopsWhenOlderPageIsEmpty() async throws {
        MockTransport.box.configure { request in
            if queryItems(request).contains(where: { $0.name == "before" }) {
                return try respond([], total: 4)
            }
            return try respond([makeEvent(seq: 3), makeEvent(seq: 4)], total: 4)
        }
        let pager = AgentEventPager(client: makeClient(), pageSize: 2)
        try await pager.loadLatest()
        let moreBefore = await pager.hasMoreOlder
        XCTAssertTrue(moreBefore)
        try await pager.loadOlder()
        let events = await pager.events
        let moreAfter = await pager.hasMoreOlder
        XCTAssertEqual(events.map(\.seq), [3, 4])
        XCTAssertFalse(moreAfter)
        try await pager.loadOlder()
        XCTAssertEqual(MockTransport.box.requests.count, 2)
    }

    func testTimelineProjectionFixtureEvents() throws {
        let response = try FixtureLoader.decode(AgentEventsResponse.self, "fixtures/agent-events.json")
        let items = TimelineProjection.project(response.events)
        XCTAssertEqual(items.count, 3)
        XCTAssertEqual(items.map(\.kind), [.system, .user, .assistant])
        XCTAssertEqual(items.map(\.seq), [1, 2, 3])
        XCTAssertEqual(items.map(\.ts), response.events.map(\.ts))
        XCTAssertEqual(items.map(\.id), response.events.map(\.id))
        XCTAssertEqual(items[0].title, "Session created")
        XCTAssertTrue(items[0].text.contains("fixture-model"))
        XCTAssertTrue(items[0].text.contains("/tmp/ctrl-fixture"))
        XCTAssertEqual(items[1].title, "User")
        XCTAssertEqual(items[1].text, "fixture focus")
        XCTAssertFalse(items[1].collapsed)
        XCTAssertEqual(items[2].title, "Assistant")
        XCTAssertEqual(items[2].text, "fixture answer")
        XCTAssertFalse(items[2].collapsed)
        XCTAssertFalse(items.contains { $0.kind == .unknown })
        XCTAssertEqual(items, TimelineProjection.project(response.events))
    }

    func testTimelineProjectionAssistantThinkingToolsPairingAndRuntimeEvents() {
        let events: [AgentEvent] = [
            makeEvent(seq: 1, type: "user_message", data: .object(["text": .string("hello")])),
            makeEvent(
                seq: 2,
                type: "assistant_message",
                data: .object([
                    "text": .string("answer"),
                    "thinking": .string("plan"),
                    "toolCalls": .array([
                        .object([
                            "callId": .string("call-0"),
                            "name": .string("grep"),
                            "args": .object(["q": .string("x")])
                        ])
                    ])
                ])
            ),
            makeEvent(
                seq: 3,
                type: "tool_result",
                data: .object([
                    "callId": .string("call-0"),
                    "name": .string("grep"),
                    "ok": .bool(true),
                    "output": .string("hit\nmore"),
                    "durationMs": .number(12)
                ])
            ),
            makeEvent(
                seq: 4,
                type: "tool_call",
                data: .object([
                    "callId": .string("call-1"),
                    "name": .string("shell"),
                    "args": .object(["cmd": .string("ls")])
                ])
            ),
            makeEvent(
                seq: 5,
                type: "tool_result",
                data: .object([
                    "callId": .string("call-1"),
                    "name": .string("shell"),
                    "ok": .bool(true),
                    "output": .string("file.txt"),
                    "durationMs": .number(120)
                ])
            ),
            makeEvent(
                seq: 6,
                type: "tool_result",
                data: .object([
                    "callId": .string("orphan"),
                    "name": .string("orphan"),
                    "ok": .bool(false),
                    "output": .string("boom"),
                    "durationMs": .number(45)
                ])
            ),
            makeEvent(seq: 7, type: "error", data: .object(["message": .string("bad"), "fatal": .bool(true)])),
            makeEvent(seq: 8, type: "compaction", data: .object(["summary": .string("folded"), "firstKeptSeq": .number(3)])),
            makeEvent(
                seq: 9,
                type: "memory_write",
                data: .object([
                    "memoryId": .string("m1"),
                    "kind": .string("fact"),
                    "text": .string("remember")
                ])
            ),
            makeEvent(
                seq: 10,
                type: "memory_recall",
                data: .object([
                    "query": .string("q"),
                    "memoryIds": .array([.string("m1")]),
                    "text": .string("recalled")
                ])
            ),
            makeEvent(
                seq: 11,
                type: "focus_notice",
                data: .object([
                    "focusId": .string("f1"),
                    "kind": .string("blocked_user"),
                    "title": .string("Need input"),
                    "summary": .string("please answer")
                ])
            ),
            makeEvent(seq: 12, type: "session_created", data: .object(["cwd": .string("/tmp"), "model": .string("m")])),
            makeEvent(seq: 13, type: "assistant_pending", data: .object(["model": .string("m"), "step": .number(2)])),
            makeEvent(seq: 14, type: "mystery", data: .object(["x": .number(1)]))
        ]

        let items = TimelineProjection.project(events)
        XCTAssertEqual(items.map(\.seq), [1, 2, 2, 2, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14])
        XCTAssertEqual(
            items.map(\.kind),
            [
                .user, .assistant, .thinking, .toolCall, .toolCall, .toolResult,
                .error, .compaction, .memoryWrite, .system, .system, .system, .system, .unknown
            ]
        )
        XCTAssertEqual(items.map(\.id), TimelineProjection.project(events).map(\.id))
        XCTAssertEqual(Set(items.map(\.id)).count, items.count)

        XCTAssertEqual(items[0].text, "hello")
        XCTAssertEqual(items[1].text, "answer")
        XCTAssertEqual(items[2].id, "evt-2-thinking")
        XCTAssertEqual(items[2].text, "plan")
        XCTAssertTrue(items[2].collapsed)

        let embeddedCall = items[3]
        XCTAssertEqual(embeddedCall.id, "evt-2-tool-call-0")
        XCTAssertEqual(embeddedCall.callId, "call-0")
        XCTAssertEqual(embeddedCall.toolName, "grep")
        XCTAssertEqual(embeddedCall.toolStatus, "ok")
        XCTAssertEqual(embeddedCall.durationMs, 12)
        XCTAssertEqual(embeddedCall.detail, "hit · 12ms")
        XCTAssertTrue(embeddedCall.collapsed)

        let explicitCall = items[4]
        XCTAssertEqual(explicitCall.id, "evt-4")
        XCTAssertEqual(explicitCall.callId, "call-1")
        XCTAssertEqual(explicitCall.toolName, "shell")
        XCTAssertEqual(explicitCall.toolStatus, "ok")
        XCTAssertEqual(explicitCall.durationMs, 120)
        XCTAssertEqual(explicitCall.detail, "file.txt · 120ms")
        XCTAssertTrue(explicitCall.text.contains("\"cmd\":\"ls\""))

        let orphanResult = items[5]
        XCTAssertEqual(orphanResult.kind, .toolResult)
        XCTAssertEqual(orphanResult.callId, "orphan")
        XCTAssertEqual(orphanResult.toolName, "orphan")
        XCTAssertEqual(orphanResult.toolStatus, "failed")
        XCTAssertEqual(orphanResult.text, "boom")
        XCTAssertEqual(orphanResult.durationMs, 45)
        XCTAssertEqual(orphanResult.detail, "boom · 45ms")

        XCTAssertEqual(items[6].text, "bad")
        XCTAssertEqual(items[6].detail, "fatal")
        XCTAssertEqual(items[7].text, "folded")
        XCTAssertEqual(items[7].detail, "kept from seq 3")
        XCTAssertEqual(items[8].text, "remember")
        XCTAssertEqual(items[8].detail, "fact · m1")
        XCTAssertEqual(items[9].title, "Memory recall")
        XCTAssertEqual(items[9].text, "recalled")
        XCTAssertEqual(items[9].detail, "q · m1")
        XCTAssertEqual(items[10].title, "Need input")
        XCTAssertEqual(items[10].text, "please answer")
        XCTAssertEqual(items[10].detail, "f1 · blocked_user")
        XCTAssertEqual(items[11].text, "m · /tmp")
        XCTAssertEqual(items[12].text, "m · step 2")
        XCTAssertEqual(items[13].title, "mystery")
        XCTAssertEqual(items[13].detail, "mystery")
        XCTAssertEqual(items[13].text, "{\"x\":1}")
    }
}
