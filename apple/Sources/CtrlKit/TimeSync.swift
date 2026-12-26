import Foundation

public struct TimeSample: Codable, Equatable, Sendable {
    public var t0: Double
    public var t1: Double
    public var t2: Double
    public var t3: Double
    public var offsetMs: Double
    public var rttMs: Double

    public init(t0: Double, t1: Double, t2: Double, t3: Double, offsetMs: Double, rttMs: Double) {
        self.t0 = t0
        self.t1 = t1
        self.t2 = t2
        self.t3 = t3
        self.offsetMs = offsetMs
        self.rttMs = rttMs
    }

    public static func compute(
        serverNowMs: Double,
        requestStartMonoMs: Double,
        responseEndMonoMs: Double,
        requestStartWallMs: Double? = nil
    ) -> TimeSample {
        computeSample(
            serverNowMs: serverNowMs,
            requestStartMonoMs: requestStartMonoMs,
            responseEndMonoMs: responseEndMonoMs,
            requestStartWallMs: requestStartWallMs
        )
    }
}

public func computeSample(
    serverNowMs: Double,
    requestStartMonoMs: Double,
    responseEndMonoMs: Double,
    requestStartWallMs: Double? = nil
) -> TimeSample {
    let rtt = max(0, responseEndMonoMs - requestStartMonoMs)
    let t0 = requestStartWallMs ?? requestStartMonoMs
    let t3 = t0 + rtt
    let midpoint = t0 + (t3 - t0) / 2
    let offset = serverNowMs - midpoint
    return TimeSample(t0: t0, t1: serverNowMs, t2: serverNowMs, t3: t3, offsetMs: offset, rttMs: rtt)
}

public func medianOf(_ values: [Double]) -> Double? {
    let sorted = values.filter(\.isFinite).sorted()
    guard !sorted.isEmpty else { return nil }
    let middle = sorted.count / 2
    if sorted.count % 2 == 1 {
        return sorted[middle]
    }
    return (sorted[middle - 1] + sorted[middle]) / 2
}

public enum TimeSyncError: Error, Equatable, Sendable {
    case unavailable
    case invalidPayload
}

extension TimePayload {
    public var epochMs: Double? {
        if nowMs > 0 {
            return Double(nowMs)
        }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: serverNow) {
            return date.timeIntervalSince1970 * 1000
        }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        if let date = plain.date(from: serverNow) {
            return date.timeIntervalSince1970 * 1000
        }
        return nil
    }
}

public final class ServerTimeSync: @unchecked Sendable {
    public let sampleWindow: Int
    public let outlierThresholdMs: Double
    public let maxRttMs: Double

    private let lock = NSLock()
    private let fetch: (@Sendable () async throws -> TimePayload)?
    private let client: CtrlAPIClient?
    private let monoNow: @Sendable () -> Double
    private let wallNow: @Sendable () -> Double
    private var samples: [TimeSample] = []
    private var offsetValue: Double
    private var outlierStreak = 0
    private var synchronized = false
    private var lastRttMs: Double?
    private var errorMessage: String?
    private var syncTotal = 0

    public init(
        client: CtrlAPIClient? = nil,
        fetch: (@Sendable () async throws -> TimePayload)? = nil,
        sampleCount: Int = 5,
        outlierThresholdMs: Double = 3000,
        maxRttMs: Double = 5000,
        wallNow: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 * 1000 },
        monoNow: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime * 1000 }
    ) {
        self.sampleWindow = max(1, sampleCount)
        self.outlierThresholdMs = outlierThresholdMs
        self.maxRttMs = maxRttMs
        self.fetch = fetch
        self.client = client
        self.wallNow = wallNow
        self.monoNow = monoNow
        self.offsetValue = wallNow() - monoNow()
    }

    public static func computeSample(
        serverNowMs: Double,
        requestStartMonoMs: Double,
        responseEndMonoMs: Double,
        requestStartWallMs: Double? = nil
    ) -> TimeSample {
        TimeSample.compute(
            serverNowMs: serverNowMs,
            requestStartMonoMs: requestStartMonoMs,
            responseEndMonoMs: responseEndMonoMs,
            requestStartWallMs: requestStartWallMs
        )
    }

    public static func medianOf(_ values: [Double]) -> Double? {
        let sorted = values.filter(\.isFinite).sorted()
        guard !sorted.isEmpty else { return nil }
        let middle = sorted.count / 2
        if sorted.count % 2 == 1 {
            return sorted[middle]
        }
        return (sorted[middle - 1] + sorted[middle]) / 2
    }

    public var sampleCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return samples.count
    }

    public var currentOffsetMs: Double {
        lock.lock()
        defer { lock.unlock() }
        return offsetValue
    }

    public var offsetMs: Double {
        currentOffsetMs
    }

    public var rttMs: Double? {
        lock.lock()
        defer { lock.unlock() }
        return lastRttMs
    }

    public var isSynced: Bool {
        lock.lock()
        defer { lock.unlock() }
        return synchronized
    }

    public var synced: Bool {
        isSynced
    }

    public var totalSyncs: Int {
        lock.lock()
        defer { lock.unlock() }
        return syncTotal
    }

    public var syncCount: Int {
        totalSyncs
    }

    public var error: String? {
        lock.lock()
        defer { lock.unlock() }
        return errorMessage
    }

    public var lastError: String? {
        error
    }

    public func now(monotonicMs: Double) -> Double {
        lock.lock()
        defer { lock.unlock() }
        return monotonicMs + offsetValue
    }

    public func now() -> Double {
        now(monotonicMs: monoNow())
    }

    @discardableResult
    public func applySample(_ sample: TimeSample) -> Bool {
        guard sample.offsetMs.isFinite, sample.rttMs.isFinite, sample.rttMs >= 0 else {
            setError("time sync sample is invalid")
            return false
        }
        if sample.rttMs > maxRttMs {
            setError("time sync rtt \(Int(sample.rttMs.rounded()))ms rejected")
            return false
        }
        lock.lock()
        defer { lock.unlock() }
        if samples.isEmpty {
            samples = [sample]
            outlierStreak = 0
            offsetValue = sample.offsetMs
            synchronized = true
            lastRttMs = sample.rttMs
            errorMessage = nil
            syncTotal += 1
            return true
        }
        if abs(sample.offsetMs - offsetValue) > outlierThresholdMs {
            outlierStreak += 1
            if outlierStreak < 2 {
                errorMessage = "time sync outlier discarded"
                return false
            }
            samples = []
            outlierStreak = 0
        } else {
            outlierStreak = 0
        }
        samples.append(sample)
        if samples.count > sampleWindow {
            samples.removeFirst(samples.count - sampleWindow)
        }
        if let median = Self.medianOf(samples.map(\.offsetMs)) {
            offsetValue = median
        }
        synchronized = true
        lastRttMs = sample.rttMs
        errorMessage = nil
        syncTotal += 1
        return true
    }

    @discardableResult
    public func apply(_ sample: TimeSample) -> Bool {
        applySample(sample)
    }

    @discardableResult
    public func sampleOnce() async -> Bool {
        let startMono = monoNow()
        do {
            let payload = try await fetchPayload()
            let endMono = monoNow()
            guard let serverMs = payload.epochMs else {
                setError("time sync payload missing server time")
                return false
            }
            let sample = Self.computeSample(
                serverNowMs: serverMs,
                requestStartMonoMs: startMono,
                responseEndMonoMs: endMono
            )
            return applySample(sample)
        } catch {
            setError(error.localizedDescription)
            return false
        }
    }

    @discardableResult
    public func sync() async -> Bool {
        await sampleOnce()
    }

    @discardableResult
    public func syncOnce() async -> Bool {
        await sampleOnce()
    }

    @discardableResult
    public func sample(_ count: Int) async -> Bool {
        var accepted = false
        for _ in 0..<max(0, count) {
            if await sampleOnce() {
                accepted = true
            }
        }
        return accepted
    }

    private func fetchPayload() async throws -> TimePayload {
        if let fetch {
            return try await fetch()
        }
        if let client {
            return try await client.time()
        }
        throw TimeSyncError.unavailable
    }

    private func setError(_ message: String) {
        lock.lock()
        defer { lock.unlock() }
        errorMessage = message
    }
}
