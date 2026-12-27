import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import CtrlKit

enum FixtureLoader {
    static var contractsDirectory: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("../../Contracts")
            .standardizedFileURL
    }

    static func url(_ relativePath: String) -> URL {
        contractsDirectory.appendingPathComponent(relativePath).standardizedFileURL
    }

    static func data(_ relativePath: String) throws -> Data {
        let fileURL = url(relativePath)
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            throw XCTSkip("missing fixture: \(fileURL.path)")
        }
        return try Data(contentsOf: fileURL)
    }

    static func text(_ relativePath: String) throws -> String {
        let raw = try data(relativePath)
        return String(decoding: raw, as: UTF8.self)
    }

    static func decode<T: Decodable>(_ type: T.Type, _ relativePath: String) throws -> T {
        let raw = try data(relativePath)
        return try JSONDecoder().decode(type, from: raw)
    }
}

final class LockedRecorder<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [Value] = []

    @discardableResult
    func append(_ value: Value) -> Int {
        lock.lock()
        defer { lock.unlock() }
        storage.append(value)
        return storage.count
    }

    var values: [Value] {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }
}

final class StubTransport: @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest, Int) async throws -> (Data, URLResponse)

    private let lock = NSLock()
    private var storedRequests: [URLRequest] = []
    private let handler: Handler

    init(handler: @escaping Handler) {
        self.handler = handler
    }

    convenience init(_ handler: @escaping Handler) {
        self.init(handler: handler)
    }

    var requests: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return storedRequests
    }

    private func record(_ request: URLRequest) -> Int {
        lock.lock()
        defer { lock.unlock() }
        storedRequests.append(request)
        return storedRequests.count
    }

    var transport: APITransport {
        { [self] request in
            let index = record(request)
            return try await handler(request, index)
        }
    }
}

func makeHTTPResponse(
    url: URL,
    status: Int,
    headers: [String: String] = ["Content-Type": "application/json"]
) -> HTTPURLResponse {
    HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
}

func jsonHTTPResponse(_ url: URL, _ status: Int, _ body: String) -> (Data, URLResponse) {
    (Data(body.utf8), makeHTTPResponse(url: url, status: status))
}
