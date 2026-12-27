import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import CtrlKit

final class APIClientTests: XCTestCase {
    private let baseURL = URL(string: "http://127.0.0.1:7333")!

    func testBuildRequestHeadersBearerQueryAndVersionedPath() throws {
        let client = CtrlAPIClient(baseURL: baseURL, token: "secret")
        let body = Data("payload".utf8)
        let request = client.buildRequest(
            method: "post",
            path: "/api/v1/agent/events",
            query: [URLQueryItem(name: "since", value: "5"), URLQueryItem(name: "view", value: "conversation")],
            headers: ["X-Test": "1", "Content-Type": "application/json"],
            body: body
        )
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(
            request.url?.absoluteString,
            "http://127.0.0.1:7333/api/v1/agent/events?since=5&view=conversation"
        )
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Test"), "1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(request.httpBody, body)
    }

    func testBuildRequestAddsVersionPrefixAndOmitsBlankBearer() throws {
        let client = CtrlAPIClient(baseURL: baseURL, token: "   ")
        let request = client.buildRequest(method: "GET", path: "/auth/status")
        XCTAssertEqual(request.url?.path, "/api/v1/auth/status")
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
        let dictRequest = client.buildRequest(method: "GET", path: "/api/v1/focus", query: ["view": "panel", "finished": "0"])
        let items = URLComponents(url: try XCTUnwrap(dictRequest.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(items.map(\.name), ["finished", "view"])
        XCTAssertEqual(items.map(\.value), ["0", "panel"])
    }

    func testBuildRequestKeepsExplicitHeadersAndMediaPath() throws {
        let client = CtrlAPIClient(baseURL: baseURL, token: "secret")
        let request = client.buildRequest(
            method: "GET",
            path: "/media/20260102T030405Z-abc123.png",
            headers: ["Accept": "image/png", "Authorization": "Bearer override"]
        )
        XCTAssertEqual(request.url?.path, "/media/20260102T030405Z-abc123.png")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "image/png")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer override")
    }

    func testUploadRequestEncoding() throws {
        let client = CtrlAPIClient(baseURL: baseURL, token: "secret")
        let body = Data([0, 1, 2, 3])
        let request = client.uploadRequest(name: "my photo (1).png", contentType: "image/png", body: body)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/api/v1/agent/files")
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-file-name"), "my%20photo%20%281%29.png")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "image/png")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
        XCTAssertEqual(request.httpBody, body)
        XCTAssertEqual(CtrlAPIClient.percentEncodedRFC3986("a/b?c#d~_.-"), "a%2Fb%3Fc%23d~_.-")
        XCTAssertEqual(CtrlAPIClient.percentEncodedRFC3986("100%"), "100%25")
        XCTAssertEqual(CtrlAPIClient.percentEncodedRFC3986("文件.txt"), "%E6%96%87%E4%BB%B6.txt")
    }

    func testFocusDetailPathEncodesIdentifier() throws {
        let client = CtrlAPIClient(baseURL: baseURL)
        let encoded = CtrlAPIClient.percentEncodedRFC3986("foc id/1")
        let request = client.buildRequest(method: "GET", path: "/api/v1/focus/\(encoded)")
        XCTAssertEqual(request.url?.path, "/api/v1/focus/foc id/1")
        XCTAssertEqual(request.url?.absoluteString, "http://127.0.0.1:7333/api/v1/focus/foc%20id%2F1")
    }

    func testMediaURLAndRangeRequest() throws {
        let client = CtrlAPIClient(baseURL: baseURL, token: "secret")
        XCTAssertEqual(
            client.mediaURL(name: "20260102T030405Z-abc123.png").absoluteString,
            "http://127.0.0.1:7333/media/20260102T030405Z-abc123.png"
        )
        XCTAssertEqual(client.mediaPath(name: "clip.mp4"), "/media/clip.mp4")
        let range = client.rangeRequest(name: "clip.mp4", range: "bytes=0-1023")
        XCTAssertEqual(range.httpMethod, "GET")
        XCTAssertEqual(range.url?.absoluteString, "http://127.0.0.1:7333/media/clip.mp4")
        XCTAssertEqual(range.value(forHTTPHeaderField: "Range"), "bytes=0-1023")
        XCTAssertEqual(range.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
        XCTAssertNil(CtrlAPIClient(baseURL: baseURL, token: "").rangeRequest(name: "clip.mp4", range: "bytes=0-1").value(forHTTPHeaderField: "Authorization"))
        let typedRange = client.rangeRequest(name: "clip.mp4", range: 0..<1024)
        XCTAssertEqual(typedRange.value(forHTTPHeaderField: "Range"), "bytes=0-1023")
    }

    func testDecodeHelperMapsSuccessAndHTTPErrors() throws {
        let client = CtrlAPIClient(baseURL: baseURL)
        let success = HTTPURLResponse(
            url: baseURL,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        let status = try client.decode(
            AuthStatus.self,
            data: Data("{\"required\":false,\"authenticated\":true}".utf8),
            response: success
        )
        XCTAssertFalse(status.required)
        XCTAssertTrue(status.authenticated)
        let failure = HTTPURLResponse(
            url: baseURL,
            statusCode: 401,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        let errorBody = "{\"error\":\"invalid token\"}"
        XCTAssertThrowsError(
            try client.decode(AuthStatus.self, data: Data(errorBody.utf8), response: failure)
        ) { error in
            guard case CtrlAPIError.status(let code, let body) = error else {
                XCTFail("expected status error, got \(error)")
                return
            }
            XCTAssertEqual(code, 401)
            XCTAssertEqual(body, errorBody)
            XCTAssertEqual((error as? CtrlAPIError)?.statusCode, 401)
            XCTAssertEqual((error as? CtrlAPIError)?.body, errorBody)
        }
        XCTAssertThrowsError(
            try client.decode(AuthStatus.self, data: Data("not json".utf8), statusCode: 200)
        ) { error in
            guard case CtrlAPIError.decoding = error else {
                XCTFail("expected decoding error, got \(error)")
                return
            }
        }
    }

    func testFixtureDecodeMatchesModels() throws {
        let client = CtrlAPIClient(baseURL: baseURL)
        let status = try client.decode(
            AuthStatus.self,
            data: try FixtureLoader.data("fixtures/auth-status.json"),
            statusCode: 200
        )
        XCTAssertTrue(status.required)
        let time = try client.decode(
            TimePayload.self,
            data: try FixtureLoader.data("fixtures/time.json"),
            statusCode: 200
        )
        XCTAssertEqual(time.nowMs, 1_767_323_045_000)
    }

    func testNewEndpointRequestsAndDecode() async throws {
        let transport = StubTransport { request, _ in
            let url = request.url!
            let path = url.path
            let method = request.httpMethod ?? ""
            let base = URL(string: "http://127.0.0.1:7333")!
            switch (method, path) {
            case ("POST", "/api/v1/auth/logout"):
                return (Data("{\"ok\":true}".utf8), makeHTTPResponse(url: url, status: 200))
            case ("POST", "/api/v1/auth/pair"):
                return (try FixtureLoader.data("fixtures/pair-register.json"), makeHTTPResponse(url: url, status: 200))
            case ("GET", "/api/v1/auth/pair/ABCD2345"):
                return (Data("{\"status\":\"approved\",\"token\":\"inline-approved-value\"}".utf8), makeHTTPResponse(url: url, status: 200))
            case ("GET", "/api/v1/onboarding"):
                return (try FixtureLoader.data("fixtures/onboarding.json"), makeHTTPResponse(url: url, status: 200))
            case ("PUT", "/api/v1/onboarding"):
                return (try FixtureLoader.data("fixtures/onboarding.json"), makeHTTPResponse(url: url, status: 200))
            case ("GET", "/api/v1/agent"):
                return (try FixtureLoader.data("fixtures/agent-detail.json"), makeHTTPResponse(url: url, status: 200))
            case ("GET", "/api/v1/focus/foc id/1/events"):
                let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                XCTAssertEqual(items, [URLQueryItem(name: "limit", value: "100")])
                return (try FixtureLoader.data("fixtures/focus-events.json"), makeHTTPResponse(url: url, status: 200))
            case ("GET", "/api/v1/focus/foc-fixture-0001/events"):
                let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                XCTAssertEqual(items, [URLQueryItem(name: "limit", value: "25")])
                return (try FixtureLoader.data("fixtures/focus-events.json"), makeHTTPResponse(url: url, status: 200))
            default:
                XCTFail("unexpected request \(method) \(url.absoluteString)")
                return (Data(), makeHTTPResponse(url: base, status: 500))
            }
        }
        let client = CtrlAPIClient(baseURL: baseURL, token: "request-token", transport: transport.transport)
        let logout = try await client.logout()
        XCTAssertTrue(logout.ok)
        let registered = try await client.registerPair(code: "abcd2345")
        XCTAssertEqual(registered.status, "pending")
        XCTAssertEqual(registered.code, "ABCD2345")
        XCTAssertEqual(registered.expiresInMs, 300_000)
        let polled = try await client.pollPair(code: "ABCD2345")
        XCTAssertEqual(polled.status, "approved")
        XCTAssertEqual(polled.token, "inline-approved-value")
        let onboarding = try await client.onboarding()
        XCTAssertTrue(onboarding.needsOnboarding)
        XCTAssertEqual(onboarding.step, "welcome")
        let updated = try await client.updateOnboarding(OnboardingPatch(status: "completed", step: "preferences", providerSkipped: true))
        XCTAssertEqual(updated.status, "pending")
        let detail = try await client.agentDetail()
        XCTAssertEqual(detail.agent, "main")
        XCTAssertEqual(detail.session?["model"]?.stringValue, "fixture-model")
        let events = try await client.focusEvents(id: "foc id/1")
        XCTAssertEqual(events.messages.count, 2)
        let limited = try await client.focusEvents(id: "foc-fixture-0001", limit: 25)
        XCTAssertEqual(limited.messages.first?.text, "fixture message")
        let requests = transport.requests
        XCTAssertEqual(requests.count, 8)
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), "Bearer request-token")
        let registerBody = try JSONDecoder().decode(PairRegisterRequest.self, from: try XCTUnwrap(requests[1].httpBody))
        XCTAssertEqual(registerBody.code, "abcd2345")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Content-Type"), "application/json")
        let patchBody = try JSONDecoder().decode(OnboardingPatch.self, from: try XCTUnwrap(requests[4].httpBody))
        XCTAssertEqual(patchBody, OnboardingPatch(status: "completed", step: "preferences", providerSkipped: true))
        XCTAssertEqual(requests[6].url?.query, "limit=100")
    }

    func testRetryPolicyDefaultsBackoffAndStatuses() {
        let policy = APIRetryPolicy()
        XCTAssertEqual(policy.retryableStatuses, [408, 429, 500, 502, 503, 504])
        XCTAssertGreaterThanOrEqual(policy.maxAttempts, 2)
        let custom = APIRetryPolicy(maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 250)
        XCTAssertEqual(custom.delayMs(forAttempt: 1), 100)
        XCTAssertEqual(custom.delayMs(forAttempt: 2), 200)
        XCTAssertEqual(custom.delayMs(forAttempt: 3), 250)
        XCTAssertEqual(custom.delayMs(forAttempt: 10), 250)
        XCTAssertEqual(APIRetryPolicy(maxAttempts: 0).maxAttempts, 1)
        XCTAssertEqual(APIRetryPolicy.none.maxAttempts, 1)
        XCTAssertEqual(APIRetryPolicy(maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 100).delayMs(forAttempt: 1), 0)
    }

    func testSendRetriesRetryableStatusWithInjectedSleep() async throws {
        let sleeps = LockedRecorder<Int>()
        let transport = StubTransport { _, index in
            let url = URL(string: "http://127.0.0.1:7333/api/v1/auth/status")!
            if index == 1 {
                return (Data("{\"error\":\"temporarily unavailable\"}".utf8), makeHTTPResponse(url: url, status: 503))
            }
            return (Data("{\"required\":false,\"authenticated\":true}".utf8), makeHTTPResponse(url: url, status: 200))
        }
        let policy = APIRetryPolicy(maxAttempts: 3, baseDelayMs: 25, maxDelayMs: 100)
        let client = CtrlAPIClient(
            baseURL: baseURL,
            transport: transport.transport,
            sleep: { ms in
                sleeps.append(ms)
            }
        )
        let status = try await client.send(
            client.buildRequest(method: "GET", path: "/api/v1/auth/status"),
            decoding: AuthStatus.self,
            retryPolicy: policy
        )
        XCTAssertFalse(status.required)
        XCTAssertTrue(status.authenticated)
        XCTAssertEqual(transport.requests.count, 2)
        XCTAssertEqual(sleeps.values, [25])
    }

    func testSendStopsAfterMaxAttemptsAndSkipsNonRetryableStatus() async throws {
        let sleeps = LockedRecorder<Int>()
        let rateLimited = StubTransport { _, _ in
            let url = URL(string: "http://127.0.0.1:7333/api/v1/time")!
            return (Data("{\"error\":\"slow down\"}".utf8), makeHTTPResponse(url: url, status: 429))
        }
        let policy = APIRetryPolicy(maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 15)
        let client = CtrlAPIClient(
            baseURL: baseURL,
            transport: rateLimited.transport,
            sleep: { ms in
                sleeps.append(ms)
            }
        )
        do {
            _ = try await client.send(
                client.buildRequest(method: "GET", path: "/api/v1/time"),
                decoding: TimePayload.self,
                retryPolicy: policy
            )
            XCTFail("expected failure")
        } catch let error as CtrlAPIError {
            XCTAssertEqual(error.statusCode, 429)
        }
        XCTAssertEqual(rateLimited.requests.count, 3)
        XCTAssertEqual(sleeps.values, [10, 15])
        let sleepCount = sleeps.values.count
        let unauthorized = StubTransport { _, _ in
            let url = URL(string: "http://127.0.0.1:7333/api/v1/agent")!
            return (Data("{\"error\":\"invalid token\"}".utf8), makeHTTPResponse(url: url, status: 401))
        }
        let client2 = CtrlAPIClient(
            baseURL: baseURL,
            transport: unauthorized.transport,
            sleep: { ms in
                sleeps.append(ms)
            }
        )
        do {
            _ = try await client2.send(
                client2.buildRequest(method: "GET", path: "/api/v1/agent"),
                decoding: AgentDetailResponse.self,
                retryPolicy: policy
            )
            XCTFail("expected failure")
        } catch let error as CtrlAPIError {
            XCTAssertEqual(error.statusCode, 401)
        }
        XCTAssertEqual(unauthorized.requests.count, 1)
        XCTAssertEqual(sleeps.values.count, sleepCount)
    }

    func testSendCancellationMapsAndPropagates() async throws {
        let cancelTransport = StubTransport { _, _ in
            throw CancellationError()
        }
        let client = CtrlAPIClient(baseURL: baseURL, transport: cancelTransport.transport)
        do {
            _ = try await client.send(client.buildRequest(method: "GET", path: "/api/v1/agent"), decoding: AgentDetailResponse.self)
            XCTFail("expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("expected CancellationError, got \(error)")
        }
        let urlCancelTransport = StubTransport { _, _ in
            throw URLError(.cancelled)
        }
        let client2 = CtrlAPIClient(baseURL: baseURL, transport: urlCancelTransport.transport)
        do {
            _ = try await client2.send(client2.buildRequest(method: "GET", path: "/api/v1/agent"), decoding: AgentDetailResponse.self)
            XCTFail("expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("expected CancellationError, got \(error)")
        }
        let sleeps = LockedRecorder<Int>()
        let retryTransport = StubTransport { _, _ in
            let url = URL(string: "http://127.0.0.1:7333/api/v1/agent")!
            return (Data("{\"error\":\"unavailable\"}".utf8), makeHTTPResponse(url: url, status: 503))
        }
        let client3 = CtrlAPIClient(
            baseURL: baseURL,
            transport: retryTransport.transport,
            sleep: { _ in
                sleeps.append(1)
                throw CancellationError()
            }
        )
        do {
            _ = try await client3.send(
                client3.buildRequest(method: "GET", path: "/api/v1/agent"),
                decoding: AgentDetailResponse.self,
                retryPolicy: APIRetryPolicy(maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 5)
            )
            XCTFail("expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("expected CancellationError, got \(error)")
        }
        XCTAssertEqual(sleeps.values, [1])
        let task = Task {
            try await client2.send(client2.buildRequest(method: "GET", path: "/api/v1/agent"), decoding: AgentDetailResponse.self)
        }
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("expected CancellationError, got \(error)")
        }
    }
}
