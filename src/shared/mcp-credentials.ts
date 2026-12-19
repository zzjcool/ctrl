import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

interface StoredState {
  [key: string]: unknown
}

function readStates(file: string): StoredState {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return {}
  }
  const trimmed = text.trim()
  if (trimmed === "") return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as StoredState) : {}
  } catch {
    return {}
  }
}

function writeStates(file: string, states: StoredState): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, `${JSON.stringify(states, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {}
}

function storeKey(name: string, serverUrl: string): string {
  let url: string
  try {
    url = String(new URL(serverUrl))
  } catch {
    url = serverUrl
  }
  return `${name}|${url}`
}

export interface McpCredentialStore {
  forServer(name: string, serverUrl: string): {
    load: () => Promise<Record<string, unknown> | undefined>
    save: (state: Record<string, unknown>) => Promise<void>
    withRefreshLock: <T>(fn: () => Promise<T>) => Promise<T>
  }
  tokens(name: string, serverUrl: string): { access_token?: string; token_type?: string } | undefined
  remove(name: string, serverUrl: string): boolean
}

export function createMcpCredentialStore(file: string): McpCredentialStore {
  return {
    forServer(name: string, serverUrl: string) {
      const key = storeKey(name, serverUrl)
      return {
        load: async (): Promise<Record<string, unknown> | undefined> => {
          const state = readStates(file)[key]
          return typeof state === "object" && state !== null ? { ...(state as Record<string, unknown>) } : undefined
        },
        save: async (state: Record<string, unknown>): Promise<void> => {
          const states = readStates(file)
          states[key] = state
          writeStates(file, states)
        },
        withRefreshLock: async <T>(fn: () => Promise<T>): Promise<T> => await fn(),
      }
    },
    tokens(name: string, serverUrl: string) {
      const state = readStates(file)[storeKey(name, serverUrl)]
      if (typeof state !== "object" || state === null) return undefined
      const tokens = (state as Record<string, unknown>).tokens
      return typeof tokens === "object" && tokens !== null ? (tokens as { access_token?: string; token_type?: string }) : undefined
    },
    remove(name: string, serverUrl: string) {
      const key = storeKey(name, serverUrl)
      const states = readStates(file)
      if (!(key in states)) return false
      delete states[key]
      writeStates(file, states)
      return true
    },
  }
}
