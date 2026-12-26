import type { Machine } from "../shared/machine-types.ts"
import { effectiveRoleMachinePolicy, machineAllowedByRolePolicy } from "../shared/machine-types.ts"
import type { Role } from "../shared/role-types.ts"
import type { RoleSnapshot } from "../shared/role-types.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { CheckOutcome, ChecksGateVerdict, FocusCheck } from "../kernel/focus/checks.ts"
import { dataRootOfAgentHome } from "../shared/data-dirs.ts"
import type { CtrlPiLocation } from "../shared/ctrl-pi.ts"
import { MachineService } from "../machines/service.ts"
import { readPinnedHostKey } from "../machines/ssh.ts"
import { isMachineFailure } from "../machines/ssh.ts"
import { remoteLocationBlock } from "../machines/remote-tools.ts"
import { validateRemoteDirectory } from "../machines/remote-env.ts"
import { verifyRemoteChecks } from "../machines/remote-verify.ts"

export interface FocusMachineOpenInput {
  machine?: string
  cwd?: string
  repo?: string
}

export interface FocusMachineLocation {
  machine: Machine
  cwd: string
  locationBlock: string
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text === "" ? undefined : text
}

export function focusCtrlRoot(deps: { agentHome: string; capabilityConfig?: CtrlPiLocation }): string {
  return deps.capabilityConfig?.ctrlRoot ?? dataRootOfAgentHome(deps.agentHome) ?? deps.agentHome
}

export async function resolveFocusMachine(
  input: FocusMachineOpenInput,
  role: Role | undefined,
  ctrlRoot: string,
  db: MemoryDb,
): Promise<FocusMachineLocation | undefined> {
  const requested = optionalText(input.machine)
  const policy = role === undefined ? undefined : effectiveRoleMachinePolicy(role)
  const roleDefault = policy !== undefined && policy.machines.mode !== "local-only" ? policy.machines.default : ""
  const reference = requested ?? (roleDefault !== "" && roleDefault !== "local" ? roleDefault : undefined)
  if (reference === undefined || reference === "" || reference === "local" || reference === "本机") return undefined
  if (role === undefined) throw new Error("PERMISSION_DENIED: remote focus requires a role with machinePolicy")
  const machineService = new MachineService({ db, ctrlRoot })
  const machine = machineService.get(reference)
  if (machine === undefined) throw new Error(`MACHINE_UNKNOWN: machine not found: ${reference}`)
  if (machine.kind === "local") return undefined
  const rolePolicy = effectiveRoleMachinePolicy(role)
  if (!machineAllowedByRolePolicy(rolePolicy, machine)) {
    throw new Error(`PERMISSION_DENIED: role ${role.name} is not allowed to use machine ${machine.name}`)
  }
  if (machine.policy.disabled) throw new Error(`MACHINE_DISABLED: machine ${machine.name} is disabled`)
  if (machine.policy.allowedRoleIds.length > 0 && !machine.policy.allowedRoleIds.includes(role.id)) {
    throw new Error(`PERMISSION_DENIED: machine ${machine.name} allowedRoleIds does not include role ${role.name}`)
  }
  if (readPinnedHostKey(ctrlRoot, machine) === undefined) {
    throw new Error(`HOST_KEY_UNKNOWN: machine ${machine.name} host key is not trusted; confirm it in the Machines page`)
  }
  const candidate = optionalText(input.cwd) ?? optionalText(role.workdir) ?? optionalText(input.repo) ?? machine.defaultRoot
  if (candidate === undefined || candidate === "") {
    throw new Error("ROOT_NOT_FOUND: remote cwd is required (pass cwd or set role workdir / machine defaultRoot)")
  }
  let resolvedCwd: string
  try {
    resolvedCwd = await validateRemoteDirectory(machine, ctrlRoot, candidate)
  } catch (error) {
    if (isMachineFailure(error)) throw new Error(error.message)
    throw error
  }
  return {
    machine,
    cwd: resolvedCwd,
    locationBlock: remoteLocationBlock({ machine, cwd: resolvedCwd, policy: rolePolicy }),
  }
}

export function remoteFocusWorkspace(
  input: { repo?: string },
  roleSnapshot: RoleSnapshot | undefined,
  remote: FocusMachineLocation,
): { repo?: string; requestedCwd: string; fromRoleWorkdir: true } {
  const repo = optionalText(input.repo) ?? optionalText(roleSnapshot?.workdir)
  return {
    ...(repo === undefined ? {} : { repo }),
    requestedCwd: remote.cwd,
    fromRoleWorkdir: true,
  }
}

export interface VerifyChecksContext {
  db: MemoryDb
  ctrlRoot: string
  memoryDbPath?: string
  verifyChecks: (checks: readonly FocusCheck[], opts: { cwd: string; deployRequired: boolean }) => Promise<ChecksGateVerdict>
}

export async function verifyRemoteFocusChecks(
  record: ActorFocusRecord,
  checks: readonly FocusCheck[],
  opts: { cwd: string; deployRequired: boolean },
  ctx: VerifyChecksContext,
): Promise<ChecksGateVerdict> {
  if (record.machineId === undefined || record.machineId === "") {
    return await ctx.verifyChecks(checks, opts)
  }
  const roleId = record.roleId ?? record.roleSnapshot?.id
  return await verifyRemoteChecks(checks, {
    cwd: opts.cwd,
    deployRequired: opts.deployRequired,
    runtime: {
      machineId: record.machineId,
      cwd: record.cwd,
      ctrlRoot: ctx.ctrlRoot,
      db: ctx.db,
      focusId: record.id,
      ...(roleId === undefined ? {} : { roleId }),
      ...(ctx.memoryDbPath === undefined ? {} : { dbPath: ctx.memoryDbPath }),
    },
    localVerify: async (subset, localOpts) => await ctx.verifyChecks(subset, localOpts),
  })
}

export function dispatchWorkerLocation(record: ActorFocusRecord): { machineId?: string; machineName?: string; roleId?: string } {
  return {
    ...(record.machineId === undefined ? {} : { machineId: record.machineId }),
    ...(record.machineName === undefined ? {} : { machineName: record.machineName }),
    ...(record.roleId === undefined ? {} : { roleId: record.roleId }),
  }
}

export type { CheckOutcome }
