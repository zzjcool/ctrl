import { AsyncLocalStorage } from "node:async_hooks"
import type { ToolDefinition } from "@earendil-works/pi-coding-agent"
import type { Machine, RoleMachinePolicy } from "../shared/machine-types.ts"
import {
  MACHINE_ROLE_TOOL_KEYS,
  cleanRemotePath,
  effectiveRoleMachinePolicy,
  machineAllowedByRolePolicy,
  remoteRoleApprovalAllows,
  remoteRoleToolAllowed,
  validateRemoteAbsolutePath,
} from "../shared/machine-types.ts"
import {
  authorizeRemote,
  checkPathWithinRoots,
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

export const REMOTE_CODING_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"] as const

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
  policy?: RoleMachinePolicy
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

function readPolicy(runtime: RemoteToolRuntime): { roleFound: boolean; policy?: RoleMachinePolicy; machine?: Machine; machineAllowed: boolean } {
  const result = withRuntimeDb(runtime, (db) => {
    const role = resolveRemoteRole(db, {
      ...(runtime.roleId === undefined ? {} : { roleId: runtime.roleId }),
      ...(runtime.roleSnapshot === undefined ? {} : { roleSnapshot: runtime.roleSnapshot }),
      ...(runtime.focusId === undefined ? {} : { focusId: runtime.focusId }),
      machineId: runtime.machineId,
    })
    const machine = getRemoteMachineFromDb(db, runtime.machineId)
    const policy = role.policy
    const machineAllowedByBinding = role.machines === undefined || role.machines.includes(runtime.machineId)
    const allowed =
      machine !== undefined &&
      role.id !== undefined &&
      role.machineMismatch !== true &&
      policy !== undefined &&
      machineAllowedByBinding &&
      machineAllowedByRolePolicy(policy, machine) &&
      !machine.policy.disabled &&
      (machine.policy.allowedRoleIds.length === 0 || machine.policy.allowedRoleIds.includes(role.id))
    const roleFound = role.id !== undefined && policy !== undefined
    return { roleFound, ...(policy === undefined ? {} : { policy }), ...(machine === undefined ? {} : { machine }), machineAllowed: allowed }
  })
  return result ?? { roleFound: false, machineAllowed: false }
}

function codingToolsAllowedByPolicy(policy: RoleMachinePolicy): RemoteCodingTool[] {
  const allowed: RemoteCodingTool[] = []
  for (const tool of REMOTE_CODING_TOOLS) {
    if (tool === "write" || tool === "edit" || tool === "bash") {
      if (remoteRoleToolAllowed(policy, tool) && remoteRoleApprovalAllows(policy, tool).ok) allowed.push(tool)
    } else if (remoteRoleToolAllowed(policy, tool)) {
      allowed.push(tool)
    }
  }
  return allowed
}

export function remoteToolProfile(runtime: RemoteToolRuntime): RemoteToolProfile {
  const loaded = readPolicy(runtime)
  if (!loaded.machineAllowed || loaded.policy === undefined) {
    return { roleFound: loaded.roleFound, machineAllowed: loaded.machineAllowed, allowedCoding: [], codemode: false }
  }
  return {
    roleFound: true,
    machineAllowed: true,
    policy: loaded.policy,
    allowedCoding: codingToolsAllowedByPolicy(loaded.policy),
    codemode: loaded.policy.tools.codemode === true,
  }
}

export interface CallState {
  tool: RemoteCodingTool
  signal?: AbortSignal
  auth?: AuthorizedRemote
  paths: Map<string, Promise<{ resolution: RemotePathResolution; root: { input: string; resolved?: string; access: "ro" | "rw" } }>>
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
  if (opened === undefined) throw machineFailure("PERMISSION_DENIED", "machine policy database is unavailable")
  let auth: AuthorizedRemote
  try {
    auth = authorizeRemote({
      db: opened.db,
      ctrlRoot: runtime.ctrlRoot,
      machineId: runtime.machineId,
      roleId: runtime.roleId,
      ...(runtime.roleSnapshot === undefined ? {} : { roleSnapshot: runtime.roleSnapshot }),
      cwd: runtime.cwd,
      tool,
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
): Promise<{ resolution: RemotePathResolution; root: { input: string; resolved?: string; access: "ro" | "rw" }; auth: AuthorizedRemote }> {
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
    const resolution = await resolveRemotePath(auth.machine, runtime.ctrlRoot, normalized, auth.machine.roots, {
      ...(currentSignal() === undefined ? {} : { signal: currentSignal() }),
    })
    const { root } = checkPathWithinRoots(resolution, mode)
    return { resolution, root }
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
          const auth = authorizeState(runtime, tool)
          const key = `${runtime.machineId}:${runtime.focusId ?? runtime.roleId ?? "anon"}`
          release = await acquireSemaphore(key, auth.policy.limits.maxConcurrent, signal)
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

export { MACHINE_ROLE_TOOL_KEYS, effectiveRoleMachinePolicy }
