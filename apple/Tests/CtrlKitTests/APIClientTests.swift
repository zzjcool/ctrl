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
}
