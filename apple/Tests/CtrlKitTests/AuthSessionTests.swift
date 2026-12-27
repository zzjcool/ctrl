import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import CtrlKit

final class AuthSessionTests: XCTestCase {
    private let baseURL = URL(string: "http://127.0.0.1:7333")!

    func testRestoreWithStoredBearerAuthenticatesAndAuthorizedClientAttachesBearer() async throws {
        let stored = "stored-session-value"
        let store = InMemoryTokenStore(token: stored)
        let transport = StubTransport { request, _ in
            jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":true}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        let state = try await session.restore()
        XCTAssertEqual(state, .authenticated)
        let actorState = await session.state
        let actorToken = await session.token
        XCTAssertEqual(actorState, .authenticated)
        XCTAssertEqual(actorToken, stored)
        XCTAssertEqual(try store.load(), stored)
        let requests = transport.requests
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0].url?.path, "/api/v1/auth/status")
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), "Bearer \(stored)")
        let client = try await session.authorizedClient()
        XCTAssertEqual(client.token, stored)
        XCTAssertEqual(client.baseURL, baseURL)
        XCTAssertEqual(
            client.buildRequest(method: "GET", path: "/api/v1/focus").value(forHTTPHeaderField: "Authorization"),
            "Bearer \(stored)"
        )
    }

    func testConnectBearerSuccessSavesTokenWithoutLogin() async throws {
        let candidate = "connect-bearer-value"
        let store = InMemoryTokenStore()
        let transport = StubTransport { request, _ in
            if request.url?.path == "/api/v1/auth/status",
               request.value(forHTTPHeaderField: "Authorization") == "Bearer \(candidate)" {
                return jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":true}")
            }
            return jsonHTTPResponse(request.url!, 404, "{\"error\":\"not found\"}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        let state = try await session.connect(token: "  \(candidate)  ")
        XCTAssertEqual(state, .authenticated)
        let actorState = await session.state
        let actorToken = await session.token
        XCTAssertEqual(actorState, .authenticated)
        XCTAssertEqual(actorToken, candidate)
        XCTAssertEqual(try store.load(), candidate)
        let requests = transport.requests
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0].url?.path, "/api/v1/auth/status")
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), "Bearer \(candidate)")
    }

    func testConnectJSONLoginSuccessSavesToken() async throws {
        let candidate = "connect-login-value"
        let store = InMemoryTokenStore()
        let transport = StubTransport { request, _ in
            if request.url?.path == "/api/v1/auth/status" {
                return jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":false}")
            }
            if request.url?.path == "/api/v1/auth/login" && request.httpMethod == "POST" {
                let body = request.httpBody.flatMap { try? JSONDecoder().decode(AuthLoginRequest.self, from: $0) }
                if body?.token == candidate {
                    return jsonHTTPResponse(request.url!, 200, "{\"ok\":true,\"required\":true}")
                }
                return jsonHTTPResponse(request.url!, 401, "{\"error\":\"invalid token\"}")
            }
            return jsonHTTPResponse(request.url!, 404, "{\"error\":\"not found\"}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        let state = try await session.connect(token: candidate)
        XCTAssertEqual(state, .authenticated)
        let actorState = await session.state
        let actorToken = await session.token
        XCTAssertEqual(actorState, .authenticated)
        XCTAssertEqual(actorToken, candidate)
        XCTAssertEqual(try store.load(), candidate)
        let requests = transport.requests
        XCTAssertEqual(requests.map { $0.url?.path }, ["/api/v1/auth/status", "/api/v1/auth/login"])
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), "Bearer \(candidate)")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Content-Type"), "application/json")
        let loginBody = try JSONDecoder().decode(AuthLoginRequest.self, from: try XCTUnwrap(requests[1].httpBody))
        XCTAssertEqual(loginBody.token, candidate)
    }

    func testConnectInvalidToken401ClearsStateAndStoredToken() async throws {
        let old = "old-stored-value"
        let store = InMemoryTokenStore(token: old)
        let errorBody = try FixtureLoader.text("fixtures/error-invalid-token.json")
        let transport = StubTransport { request, _ in
            if request.url?.path == "/api/v1/auth/status" {
                return jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":false}")
            }
            if request.url?.path == "/api/v1/auth/login" {
                return jsonHTTPResponse(request.url!, 401, errorBody)
            }
            return jsonHTTPResponse(request.url!, 404, "{\"error\":\"not found\"}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        do {
            _ = try await session.connect(token: "invalid-candidate-value")
            XCTFail("expected invalid token")
        } catch let error as CtrlAuthError {
            XCTAssertEqual(error, .invalidToken)
        }
        let actorState = await session.state
        let actorToken = await session.token
        XCTAssertEqual(actorState, .required)
        XCTAssertNil(actorToken)
        XCTAssertNil(try store.load())
        let requests = transport.requests
        XCTAssertEqual(requests.map { $0.url?.path }, ["/api/v1/auth/status", "/api/v1/auth/login"])
    }

    func testConnectForbiddenAndBlankTokenFailures() async throws {
        let store = InMemoryTokenStore()
        let transport = StubTransport { request, _ in
            if request.url?.path == "/api/v1/auth/status" {
                return jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":false}")
            }
            return jsonHTTPResponse(request.url!, 403, "{\"error\":\"forbidden\"}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        do {
            _ = try await session.connect(token: "   ")
            XCTFail("expected missing token")
        } catch let error as CtrlAuthError {
            XCTAssertEqual(error, .missingToken)
        }
        let afterMissing = await session.state
        XCTAssertEqual(afterMissing, .required)
        do {
            _ = try await session.connect(token: "forbidden-candidate")
            XCTFail("expected invalid token")
        } catch let error as CtrlAuthError {
            XCTAssertEqual(error, .invalidToken)
        }
        let afterForbidden = await session.state
        XCTAssertEqual(afterForbidden, .required)
        XCTAssertNil(try store.load())
    }

    func testRestoreStoredInvalidTokenClearsStoreAndReturnsRequired() async throws {
        let store = InMemoryTokenStore(token: "stale-stored-value")
        let transport = StubTransport { request, _ in
            jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":false}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        let state = try await session.restore()
        XCTAssertEqual(state, .required)
        let actorState = await session.state
        let actorToken = await session.token
        XCTAssertEqual(actorState, .required)
        XCTAssertNil(actorToken)
        XCTAssertNil(try store.load())
    }

    func testExpiredResource401ClassifiesAndClearsStoredToken() async throws {
        let stored = "expiring-session-value"
        let store = InMemoryTokenStore(token: stored)
        let transport = StubTransport { request, _ in
            if request.url?.path == "/api/v1/auth/status" {
                return jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":true}")
            }
            if request.url?.path == "/api/v1/focus" {
                return jsonHTTPResponse(request.url!, 401, "{\"error\":\"unauthorized\"}")
            }
            return jsonHTTPResponse(request.url!, 404, "{\"error\":\"not found\"}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        let restored = try await session.restore()
        XCTAssertEqual(restored, .authenticated)
        let client = try await session.authorizedClient()
        do {
            _ = try await client.focusList()
            XCTFail("expected unauthorized")
        } catch {
            let classified = await session.classify(error)
            XCTAssertEqual(classified, .unauthorized)
        }
        let actorState = await session.state
        let actorToken = await session.token
        XCTAssertEqual(actorState, .required)
        XCTAssertNil(actorToken)
        XCTAssertNil(try store.load())
        do {
            _ = try await session.authorizedClient()
            XCTFail("expected missing token")
        } catch let error as CtrlAuthError {
            XCTAssertEqual(error, .missingToken)
        }
    }

    func testHandleUnauthorizedAndSendHelperClearState() async throws {
        let stored = "handled-session-value"
        let store = InMemoryTokenStore(token: stored)
        let transport = StubTransport { request, _ in
            if request.url?.path == "/api/v1/auth/status" {
                return jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":true}")
            }
            return jsonHTTPResponse(request.url!, 200, "{\"items\":[],\"unreadCount\":0}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        _ = try await session.restore()
        let unauthorized = await session.handleUnauthorized()
        XCTAssertEqual(unauthorized, .unauthorized)
        let state = await session.state
        XCTAssertEqual(state, .required)
        XCTAssertNil(try store.load())
        try store.save(stored)
        _ = try await session.restore()
        let client = try await session.authorizedClient()
        let response = try await client.focusList()
        XCTAssertEqual(response.items.count, 0)
        let afterSendState = await session.state
        XCTAssertEqual(afterSendState, .authenticated)
    }

    func testRestoreServerWithoutAuthRequiredAuthenticatesWithoutToken() async throws {
        let store = InMemoryTokenStore()
        let transport = StubTransport { request, _ in
            jsonHTTPResponse(request.url!, 200, "{\"required\":false,\"authenticated\":false}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        let state = try await session.restore()
        XCTAssertEqual(state, .authenticated)
        let actorState = await session.state
        let actorToken = await session.token
        XCTAssertEqual(actorState, .authenticated)
        XCTAssertNil(actorToken)
        XCTAssertNil(try store.load())
        let requests = transport.requests
        XCTAssertEqual(requests.count, 1)
        XCTAssertNil(requests[0].value(forHTTPHeaderField: "Authorization"))
        do {
            _ = try await session.authorizedClient()
            XCTFail("expected missing token")
        } catch let error as CtrlAuthError {
            XCTAssertEqual(error, .missingToken)
        }
    }

    func testLogoutClearsStoredTokenAndRechecksStatus() async throws {
        let stored = "logout-session-value"
        let store = InMemoryTokenStore(token: stored)
        let transport = StubTransport { request, _ in
            if request.url?.path == "/api/v1/auth/logout" && request.httpMethod == "POST" {
                return jsonHTTPResponse(request.url!, 200, "{\"ok\":true}")
            }
            if request.url?.path == "/api/v1/auth/status" {
                let authenticated = request.value(forHTTPHeaderField: "Authorization") == "Bearer \(stored)"
                let body = authenticated
                    ? "{\"required\":true,\"authenticated\":true}"
                    : "{\"required\":true,\"authenticated\":false}"
                return jsonHTTPResponse(request.url!, 200, body)
            }
            return jsonHTTPResponse(request.url!, 404, "{\"error\":\"not found\"}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        _ = try await session.restore()
        let state = await session.logout()
        XCTAssertEqual(state, .required)
        let actorToken = await session.token
        XCTAssertNil(actorToken)
        XCTAssertNil(try store.load())
        let requests = transport.requests
        XCTAssertEqual(requests.map { $0.url?.path }, ["/api/v1/auth/status", "/api/v1/auth/logout", "/api/v1/auth/status"])
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Authorization"), "Bearer \(stored)")
        XCTAssertNil(requests[2].value(forHTTPHeaderField: "Authorization"))
    }

    func testLogoutIsBestEffortWhenServerFails() async throws {
        let stored = "logout-failure-value"
        let store = InMemoryTokenStore(token: stored)
        let transport = StubTransport { request, _ in
            if request.url?.path == "/api/v1/auth/logout" {
                return jsonHTTPResponse(request.url!, 500, "{\"error\":\"unavailable\"}")
            }
            if request.url?.path == "/api/v1/auth/status" {
                let authenticated = request.value(forHTTPHeaderField: "Authorization") == "Bearer \(stored)"
                let body = authenticated
                    ? "{\"required\":true,\"authenticated\":true}"
                    : "{\"required\":true,\"authenticated\":false}"
                return jsonHTTPResponse(request.url!, 200, body)
            }
            return jsonHTTPResponse(request.url!, 404, "{\"error\":\"not found\"}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: transport.transport)
        _ = try await session.restore()
        let state = await session.logout()
        XCTAssertEqual(state, .required)
        let actorToken = await session.token
        XCTAssertNil(actorToken)
        XCTAssertNil(try store.load())
    }

    func testCancellationPropagatesFromRestoreConnectAndLogoutBestEffort() async throws {
        let cancelTransport = StubTransport { _, _ in
            throw CancellationError()
        }
        let store = InMemoryTokenStore(token: "cancel-session-value")
        let session = AuthSession(serverURL: baseURL, tokenStore: store, transport: cancelTransport.transport)
        do {
            _ = try await session.restore()
            XCTFail("expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("expected CancellationError, got \(error)")
        }
        do {
            _ = try await session.connect(token: "cancel-connect-value")
            XCTFail("expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("expected CancellationError, got \(error)")
        }
        let urlCancelTransport = StubTransport { _, _ in
            throw URLError(.cancelled)
        }
        let session2 = AuthSession(serverURL: baseURL, tokenStore: store, transport: urlCancelTransport.transport)
        do {
            _ = try await session2.restore()
            XCTFail("expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("expected CancellationError, got \(error)")
        }
        let logoutState = await session2.logout()
        XCTAssertEqual(logoutState, .required)
        XCTAssertNil(try store.load())
    }

    func testTokenStoreLoadAndSaveFailuresSetFailedState() async throws {
        let failingStore = FailingLoadTokenStore()
        let transport = StubTransport { request, _ in
            jsonHTTPResponse(request.url!, 200, "{\"required\":true,\"authenticated\":true}")
        }
        let session = AuthSession(serverURL: baseURL, tokenStore: failingStore, transport: transport.transport)
        let restored = try await session.restore()
        guard case .failed = restored else {
            XCTFail("expected failed state")
            return
        }
        XCTAssertTrue(transport.requests.isEmpty)
    }
}

private struct FailingLoadTokenStore: TokenStore {
    struct Failure: Error {}

    func load() throws -> String? { throw Failure() }
    func save(_ token: String) throws { throw Failure() }
    func delete() throws { throw Failure() }
}
