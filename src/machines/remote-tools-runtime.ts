import { AsyncLocalStorage } from "node:async_hooks"
import type { ToolDefinition } from "@earendil-works/pi-coding-agent"
import { cleanRemotePath, validateRemoteAbsolutePath } from "../shared/machine-types.ts"
import { FOCUS_AGENT_CODING_TOOLS } from "../shared/focus-agent-tools.ts"
import {
  authorizeRemote,
  resolveRemotePath,
  resolveRemoteRole,
  type AuthorizedRemote,
  type RemotePathResolution,
} from "./remote-env.ts"
import type { RoleSnapshot } from "../shared/role-types.ts"
import { getRemoteMachineFromDb, recordMachineAudit } from "./service.ts"
import { isMachineFailure, machineFailure } from "./ssh.ts"
import { openDatabaseSync, type MemoryDb } from "../memory/store-sqlite.ts"
import { acquireSemaphore } from "./remote-tools-semaphore.ts"

export const REMOTE_CODING_TOOLS = FOCUS_AGENT_CODING_TOOLS

export const REMOTE_AGENT_BASH_TIMEOUT_SEC = 600

export const REMOTE_AGENT_MAX_CONCURRENT = 4

export type RemoteCodingTool = (typeof REMOTE_CODING_TOOLS)[number]

export interface RemoteToolRuntime {
  machineId: string
  roleId?: string
  roleSnapshot?: RoleSnapshot
  focusId?: string
  cwd: string
  ctrlRoot: string
  dbPath?: string
  db?: MemoryDb
}

export interface RemoteToolProfile {
  roleFound: boolean
  machineAllowed: boolean
  allowedCoding: RemoteCodingTool[]
  codemode: boolean
}

interface OpenedDb {
  db: MemoryDb
  close: () => void
}

export function openRuntimeDb(runtime: RemoteToolRuntime): OpenedDb | undefined {
  if (runtime.db !== undefined) return { db: runtime.db, close: () => {} }
  if (runtime.dbPath === undefined || runtime.dbPath === "") return undefined
  try {
    const db = openDatabaseSync(runtime.dbPath)
    try { db.exec("PRAGMA busy_timeout = 4000") } catch {}
    return { db, close: () => { try { db.close() } catch {} } }
  } catch {
    return undefined
  }
}

export function withRuntimeDb<T>(runtime: RemoteToolRuntime, fn: (db: MemoryDb) => T): T | undefined {
  const opened = openRuntimeDb(runtime)
  if (opened === undefined) return undefined
  try {
    return fn(opened.db)
  } finally {
    opened.close()
  }
}

function readAccess(runtime: RemoteToolRuntime): { roleFound: boolean; machineAllowed: boolean } {
  const result = withRuntimeDb(runtime, (db) => {
    const role = resolveRemoteRole(db, {
      ...(runtime.roleId === undefined ? {} : { roleId: runtime.roleId }),
      ...(runtime.roleSnapshot === undefined ? {} : { roleSnapshot: runtime.roleSnapshot }),
      ...(runtime.focusId === undefined ? {} : { focusId: runtime.focusId }),
      machineId: runtime.machineId,
    })
    const machine = getRemoteMachineFromDb(db, runtime.machineId)
    const machineAllowedByBinding = role.machines !== undefined && role.machines.includes(runtime.machineId)
    const allowed =
      machine !== undefined &&
      role.id !== undefined &&
      role.machineMismatch !== true &&
      machineAllowedByBinding &&
      !machine.policy.disabled &&
      (machine.policy.allowedRoleIds.length === 0 || machine.policy.allowedRoleIds.includes(role.id))
    const roleFound = role.id !== undefined
    return { roleFound, machineAllowed: allowed }
  })
  return result ?? { roleFound: false, machineAllowed: false }
}

export function remoteToolProfile(runtime: RemoteToolRuntime): RemoteToolProfile {
  const loaded = readAccess(runtime)
  if (!loaded.machineAllowed) {
    return { roleFound: loaded.roleFound, machineAllowed: false, allowedCoding: [], codemode: false }
  }
  return {
    roleFound: true,
    machineAllowed: true,
    allowedCoding: [...REMOTE_CODING_TOOLS],
    codemode: true,
  }
}

export interface CallState {
  tool: RemoteCodingTool
  signal?: AbortSignal
  auth?: AuthorizedRemote
  paths: Map<string, Promise<{ resolution: RemotePathResolution }>>
}

const callContext = new AsyncLocalStorage<CallState>()

export function currentState(): CallState | undefined {
  return callContext.getStore()
}

export function currentSignal(): AbortSignal | undefined {
  return currentState()?.signal
}

function audit(runtime: RemoteToolRuntime, tool: string, ok: boolean, code?: string): void {
  withRuntimeDb(runtime, (db) => {
    recordMachineAudit(db, {
      machineId: runtime.machineId,
      actor: runtime.focusId === undefined ? `role:${runtime.roleId ?? "-"}` : `focus:${runtime.focusId}`,
      action: `tool:${tool}`,
      ok,
      detail: {
        ...(runtime.roleId === undefined ? {} : { roleId: runtime.roleId }),
        ...(code === undefined ? {} : { code }),
      },
    })
  })
}

function errorCodeOf(error: unknown): string | undefined {
  if (isMachineFailure(error)) return error.code
  if (error instanceof Error) {
    const match = /^([A-Z_]+):/u.exec(error.message)
    return match?.[1]
  }
  return undefined
}

export function authorizeState(runtime: RemoteToolRuntime, tool: RemoteCodingTool): AuthorizedRemote {
  const state = currentState()
  if (state !== undefined && state.tool === tool && state.auth !== undefined) return state.auth
  const opened = openRuntimeDb(runtime)
  if (opened === undefined) throw machineFailure("PERMISSION_DENIED", "machine database is unavailable")
  let auth: AuthorizedRemote
  try {
    auth = authorizeRemote({
      db: opened.db,
      ctrlRoot: runtime.ctrlRoot,
      machineId: runtime.machineId,
      roleId: runtime.roleId,
      ...(runtime.roleSnapshot === undefined ? {} : { roleSnapshot: runtime.roleSnapshot }),
      cwd: runtime.cwd,
      ...(runtime.focusId === undefined ? {} : { focusId: runtime.focusId }),
    })
  } catch (error) {
    opened.close()
    throw error
  }
  opened.close()
  if (state !== undefined && state.tool === tool) state.auth = auth
  return auth
}

export async function pathInfo(
  runtime: RemoteToolRuntime,
  tool: RemoteCodingTool,
  absolutePath: string,
  mode: "read" | "write",
): Promise<{ resolution: RemotePathResolution; auth: AuthorizedRemote }> {
  const auth = authorizeState(runtime, tool)
  const state = currentState()
  const key = `${mode}:${absolutePath}`
  const cached = state?.paths.get(key)
  if (cached !== undefined) {
    const value = await cached
    return { ...value, auth }
  }
  const pending = (async () => {
    const target = absolutePath.startsWith("/") ? absolutePath : cleanRemotePath(runtime.cwd, absolutePath)
    const problem = validateRemoteAbsolutePath(target)
    if (problem !== undefined) throw machineFailure("PATH_DENIED", problem)
    const normalized = cleanRemotePath("/", target)
    const resolution = await resolveRemotePath(auth.machine, runtime.ctrlRoot, normalized, {
      ...(currentSignal() === undefined ? {} : { signal: currentSignal() }),
    })
    return { resolution }
  })()
  if (state !== undefined) state.paths.set(key, pending)
  const value = await pending
  return { ...value, auth }
}

function normalizeThrown(error: unknown): Error {
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.message === "Operation aborted") return machineFailure("CANCELLED", "operation aborted")
    return error
  }
  return new Error(String(error))
}

export function wrapDefinition(def: ToolDefinition, runtime: RemoteToolRuntime, tool: RemoteCodingTool): ToolDefinition {
  const original = def.execute
  return {
    ...def,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) {
      const state: CallState = { tool, ...(signal === undefined ? {} : { signal }), paths: new Map() }
      return await callContext.run(state, async () => {
        let release: (() => void) | undefined
        try {
          authorizeState(runtime, tool)
          const key = `${runtime.machineId}:${runtime.focusId ?? runtime.roleId ?? "anon"}`
          release = await acquireSemaphore(key, REMOTE_AGENT_MAX_CONCURRENT, signal)
          const result = await original.call(def, toolCallId, params, signal, onUpdate as never, ctx as never)
          audit(runtime, tool, true)
          return result
        } catch (error) {
          const normalized = normalizeThrown(error)
          audit(runtime, tool, false, errorCodeOf(normalized))
          throw normalized
        } finally {
          release?.()
        }
      })
    },
  } as ToolDefinition
}
