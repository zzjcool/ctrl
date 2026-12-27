import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum CtrlAuthState: Equatable, Sendable {
    case unknown
    case checking
    case authenticated
    case required
    case failed(String)
}

public enum CtrlAuthError: Error, Equatable, Sendable {
    case missingToken
    case invalidToken
    case unauthorized
    case transport(String)
    case server(Int, String)
}

extension CtrlAuthError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .missingToken:
            return "missing token"
        case .invalidToken:
            return "invalid token"
        case .unauthorized:
            return "unauthorized"
        case .transport(let message):
            return "transport failed: \(message)"
        case .server(let code, let body):
            return body.isEmpty ? "server error: HTTP \(code)" : "server error: HTTP \(code): \(body)"
        }
    }
}

public actor AuthSession {
    public let serverURL: URL
    public let tokenStore: any TokenStore
    public private(set) var token: String?
    public private(set) var state: CtrlAuthState = .unknown

    private let baseClient: CtrlAPIClient
    private let retryPolicy: APIRetryPolicy
    private let sleep: APISleep?

    public init(
        serverURL: URL,
        tokenStore: any TokenStore = InMemoryTokenStore(),
        token: String? = nil,
        transport: APITransport? = nil,
        retryPolicy: APIRetryPolicy = .default,
        sleep: APISleep? = nil
    ) {
        self.serverURL = serverURL
        self.tokenStore = tokenStore
        self.token = Self.normalized(token)
        self.baseClient = CtrlAPIClient(
            baseURL: serverURL,
            token: nil,
            transport: transport,
            sleep: sleep
        )
        self.retryPolicy = retryPolicy
        self.sleep = sleep
    }

    public init(
        serverURL: URL,
        tokenStore: any TokenStore = InMemoryTokenStore(),
        token: String? = nil,
        client: CtrlAPIClient,
        retryPolicy: APIRetryPolicy = .default,
        sleep: APISleep? = nil
    ) {
        self.serverURL = serverURL
        self.tokenStore = tokenStore
        self.token = Self.normalized(token ?? client.token)
        self.baseClient = client
        self.retryPolicy = retryPolicy
        self.sleep = sleep
    }

    public init(
        client: CtrlAPIClient,
        tokenStore: any TokenStore = InMemoryTokenStore(),
        token: String? = nil,
        retryPolicy: APIRetryPolicy = .default,
        sleep: APISleep? = nil
    ) {
        self.serverURL = client.baseURL
        self.tokenStore = tokenStore
        self.token = Self.normalized(token ?? client.token)
        self.baseClient = client
        self.retryPolicy = retryPolicy
        self.sleep = sleep
    }

    private static func normalized(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func makeClient(token override: String? = nil, explicit: Bool = false) -> CtrlAPIClient {
        var client = baseClient
        if explicit {
            client.token = override
        } else {
            client.token = token
        }
        return client
    }

    @discardableResult
    public func restore() async throws -> CtrlAuthState {
        state = .checking
        do {
            let stored = try tokenStore.load()
            token = Self.normalized(stored)
        } catch {
            state = .failed(String(describing: error))
            return state
        }
        do {
            let status = try await makeClient().authStatus(retryPolicy: retryPolicy, sleep: sleep)
            if Task.isCancelled {
                throw CancellationError()
            }
            if !status.required || status.authenticated {
                state = .authenticated
                return state
            }
            token = nil
            try? tokenStore.delete()
            state = .required
            return state
        } catch is CancellationError {
            state = .unknown
            throw CancellationError()
        } catch let error as CtrlAPIError {
            if Task.isCancelled {
                state = .unknown
                throw CancellationError()
            }
            if error.statusCode == 401 || error.statusCode == 403 {
                token = nil
                try? tokenStore.delete()
                state = .required
                return state
            }
            state = .failed(error.localizedDescription)
            return state
        } catch {
            if Task.isCancelled {
                state = .unknown
                throw CancellationError()
            }
            state = .failed(error.localizedDescription)
            return state
        }
    }

    @discardableResult
    public func connect(token rawToken: String) async throws -> CtrlAuthState {
        state = .checking
        guard let candidate = Self.normalized(rawToken) else {
            token = nil
            state = .required
            throw CtrlAuthError.missingToken
        }
        let candidateClient = makeClient(token: candidate, explicit: true)
        do {
            let status = try await candidateClient.authStatus(retryPolicy: retryPolicy, sleep: sleep)
            if Task.isCancelled {
                throw CancellationError()
            }
            if !status.required {
                try tokenStore.save(candidate)
                token = candidate
                state = .authenticated
                return state
            }
            if status.authenticated {
                try tokenStore.save(candidate)
                token = candidate
                state = .authenticated
                return state
            }
            let login = try await candidateClient.login(token: candidate, retryPolicy: retryPolicy, sleep: sleep)
            if Task.isCancelled {
                throw CancellationError()
            }
            guard login.ok else {
                throw CtrlAuthError.invalidToken
            }
            try tokenStore.save(candidate)
            token = candidate
            state = .authenticated
            return state
        } catch is CancellationError {
            state = .unknown
            throw CancellationError()
        } catch let error as CtrlAuthError {
            if error == .invalidToken {
                token = nil
                try? tokenStore.delete()
                state = .required
            } else if error == .missingToken {
                state = .required
            } else {
                state = .failed(error.localizedDescription)
            }
            throw error
        } catch let error as CtrlAPIError {
            if Task.isCancelled {
                state = .unknown
                throw CancellationError()
            }
            if error.statusCode == 401 || error.statusCode == 403 {
                token = nil
                try? tokenStore.delete()
                state = .required
                throw CtrlAuthError.invalidToken
            }
            if let message = error.body, !message.isEmpty {
                state = .failed(message)
            } else {
                state = .failed(error.localizedDescription)
            }
            if case .transport(let message) = error {
                throw CtrlAuthError.transport(message)
            }
            throw CtrlAuthError.server(error.statusCode ?? 0, error.body ?? error.localizedDescription)
        } catch {
            if Task.isCancelled {
                state = .unknown
                throw CancellationError()
            }
            let message = error.localizedDescription
            state = .failed(message)
            throw CtrlAuthError.transport(message)
        }
    }

    @discardableResult
    public func logout() async -> CtrlAuthState {
        let hadToken = token != nil
        if hadToken {
            _ = try? await makeClient().logout(retryPolicy: .none, sleep: sleep)
        }
        token = nil
        try? tokenStore.delete()
        do {
            let status = try await makeClient(token: nil, explicit: true).authStatus(retryPolicy: retryPolicy, sleep: sleep)
            if Task.isCancelled {
                state = .required
                return state
            }
            if !status.required || status.authenticated {
                state = .authenticated
            } else {
                state = .required
            }
        } catch {
            state = .required
        }
        return state
    }

    public func authorizedClient() throws -> CtrlAPIClient {
        guard let token = Self.normalized(token) else {
            throw CtrlAuthError.missingToken
        }
        var client = baseClient
        client.token = token
        return client
    }

    @discardableResult
    public func handleUnauthorized() -> CtrlAuthError {
        token = nil
        try? tokenStore.delete()
        state = .required
        return .unauthorized
    }

    public func classify(_ error: Error) -> CtrlAuthError {
        if let authError = error as? CtrlAuthError {
            if authError == .unauthorized || authError == .invalidToken {
                return handleUnauthorized()
            }
            return authError
        }
        if let apiError = error as? CtrlAPIError {
            switch apiError {
            case .status(let code, let body):
                if code == 401 || code == 403 {
                    return handleUnauthorized()
                }
                return .server(code, body)
            case .transport(let message):
                return .transport(message)
            case .decoding(let message):
                return .server(0, message)
            case .encoding(let message):
                return .server(0, message)
            case .invalidResponse:
                return .server(0, "invalid response")
            case .invalidURL(let value):
                return .server(0, "invalid URL: \(value)")
            }
        }
        if let urlError = error as? URLError {
            if urlError.code == .cancelled {
                return .transport("cancelled")
            }
            return .transport(urlError.localizedDescription)
        }
        return .transport(error.localizedDescription)
    }
}
