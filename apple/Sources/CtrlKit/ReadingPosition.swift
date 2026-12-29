import Foundation

public enum TimelineAnchor {
    public static func pick(tops: [Int: CGFloat], viewportHeight: CGFloat) -> Int? {
        guard !tops.isEmpty, viewportHeight > 0 else { return nil }
        let visible = tops.filter { $0.value > -viewportHeight && $0.value < viewportHeight }
        let pool = visible.isEmpty ? tops : visible
        let nearTop = pool.filter { $0.value > -120 }
        if let picked = nearTop.min(by: { $0.value < $1.value }) {
            return picked.key
        }
        return pool.max(by: { $0.value < $1.value })?.key
    }
}
