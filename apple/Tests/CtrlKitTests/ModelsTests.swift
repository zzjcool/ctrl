import Foundation
import XCTest
@testable import CtrlKit

final class ModelsTests: XCTestCase {
    func testJSONValueRoundtripAllCases() throws {
        let value = JSONValue.object([
            "null": .null,
            "bool": .bool(true),
            "number": .number(42.5),
            "integer": .number(16),
            "string": .string("hello"),
            "array": .array([.null, .bool(false), .number(1), .string("x")]),
            "nested": .object(["ok": .bool(false)])
        ])
        let encoded = try JSONEncoder().encode(value)
        let decoded = try JSONDecoder().decode(JSONValue.self, from: encoded)
        XCTAssertEqual(decoded, value)
        XCTAssertEqual(decoded["string"]?.stringValue, "hello")
        XCTAssertEqual(decoded["integer"]?.intValue, 16)
        XCTAssertEqual(decoded["number"]?.numberValue, 42.5)
        XCTAssertEqual(decoded["bool"]?.boolValue, true)
        XCTAssertEqual(decoded["null"], .null)
        XCTAssertEqual(decoded["array"]?[1], .bool(false))
        XCTAssertEqual(decoded["nested"]?["ok"], .bool(false))
        XCTAssertTrue(JSONValue.null.isNull)
    }

    func testAuthStatusFixture() throws {
        let status = try FixtureLoader.decode(AuthStatus.self, "fixtures/auth-status.json")
        XCTAssertTrue(status.required)
        XCTAssertFalse(status.authenticated)
    }

    func testTimePayloadFixture() throws {
        let payload = try FixtureLoader.decode(TimePayload.self, "fixtures/time.json")
        XCTAssertEqual(payload.serverNow, "2026-01-02T03:04:05.000Z")
        XCTAssertEqual(payload.nowMs, 1_767_323_045_000)
        XCTAssertEqual(payload.epochMs, 1_767_323_045_000)
    }

    func testAgentEventsFixture() throws {
        let response = try FixtureLoader.decode(AgentEventsResponse.self, "fixtures/agent-events.json")
        XCTAssertEqual(response.total, 3)
        XCTAssertEqual(response.since, 1)
        XCTAssertEqual(response.events.count, 3)
        XCTAssertNil(response.cards)
        XCTAssertEqual(response.read?.stringValue, "hit")
        XCTAssertEqual(response.media?.isEmpty, true)
        XCTAssertEqual(response.turn?["running"]?.boolValue, false)
        XCTAssertEqual(response.turn?["rev"]?.intValue, 1)
        let first = try XCTUnwrap(response.events.first)
        XCTAssertEqual(first.id, "evt-fixture-1")
        XCTAssertEqual(first.seq, 1)
        XCTAssertEqual(first.type, "session_created")
        XCTAssertEqual(first.v, 1)
        XCTAssertEqual(first.ts, "2026-01-02T03:04:05.000Z")
        XCTAssertEqual(first.data?["cwd"]?.stringValue, "/tmp/ctrl-fixture")
        XCTAssertEqual(first.data?["model"]?.stringValue, "fixture-model")
        XCTAssertEqual(response.events[1].type, "user_message")
        XCTAssertEqual(response.events[1].data?["text"]?.stringValue, "fixture focus")
    }

    func testFocusPanelFixture() throws {
        let response = try FixtureLoader.decode(FocusListResponse.self, "fixtures/focus-panel.json")
        XCTAssertEqual(response.unreadCount, 1)
        XCTAssertEqual(response.items.count, 1)
        let item = try XCTUnwrap(response.items.first)
        XCTAssertEqual(item.id, "foc-fixture-0001")
        XCTAssertEqual(item.text, "fixture focus")
        XCTAssertEqual(item.title, "Fixture focus")
        XCTAssertEqual(item.state, "doing")
        XCTAssertEqual(item.actorState, "active")
        XCTAssertEqual(item.actorStatus, "running")
        XCTAssertEqual(item.deployRequired, false)
        XCTAssertEqual(item.key, "fixture-focus")
        XCTAssertEqual(item.roleId, "role-fixture")
        XCTAssertEqual(item.roleName, "Fixture Role")
        XCTAssertEqual(item.stageSummary, "fixture stage summary")
        XCTAssertEqual(item.stages, ["fixture stage"])
        XCTAssertEqual(item.stageCurrent, "fixture stage")
        XCTAssertEqual(item.updatedAt, "2026-01-02T03:04:05.000Z")
        XCTAssertNil(item.seq)
        XCTAssertEqual(item.unread, true)
        XCTAssertEqual(item.children, [])
        XCTAssertEqual(item.stats?["tokens"]?.intValue, 15)
        XCTAssertEqual(item.stats?["endedAt"], .null)
        XCTAssertEqual(item.stats?["tps"]?.numberValue, 15)
        XCTAssertEqual(item.usage?["calls"]?.intValue, 1)
        XCTAssertEqual(item.usage?["totalTokens"]?.intValue, 15)
        XCTAssertEqual(item.usage?["avgMs"]?.numberValue, 1000)
        let usageData = try JSONEncoder().encode(try XCTUnwrap(item.usage))
        let usage = try JSONDecoder().decode(FocusUsage.self, from: usageData)
        XCTAssertEqual(usage.calls, 1)
        XCTAssertEqual(usage.promptTokens, 10)
        XCTAssertEqual(usage.completionTokens, 5)
        XCTAssertEqual(usage.totalTokens, 15)
        XCTAssertEqual(usage.ttftMs, 100)
        let detail = FocusDetailResponse(item: item)
        let roundtrip = try JSONDecoder().decode(FocusDetailResponse.self, from: try JSONEncoder().encode(detail))
        XCTAssertEqual(roundtrip, detail)
    }

    func testSettingsFixture() throws {
        let response = try FixtureLoader.decode(SettingsResponse.self, "fixtures/settings.json")
        XCTAssertEqual(response.settings.count, 5)
        let limit = response.settings[0]
        XCTAssertEqual(limit.key, "workQueueLimit")
        XCTAssertEqual(limit.group, "core")
        XCTAssertEqual(limit.block, "jobs")
        XCTAssertEqual(limit.tier, "basic")
        XCTAssertEqual(limit.kind, "int")
        XCTAssertEqual(limit.value, .number(50))
        XCTAssertEqual(limit.fallback, .number(50))
        XCTAssertEqual(limit.value.intValue, 50)
        XCTAssertEqual(limit.min, 1)
        XCTAssertEqual(limit.max, 999)
        XCTAssertEqual(limit.unit, "items")
        XCTAssertEqual(limit.label, "Fixture work queue limit")
        XCTAssertEqual(limit.notes, "fixture setting")
        XCTAssertFalse(limit.overridden)
        XCTAssertNil(limit.options)
        XCTAssertNil(limit.valueUnknown)
        XCTAssertNil(limit.restartRequired)
        let model = response.settings[1]
        XCTAssertEqual(model.kind, "enum")
        XCTAssertEqual(model.value, .string("inherit"))
        XCTAssertEqual(model.options, ["inherit", "fixture-model"])
        let dream = response.settings[3]
        XCTAssertEqual(dream.valueUnknown, true)
        XCTAssertEqual(dream.value, .string("retired/fixture-model"))
        let heartbeat = response.settings[4]
        XCTAssertEqual(heartbeat.restartRequired, true)
        XCTAssertEqual(heartbeat.min, 1000)
        XCTAssertEqual(heartbeat.max, 2_147_483_647)
    }

    func testUploadFixture() throws {
        let upload = try FixtureLoader.decode(UploadResponse.self, "fixtures/upload.json")
        XCTAssertEqual(upload.id, "20260102T030405Z-abc123")
        XCTAssertEqual(upload.path, "/tmp/ctrl-fixture/agents/main/media/20260102T030405Z-abc123.png")
        XCTAssertEqual(upload.bytes, 68)
        XCTAssertEqual(upload.kind, "image")
        XCTAssertEqual(upload.width, 1)
        XCTAssertEqual(upload.height, 1)
    }

    func testOtherModelsRoundtrip() throws {
        let loginRequest = AuthLoginRequest(token: "abc")
        XCTAssertEqual(try JSONDecoder().decode(AuthLoginRequest.self, from: try JSONEncoder().encode(loginRequest)), loginRequest)
        let loginResponse = AuthLoginResponse(ok: true, required: false)
        XCTAssertEqual(try JSONDecoder().decode(AuthLoginResponse.self, from: try JSONEncoder().encode(loginResponse)), loginResponse)
        let settingsWrite = SettingsWriteRequest(values: ["workQueueLimit": .number(25), "turnModel": .string("inherit")])
        XCTAssertEqual(try JSONDecoder().decode(SettingsWriteRequest.self, from: try JSONEncoder().encode(settingsWrite)), settingsWrite)
        let agents = AgentsResponse(agents: [AgentSummary(name: "main", model: "m", running: true, lastActiveAt: "2026-01-02T03:04:05.000Z")])
        XCTAssertEqual(try JSONDecoder().decode(AgentsResponse.self, from: try JSONEncoder().encode(agents)), agents)
        let messageRequest = AgentMessageRequest(text: "hello", idempotencyKey: "k1")
        XCTAssertEqual(try JSONDecoder().decode(AgentMessageRequest.self, from: try JSONEncoder().encode(messageRequest)), messageRequest)
        let messageResponse = AgentMessageResponse(accepted: true, seq: 9, pending: 2, running: true, deduped: false)
        XCTAssertEqual(try JSONDecoder().decode(AgentMessageResponse.self, from: try JSONEncoder().encode(messageResponse)), messageResponse)
        let hello = SSEHello(ok: true, at: "2026-01-02T03:04:05.000Z", heartbeatMs: 25_000, topics: ["snapshot"], logId: "fixture")
        XCTAssertEqual(try JSONDecoder().decode(SSEHello.self, from: try JSONEncoder().encode(hello)), hello)
        let envelope = StreamEnvelope(topic: "focus.update", at: "2026-01-02T03:04:05.000Z", data: .object(["id": .string("foc-1")]))
        XCTAssertEqual(try JSONDecoder().decode(StreamEnvelope.self, from: try JSONEncoder().encode(envelope)), envelope)
    }
}
