import Foundation
import XCTest
@testable import CtrlKit

private struct ThrowingTokenStore: TokenStore {
    struct Failure: Error {}

    func load() throws -> String? { throw Failure() }
    func save(_ token: String) throws { throw Failure() }
    func delete() throws { throw Failure() }
}

final class TokenStoreTests: XCTestCase {
    func testInMemoryTokenStoreLifecycle() throws {
        let store = InMemoryTokenStore()
        XCTAssertNil(try store.load())
        try store.save("first-value")
        XCTAssertEqual(try store.load(), "first-value")
        try store.save("second-value")
        XCTAssertEqual(try store.load(), "second-value")
        try store.delete()
        XCTAssertNil(try store.load())
        try store.delete()
        XCTAssertNil(try store.load())
        let initialized = InMemoryTokenStore(token: "initial-value")
        XCTAssertEqual(try initialized.load(), "initial-value")
        let named = InMemoryTokenStore(initial: "named-value")
        XCTAssertEqual(try named.load(), "named-value")
    }

    func testProtocolBehaviorAndThrowingStore() throws {
        let store: any TokenStore = InMemoryTokenStore()
        try store.save("protocol-value")
        XCTAssertEqual(try store.load(), "protocol-value")
        try store.delete()
        XCTAssertNil(try store.load())
        let failing: any TokenStore = ThrowingTokenStore()
        XCTAssertThrowsError(try failing.load())
        XCTAssertThrowsError(try failing.save("ignored"))
        XCTAssertThrowsError(try failing.delete())
    }

    func testInMemoryTokenStoreThreadSafety() async throws {
        let store = InMemoryTokenStore()
        try await withThrowingTaskGroup(of: Void.self) { group in
            for index in 0..<64 {
                group.addTask {
                    try store.save("value-\(index)")
                    _ = try store.load()
                    try store.delete()
                    try store.save("final-\(index)")
                }
            }
            try await group.waitForAll()
        }
        let loaded = try store.load()
        XCTAssertNotNil(loaded)
        XCTAssertTrue(loaded?.hasPrefix("final-") == true)
        try store.save("stable")
        let reads = LockedRecorder<String>()
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<64 {
                group.addTask {
                    if let value = try? store.load() {
                        reads.append(value)
                    }
                }
            }
            await group.waitForAll()
        }
        XCTAssertEqual(reads.values.count, 64)
        XCTAssertTrue(reads.values.allSatisfy { $0 == "stable" })
    }
}
