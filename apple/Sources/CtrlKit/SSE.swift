import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct SSEFrame: Equatable, Sendable {
    public var event: String?
    public var data: String
    public var id: String?
    public var retryMs: Int?

    public init(event: String? = nil, data: String = "", id: String? = nil, retryMs: Int? = nil) {
        self.event = event
        self.data = data
        self.id = id
        self.retryMs = retryMs
    }
}

public struct SSEFrameEvent: Codable, Equatable, Sendable {
    public var topic: String
    public var at: String
    public var data: JSONValue

    public init(topic: String, at: String, data: JSONValue) {
        self.topic = topic
        self.at = at
        self.data = data
    }
}

extension SSEFrame {
    public func decode<T: Decodable>(_ type: T.Type, decoder: JSONDecoder = JSONDecoder()) throws -> T {
        try decoder.decode(type, from: Data(data.utf8))
    }

    public func decodeEvent(decoder: JSONDecoder = JSONDecoder()) throws -> SSEFrameEvent {
        try decode(SSEFrameEvent.self, decoder: decoder)
    }
}

public func retryDelay(attempt: Int, baseMs: Int = 900, maxMs: Int = 30_000) -> Int {
    let floor = baseMs > 0 ? baseMs : 900
    let ceiling = maxMs >= floor ? maxMs : 30_000
    let tries = max(0, min(attempt, 8))
    let grown = floor * (1 << tries)
    return min(max(grown, floor), ceiling)
}

public struct SSEParser: Sendable {
    private var lineBuffer: [UInt8] = []
    private var event: String?
    private var dataLines: [String] = []
    private var id: String?
    private var retryMs: Int?
    private var hasContent = false

    public init() {}

    public mutating func consume(line rawLine: String) -> [SSEFrame] {
        var line = rawLine
        while let last = line.utf8.last, last == 13 || last == 10 {
            line.removeLast()
        }
        if line.isEmpty {
            return flush()
        }
        if line.hasPrefix(":") {
            return []
        }
        let field: String
        var value: String
        if let colon = line.firstIndex(of: ":") {
            field = String(line[..<colon])
            let after = line.index(after: colon)
            value = String(line[after...])
            if value.hasPrefix(" ") {
                value.removeFirst()
            }
        } else {
            field = line
            value = ""
        }
        switch field {
        case "event":
            event = value
            hasContent = true
        case "data":
            dataLines.append(value)
            hasContent = true
        case "id":
            if !value.contains("\0") {
                id = value
                hasContent = true
            }
        case "retry":
            if !value.isEmpty, value.utf8.allSatisfy({ $0 >= 48 && $0 <= 57 }), let parsed = Int(value) {
                retryMs = parsed
                hasContent = true
            }
        default:
            break
        }
        return []
    }

    public mutating func consume(chunk: String) -> [SSEFrame] {
        lineBuffer.append(contentsOf: chunk.utf8)
        var frames: [SSEFrame] = []
        while let newline = lineBuffer.firstIndex(of: 10) {
            var bytes = Array(lineBuffer[..<newline])
            lineBuffer.removeFirst(newline + 1)
            if bytes.last == 13 {
                bytes.removeLast()
            }
            let line = String(decoding: bytes, as: UTF8.self)
            frames.append(contentsOf: consume(line: line))
        }
        return frames
    }

    public mutating func finish() -> [SSEFrame] {
        var frames: [SSEFrame] = []
        if !lineBuffer.isEmpty {
            let remaining = String(decoding: lineBuffer, as: UTF8.self)
            lineBuffer = []
            frames.append(contentsOf: consume(line: remaining))
        }
        frames.append(contentsOf: flush())
        return frames
    }

    private mutating func flush() -> [SSEFrame] {
        guard hasContent else {
            event = nil
            id = nil
            retryMs = nil
            dataLines = []
            return []
        }
        let frame = SSEFrame(
            event: event.flatMap { $0.isEmpty ? nil : $0 },
            data: dataLines.joined(separator: "\n"),
            id: id,
            retryMs: retryMs
        )
        event = nil
        id = nil
        retryMs = nil
        dataLines = []
        hasContent = false
        return [frame]
    }
}

public func parseStream(_ text: String) -> [SSEFrame] {
    var parser = SSEParser()
    var frames = parser.consume(chunk: text)
    frames.append(contentsOf: parser.finish())
    return frames
}

public func parseStream<S: Sequence>(lines: S) -> [SSEFrame] where S.Element == String {
    var parser = SSEParser()
    var frames: [SSEFrame] = []
    for line in lines {
        frames.append(contentsOf: parser.consume(line: line))
    }
    frames.append(contentsOf: parser.finish())
    return frames
}

public func parseStream(_ lines: [String]) -> [SSEFrame] {
    parseStream(lines: lines)
}

public enum SSEConnectionState: Equatable, Sendable {
    case idle
    case connecting
    case open
    case retrying(attempt: Int, delayMs: Int)
    case closed
}

public enum SSEError: Error, Equatable, Sendable {
    case invalidResponse
    case httpStatus(Int)
    case disconnected
}

public struct SSERetryPolicy: Equatable, Sendable {
    public var baseMs: Int
    public var maxMs: Int

    public init(baseMs: Int = 900, maxMs: Int = 30_000) {
        self.baseMs = baseMs
        self.maxMs = maxMs
    }

    public func delay(attempt: Int) -> Int {
        retryDelay(attempt: attempt, baseMs: baseMs, maxMs: maxMs)
    }
}

public struct SSETransportStream: Sendable {
    public let statusCode: Int?
    public let frames: AsyncThrowingStream<SSEFrame, Error>

    public init(statusCode: Int? = nil, frames: AsyncThrowingStream<SSEFrame, Error>) {
        self.statusCode = statusCode
        self.frames = frames
    }
}

public typealias SSETransport = @Sendable (URLRequest) async throws -> SSETransportStream

public actor SSEClient {
    public let endpoint: URL
    public let token: String?
    public let retryPolicy: SSERetryPolicy
    public let deduplicate: Bool
    public private(set) var lastEventId: String?
    public private(set) var state: SSEConnectionState = .idle

    private let session: URLSession
    private let sleep: @Sendable (Int) async throws -> Void
    private let transport: SSETransport
    private var dedupe: SSEDeduplicator
    private var loopTask: Task<Void, Never>?
    private var frameContinuation: AsyncStream<SSEFrame>.Continuation?
    private var onFrame: (@Sendable (SSEFrame) -> Void)?
    private var onState: (@Sendable (SSEConnectionState) -> Void)?

    public init(
        endpoint: URL,
        token: String? = nil,
        session: URLSession? = nil,
        lastEventId: String? = nil,
        retryPolicy: SSERetryPolicy = SSERetryPolicy(),
        deduplicate: Bool = true,
        sleep: @escaping @Sendable (Int) async throws -> Void = { ms in
            try await Task.sleep(nanoseconds: UInt64(max(0, ms)) * 1_000_000)
        },
        transport: SSETransport? = nil
    ) {
        self.endpoint = endpoint
        self.token = token
        self.retryPolicy = retryPolicy
        self.deduplicate = deduplicate
        let urlSession = session ?? URLSession(configuration: SSEClient.makeSessionConfiguration())
        self.session = urlSession
        self.sleep = sleep
        self.transport = transport ?? SSEClient.makeTransport(session: urlSession)
        self.lastEventId = lastEventId
        self.dedupe = SSEDeduplicator(capacity: 512)
    }

    public nonisolated static func makeSessionConfiguration(
        requestTimeout: TimeInterval = 30,
        resourceTimeout: TimeInterval = 0
    ) -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = requestTimeout
        configuration.timeoutIntervalForResource = resourceTimeout
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        return configuration
    }

    public nonisolated static func makeRequest(
        endpoint: URL,
        token: String?,
        lastEventId: String?
    ) -> URLRequest {
        var components = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)
        if let lastEventId, !lastEventId.isEmpty {
            var items = components?.queryItems ?? []
            items.removeAll { $0.name == "lastEventId" }
            items.append(URLQueryItem(name: "lastEventId", value: lastEventId))
            components?.queryItems = items
        }
        let url = components?.url ?? endpoint
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        if let token, !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let lastEventId, !lastEventId.isEmpty {
            request.setValue(lastEventId, forHTTPHeaderField: "Last-Event-ID")
        }
        return request
    }

    public func makeRequest() -> URLRequest {
        SSEClient.makeRequest(endpoint: endpoint, token: token, lastEventId: lastEventId)
    }

    @discardableResult
    public func start(
        onFrame: (@Sendable (SSEFrame) -> Void)? = nil,
        onState: (@Sendable (SSEConnectionState) -> Void)? = nil
    ) -> AsyncStream<SSEFrame> {
        loopTask?.cancel()
        loopTask = nil
        frameContinuation?.finish()
        dedupe = SSEDeduplicator(capacity: 512)
        self.onFrame = onFrame
        self.onState = onState
        let (stream, continuation) = AsyncStream.makeStream(of: SSEFrame.self, bufferingPolicy: .bufferingNewest(512))
        frameContinuation = continuation
        state = .connecting
        emitState(.connecting)
        loopTask = Task { [weak self] in
            await self?.runLoop()
        }
        return stream
    }

    public func stop() {
        loopTask?.cancel()
        loopTask = nil
        finishFrames()
        emitState(.closed)
    }

    private func runLoop() async {
        var attempt = 0
        while !Task.isCancelled {
            emitState(.connecting)
            let request = makeRequest()
            do {
                let stream = try await transport(request)
                if Task.isCancelled {
                    break
                }
                emitState(.open)
                attempt = 0
                for try await frame in stream.frames {
                    if Task.isCancelled {
                        break
                    }
                    let accepted = deduplicate ? dedupe.accept(frame) : true
                    guard accepted else { continue }
                    if let id = frame.id, !id.isEmpty {
                        lastEventId = id
                    }
                    emitFrame(frame)
                }
                if Task.isCancelled {
                    break
                }
                throw SSEError.disconnected
            } catch is CancellationError {
                break
            } catch {
                if Task.isCancelled {
                    break
                }
                let delay = retryPolicy.delay(attempt: attempt)
                attempt += 1
                emitState(.retrying(attempt: attempt, delayMs: delay))
                do {
                    try await sleep(delay)
                } catch {
                    break
                }
            }
        }
        if !Task.isCancelled {
            emitState(.closed)
        }
        finishFrames()
    }

    private func emitState(_ next: SSEConnectionState) {
        state = next
        onState?(next)
    }

    private func emitFrame(_ frame: SSEFrame) {
        frameContinuation?.yield(frame)
        onFrame?(frame)
    }

    private func finishFrames() {
        frameContinuation?.finish()
        frameContinuation = nil
    }

    private nonisolated static func makeTransport(session: URLSession) -> SSETransport {
#if canImport(Darwin)
        return { request in
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw SSEError.invalidResponse
            }
            guard (200..<300).contains(http.statusCode) else {
                throw SSEError.httpStatus(http.statusCode)
            }
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                let task = Task {
                    var parser = SSEParser()
                    do {
                        for try await line in bytes.lines {
                            for frame in parser.consume(line: line) {
                                continuation.yield(frame)
                            }
                        }
                        for frame in parser.finish() {
                            continuation.yield(frame)
                        }
                        continuation.finish()
                    } catch {
                        continuation.finish(throwing: error)
                    }
                }
                continuation.onTermination = { _ in
                    task.cancel()
                }
            }
            return SSETransportStream(statusCode: http.statusCode, frames: frames)
        }
#else
        return { request in
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw SSEError.invalidResponse
            }
            guard (200..<300).contains(http.statusCode) else {
                throw SSEError.httpStatus(http.statusCode)
            }
            let frames = AsyncThrowingStream<SSEFrame, Error> { continuation in
                let text = String(decoding: data, as: UTF8.self)
                for frame in parseStream(text) {
                    continuation.yield(frame)
                }
                continuation.finish()
            }
            return SSETransportStream(statusCode: http.statusCode, frames: frames)
        }
#endif
    }
}
