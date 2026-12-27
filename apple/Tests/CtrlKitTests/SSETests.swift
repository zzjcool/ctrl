import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import CtrlKit

final class SSETests: XCTestCase {
    func testParserHandlesCRLFMultilineCommentsIDEventRetry() {
        let raw = ": comment\r\nevent: hello\r\ndata: line1\r\ndata: line2\r\nid: 7\r\nretry: 1500\r\n\r\n"
        let frames = parseStream(raw)
        XCTAssertEqual(frames.count, 1)
        XCTAssertEqual(frames[0].event, "hello")
        XCTAssertEqual(frames[0].data, "line1\nline2")
        XCTAssertEqual(frames[0].id, "7")
        XCTAssertEqual(frames[0].retryMs, 1500)
    }

    func testParserDispatchesRetryFrameAndIgnoresHeartbeatComments() {
        let frames = parseStream("retry: 3000\n\n: heartbeat\n\n: heartbeat\n\n")
        XCTAssertEqual(frames.count, 1)
        XCTAssertEqual(frames[0].retryMs, 3000)
        XCTAssertEqual(frames[0].data, "")
        XCTAssertNil(frames[0].event)
        XCTAssertNil(frames[0].id)
    }

    func testParserSplitsChunksAndFlushesEOF() {
        var parser = SSEParser()
        var frames: [SSEFrame] = []
        let chunks = [
            "event: turn.",
            "delta\nid: 42\ndata: {\"a\":",
            "1}\n\ndata: tail",
            " line"
        ]
        for chunk in chunks {
            frames.append(contentsOf: parser.consume(chunk: chunk))
        }
        frames.append(contentsOf: parser.finish())
        XCTAssertEqual(frames.count, 2)
        XCTAssertEqual(frames[0].event, "turn.delta")
        XCTAssertEqual(frames[0].id, "42")
        XCTAssertEqual(frames[0].data, "{\"a\":1}")
        XCTAssertEqual(frames[1].data, "tail line")
        XCTAssertNil(frames[1].event)
    }

    func testParserHandlesCRLFSplitAcrossChunks() {
        var parser = SSEParser()
        var frames: [SSEFrame] = []
        for chunk in ["event: focus.update\r", "\ndata: {\"id\":\"a\"}\r", "\n\r", "\n"] {
            frames.append(contentsOf: parser.consume(chunk: chunk))
        }
        frames.append(contentsOf: parser.finish())
        XCTAssertEqual(frames.count, 1)
        XCTAssertEqual(frames[0].event, "focus.update")
        XCTAssertEqual(frames[0].data, "{\"id\":\"a\"}")
    }

    func testParseStreamLines() {
        let frames = parseStream(lines: ["event: a", "data: one", "data: two", "", "id: 3", "data: three"])
        XCTAssertEqual(frames.count, 2)
        XCTAssertEqual(frames[0], SSEFrame(event: "a", data: "one\ntwo"))
        XCTAssertEqual(frames[1], SSEFrame(data: "three", id: "3"))
    }

    func testRetryDelaySequence() {
        let expected = [900, 1800, 3600, 7200, 14400, 28800, 30000, 30000, 30000, 30000]
        XCTAssertEqual((0..<expected.count).map { retryDelay(attempt: $0) }, expected)
        XCTAssertEqual(retryDelay(attempt: 20), 30_000)
        XCTAssertEqual(retryDelay(attempt: -3, baseMs: 500, maxMs: 2000), 500)
        XCTAssertEqual(retryDelay(attempt: 1, baseMs: 500, maxMs: 2000), 1000)
        XCTAssertEqual(retryDelay(attempt: 2, baseMs: 500, maxMs: 2000), 2000)
        XCTAssertEqual(retryDelay(attempt: 3, baseMs: 500, maxMs: 2000), 2000)
    }

    func testSSEFixtureHelloSnapshotAndLiveFrames() throws {
        let text = try FixtureLoader.text("fixtures/sse-frames.txt")
        let frames = parseStream(text)
        let retry = try XCTUnwrap(frames.first)
        XCTAssertEqual(retry.retryMs, 3000)
        let helloFrame = try XCTUnwrap(frames.first { $0.event == "hello" })
        let hello = try helloFrame.decode(SSEHello.self)
        XCTAssertTrue(hello.ok)
        XCTAssertEqual(hello.at, "2026-01-02T03:04:05.000Z")
        XCTAssertEqual(hello.heartbeatMs, 25_000)
        XCTAssertEqual(hello.logId, "fixture")
        XCTAssertTrue(hello.topics.contains("turn.delta"))
        XCTAssertTrue(hello.topics.contains("focus.actor.event"))
        XCTAssertTrue(hello.topics.contains("reading.position"))
        let snapshotFrame = try XCTUnwrap(frames.first { $0.event == "snapshot" })
        let snapshot = try snapshotFrame.decode(JSONValue.self)
        XCTAssertEqual(snapshot["speed"]?.numberValue, 0)
        XCTAssertEqual(snapshot["turn"]?["running"]?.boolValue, false)
        XCTAssertEqual(snapshot["jobs"]?.arrayValue?.count, 1)
        XCTAssertEqual(snapshot["jobs"]?[0]?["id"]?.stringValue, "job-fixture-0001")
        XCTAssertEqual(snapshot["readingPosition"], .null)
        XCTAssertEqual(snapshot["now"]?.stringValue, "2026-01-02T03:04:06.000Z")
        let eventsAppendFrame = try XCTUnwrap(frames.first { $0.event == "events.append" })
        let eventsEnvelope = try eventsAppendFrame.decodeEvent()
        XCTAssertEqual(eventsEnvelope.topic, "events.append")
        XCTAssertEqual(eventsEnvelope.at, "2026-01-02T03:04:06.000Z")
        XCTAssertEqual(eventsEnvelope.data["seq"]?.intValue, 3)
        let readingFrame = try XCTUnwrap(frames.first { $0.event == "reading.position" })
        XCTAssertEqual(readingFrame.id, "1")
        let readingEnvelope = try readingFrame.decodeEvent()
        XCTAssertEqual(readingEnvelope.topic, "reading.position")
        XCTAssertEqual(readingEnvelope.data["revision"]?.intValue, 1)
        XCTAssertEqual(readingEnvelope.data["sessionId"]?.stringValue, "fixture")
        XCTAssertFalse(frames.contains { $0.event == nil && $0.retryMs == nil })
    }

    func testSSEClientReconnectsWithLastEventIDAndQuery() async throws {
        let recorder = LockedRecorder<URLRequest>()
        let sleeps = LockedRecorder<Int>()
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:7333/api/v1/stream?topic=focus.update"))
        let transport: SSETransport = { request in
            let index = recorder.append(request)
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                if index == 1 {
                    continuation.yield(SSEFrame(event: "focus.update", data: "{\"id\":\"a\"}", id: "7"))
                } else {
                    continuation.yield(SSEFrame(event: "hello", data: "{\"ok\":true}", id: "8"))
                }
                continuation.finish()
            }
            return SSETransportStream(statusCode: 200, frames: frames)
        }
        let client = SSEClient(
            endpoint: endpoint,
            token: "tok",
            sleep: { ms in
                let count = sleeps.append(ms)
                if count >= 2 {
                    throw CancellationError()
                }
            },
            transport: transport
        )
        let stream = await client.start()
        var frames: [SSEFrame] = []
        for await frame in stream {
            frames.append(frame)
        }
        XCTAssertEqual(frames.map(\.event), ["focus.update", "hello"])
        let requests = recorder.values
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].url?.absoluteString, "http://127.0.0.1:7333/api/v1/stream?topic=focus.update")
        XCTAssertNil(requests[0].value(forHTTPHeaderField: "Last-Event-ID"))
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), "Bearer tok")
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Last-Event-ID"), "7")
        let queryItems = URLComponents(url: try XCTUnwrap(requests[1].url), resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(queryItems?.first { $0.name == "topic" }?.value, "focus.update")
        XCTAssertEqual(queryItems?.first { $0.name == "lastEventId" }?.value, "7")
        XCTAssertEqual(sleeps.values, [900, 900])
        let lastEventId = await client.lastEventId
        XCTAssertEqual(lastEventId, "8")
        let finalState = await client.state
        XCTAssertEqual(finalState, .closed)
    }

    func testSSEClientStopCancelsAndFinishesStream() async throws {
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:7333/api/v1/stream"))
        let transport: SSETransport = { _ in
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                continuation.yield(SSEFrame(event: "hello", data: "{\"ok\":true}"))
                continuation.finish()
            }
            return SSETransportStream(statusCode: 200, frames: frames)
        }
        let client = SSEClient(
            endpoint: endpoint,
            sleep: { _ in
                try await Task.sleep(nanoseconds: 60_000_000_000)
            },
            transport: transport
        )
        let stream = await client.start()
        var iterator = stream.makeAsyncIterator()
        let first = await iterator.next()
        XCTAssertEqual(first?.event, "hello")
        await client.stop()
        let afterStop = await iterator.next()
        XCTAssertNil(afterStop)
        let finalState = await client.state
        XCTAssertEqual(finalState, .closed)
    }

    func testSSERequestBuilderAddsHeadersAndLastEventID() throws {
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:7333/api/v1/stream"))
        let request = SSEClient.makeRequest(endpoint: endpoint, token: "secret", lastEventId: "42")
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-cache")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Last-Event-ID"), "42")
        let url = try XCTUnwrap(request.url)
        XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "lastEventId" }?.value, "42")
        let anon = SSEClient.makeRequest(endpoint: endpoint, token: "", lastEventId: nil)
        XCTAssertNil(anon.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(anon.value(forHTTPHeaderField: "Last-Event-ID"))
    }

    func testSSEDeduplicatorDedupesByIDAndContentWithBoundedCapacity() {
        var dedupe = SSEDeduplicator(capacity: 2)
        XCTAssertTrue(dedupe.accept(SSEFrame(event: "a", data: "1", id: "7")))
        XCTAssertFalse(dedupe.accept(SSEFrame(event: "b", data: "2", id: "7")))
        XCTAssertEqual(dedupe.count, 1)
        XCTAssertTrue(dedupe.accept(SSEFrame(event: "a", data: "1")))
        XCTAssertFalse(dedupe.accept(SSEFrame(event: "a", data: "1")))
        XCTAssertFalse(dedupe.accept(SSEFrame(event: "a", data: "1", id: "")))
        XCTAssertEqual(dedupe.count, 2)
        XCTAssertTrue(dedupe.accept(SSEFrame(event: "a", data: "2")))
        XCTAssertEqual(dedupe.count, 2)
        XCTAssertTrue(dedupe.accept(SSEFrame(event: "a", data: "1", id: "7")))
        XCTAssertEqual(dedupe.count, 2)
        dedupe.reset()
        XCTAssertEqual(dedupe.count, 0)
        let clamped = SSEDeduplicator(capacity: 0)
        XCTAssertEqual(clamped.capacity, 1)
    }

    func testSSEClientReconnectAfterReadingPositionUsesHeaderAndQueryAndSuppressesReplay() async throws {
        let recorder = LockedRecorder<URLRequest>()
        let slept = LockedRecorder<Int>()
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:7333/api/v1/stream?topic=reading.position"))
        let reading7 = SSEFrame(
            event: "reading.position",
            data: "{\"topic\":\"reading.position\",\"at\":\"2026-01-02T03:04:06.000Z\",\"data\":{\"sessionId\":\"fixture\",\"revision\":1}}",
            id: "7"
        )
        let reading8 = SSEFrame(
            event: "reading.position",
            data: "{\"topic\":\"reading.position\",\"at\":\"2026-01-02T03:04:07.000Z\",\"data\":{\"sessionId\":\"fixture\",\"revision\":2}}",
            id: "8"
        )
        let transport: SSETransport = { request in
            let index = recorder.append(request)
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                if index == 1 {
                    continuation.yield(reading7)
                    continuation.yield(SSEFrame(event: "heartbeat", data: "{\"tick\":1}"))
                } else {
                    continuation.yield(reading7)
                    continuation.yield(reading8)
                }
                continuation.finish()
            }
            return SSETransportStream(statusCode: 200, frames: frames)
        }
        let client = SSEClient(
            endpoint: endpoint,
            token: "tok",
            sleep: { ms in
                let count = slept.append(ms)
                if count >= 2 {
                    throw CancellationError()
                }
            },
            transport: transport
        )
        let stream = await client.start()
        var frames: [SSEFrame] = []
        for await frame in stream {
            frames.append(frame)
        }
        XCTAssertEqual(frames.map(\.event), ["reading.position", "heartbeat", "reading.position"])
        XCTAssertEqual(frames.map(\.id), ["7", nil, "8"])
        let requests = recorder.values
        XCTAssertEqual(requests.count, 2)
        XCTAssertNil(requests[0].value(forHTTPHeaderField: "Last-Event-ID"))
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Last-Event-ID"), "7")
        let queryItems = URLComponents(url: try XCTUnwrap(requests[1].url), resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(queryItems?.first { $0.name == "lastEventId" }?.value, "7")
        XCTAssertEqual(queryItems?.first { $0.name == "topic" }?.value, "reading.position")
        XCTAssertEqual(slept.values, [900, 900])
        let lastEventId = await client.lastEventId
        XCTAssertEqual(lastEventId, "8")
        let finalState = await client.state
        XCTAssertEqual(finalState, .closed)
    }

    func testSSEClientSuppressesIDlessIdenticalFramesButPassesDistinctContent() async throws {
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:7333/api/v1/stream"))
        let callback = LockedRecorder<SSEFrame>()
        let transport: SSETransport = { _ in
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                continuation.yield(SSEFrame(event: "focus.update", data: "{\"id\":\"a\"}"))
                continuation.yield(SSEFrame(event: "focus.update", data: "{\"id\":\"a\"}"))
                continuation.yield(SSEFrame(event: "focus.update", data: "{\"id\":\"b\"}"))
                continuation.yield(SSEFrame(event: "focus.actor.event", data: "{\"id\":\"b\"}"))
                continuation.finish()
            }
            return SSETransportStream(statusCode: 200, frames: frames)
        }
        let client = SSEClient(
            endpoint: endpoint,
            sleep: { _ in throw CancellationError() },
            transport: transport
        )
        let stream = await client.start(onFrame: { frame in
            callback.append(frame)
        })
        var frames: [SSEFrame] = []
        for await frame in stream {
            frames.append(frame)
        }
        XCTAssertEqual(frames.map(\.event), ["focus.update", "focus.update", "focus.actor.event"])
        XCTAssertEqual(frames.map(\.data), ["{\"id\":\"a\"}", "{\"id\":\"b\"}", "{\"id\":\"b\"}"])
        XCTAssertEqual(callback.values.map(\.data), frames.map(\.data))
    }

    func testSSEClientDeduplicateFalseAllowsDuplicateFrames() async throws {
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:7333/api/v1/stream"))
        let callback = LockedRecorder<SSEFrame>()
        let transport: SSETransport = { _ in
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                continuation.yield(SSEFrame(event: "focus.update", data: "{\"id\":\"a\"}", id: "7"))
                continuation.yield(SSEFrame(event: "focus.update", data: "{\"id\":\"a\"}", id: "7"))
                continuation.yield(SSEFrame(event: "focus.update", data: "{\"id\":\"a\"}"))
                continuation.yield(SSEFrame(event: "focus.update", data: "{\"id\":\"a\"}"))
                continuation.finish()
            }
            return SSETransportStream(statusCode: 200, frames: frames)
        }
        let client = SSEClient(
            endpoint: endpoint,
            deduplicate: false,
            sleep: { _ in throw CancellationError() },
            transport: transport
        )
        let stream = await client.start(onFrame: { frame in
            callback.append(frame)
        })
        var frames: [SSEFrame] = []
        for await frame in stream {
            frames.append(frame)
        }
        XCTAssertEqual(frames.count, 4)
        XCTAssertEqual(frames.map(\.id), ["7", "7", nil, nil])
        XCTAssertEqual(callback.values.count, 4)
        let lastEventId = await client.lastEventId
        XCTAssertEqual(lastEventId, "7")
    }

    func testMalformedJSONFramePassesThroughParserAndClientAndDecodeEventThrows() async throws {
        let raw = "event: events.append\nid: bad-1\ndata: {not-json\n\n"
        let parsed = parseStream(raw)
        XCTAssertEqual(parsed.count, 1)
        XCTAssertEqual(parsed[0].id, "bad-1")
        XCTAssertEqual(parsed[0].data, "{not-json")
        XCTAssertThrowsError(try parsed[0].decodeEvent())

        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:7333/api/v1/stream"))
        let transport: SSETransport = { _ in
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                continuation.yield(parsed[0])
                continuation.finish()
            }
            return SSETransportStream(statusCode: 200, frames: frames)
        }
        let client = SSEClient(
            endpoint: endpoint,
            sleep: { _ in throw CancellationError() },
            transport: transport
        )
        let stream = await client.start()
        var frames: [SSEFrame] = []
        for await frame in stream {
            frames.append(frame)
        }
        XCTAssertEqual(frames, parsed)
        XCTAssertThrowsError(try frames[0].decodeEvent())
        let lastEventId = await client.lastEventId
        XCTAssertEqual(lastEventId, "bad-1")
    }

    func testSSEClientStopCancelsActiveTransportStreamCleanly() async throws {
        let endpoint = try XCTUnwrap(URL(string: "http://127.0.0.1:7333/api/v1/stream"))
        let transport: SSETransport = { _ in
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                continuation.yield(SSEFrame(event: "hello", data: "{\"ok\":true}"))
            }
            return SSETransportStream(statusCode: 200, frames: frames)
        }
        let client = SSEClient(
            endpoint: endpoint,
            sleep: { _ in
                try await Task.sleep(nanoseconds: 60_000_000_000)
            },
            transport: transport
        )
        let stream = await client.start()
        var iterator = stream.makeAsyncIterator()
        let first = await iterator.next()
        XCTAssertEqual(first?.event, "hello")
        await client.stop()
        let afterStop = await iterator.next()
        XCTAssertNil(afterStop)
        let finalState = await client.state
        XCTAssertEqual(finalState, .closed)
    }
}
