import Foundation

public struct SSEDeduplicator: Sendable {
    public let capacity: Int
    private var order: [String] = []
    private var seen: Set<String> = []

    public init(capacity: Int = 512) {
        self.capacity = max(1, capacity)
    }

    public var count: Int {
        seen.count
    }

    public mutating func accept(_ frame: SSEFrame) -> Bool {
        let key = Self.key(for: frame)
        if seen.contains(key) {
            return false
        }
        seen.insert(key)
        order.append(key)
        if order.count > capacity {
            let expired = order.removeFirst()
            seen.remove(expired)
        }
        return true
    }

    public mutating func reset() {
        order.removeAll(keepingCapacity: true)
        seen.removeAll(keepingCapacity: true)
    }

    public static func key(for frame: SSEFrame) -> String {
        if let id = frame.id, !id.isEmpty {
            return "id:\(id)"
        }
        return "content:\(frame.event ?? "")\u{1F}\(frame.data)"
    }
}
