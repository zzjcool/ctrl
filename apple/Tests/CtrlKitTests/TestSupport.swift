import Foundation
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
