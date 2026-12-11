import { existsSync } from "node:fs"
import { closeStore, openSession, resolvePaths, storeIdentity } from "../engine/durable.ts"
import type { Session } from "../engine/durable.ts"

export const CACHED_SESSIONS_MAX = 8

export const SESSION_CACHE_ENV = "CTRL_AGENT_SESSION_CACHE"

let sessionCacheEnabled = process.env[SESSION_CACHE_ENV] !== "0"

export function agentSessionCacheEnabled(): boolean {
  return sessionCacheEnabled
}

export function __setAgentSessionCacheForTests(value: boolean): void {
  sessionCacheEnabled = value
}

interface CachedSession {
  home: string
  session: Session
  stamp: string
}

const sessionCache = new Map<string, CachedSession>()

const liveSessions = new Map<Session, string>()

function sessionKey(home: string, sessionId: string): string {
  return `${home}\u0000${sessionId}`
}

export function openSessionCached(home: string, sessionId: string): Session {
  if (!sessionCacheEnabled) return openSession(sessionId, { home })
  const paths = resolvePaths(home)
  if (!existsSync(paths.eventsFile(sessionId))) throw new Error(`Session not found: ${sessionId}`)
  const key = sessionKey(home, sessionId)
  const identity = storeIdentity(paths)
  const cached = sessionCache.get(key)
  if (cached !== undefined && cached.stamp === identity) return cached.session
  sessionCache.delete(key)
  if (cached !== undefined) closeStore(paths)
  const session = openSession(sessionId, { home })
  liveSessions.set(session, home)
  while (sessionCache.size >= CACHED_SESSIONS_MAX) {
    const oldest = sessionCache.keys().next()
    if (oldest.done === true) break
    const evicted = sessionCache.get(oldest.value)
    sessionCache.delete(oldest.value)
    if (evicted !== undefined) closeStore(resolvePaths(evicted.home))
  }
  sessionCache.set(key, { home, session, stamp: storeIdentity(paths) })
  return session
}

export function resetAgentSessionCache(home?: string): void {
  const closedHomes = new Set<string>()
  for (const [key, entry] of [...sessionCache.entries()]) {
    if (home !== undefined && entry.home !== home) continue
    sessionCache.delete(key)
    if (!closedHomes.has(entry.home)) {
      closedHomes.add(entry.home)
      try {
        closeStore(resolvePaths(entry.home))
      } catch {
        continue
      }
    }
  }
}

export function closeAgentSessions(home?: string): number {
  resetAgentSessionCache(home)
  let closed = 0
  for (const [session, sessionHome] of liveSessions) {
    if (home !== undefined && sessionHome !== home) continue
    liveSessions.delete(session)
    try {
      session.close()
      closed += 1
    } catch {
      continue
    }
  }
  return closed
}

export function __resetAgentSessionCacheForTests(): void {
  resetAgentSessionCache()
}

export function __liveSessionCountForTests(home?: string): number {
  if (home === undefined) return liveSessions.size
  let count = 0
  for (const sessionHome of liveSessions.values()) if (sessionHome === home) count += 1
  return count
}

export function __cachedAgentSessionCountForTests(): number {
  return sessionCache.size
}
