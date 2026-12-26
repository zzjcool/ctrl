import { cleanRemotePath, validateRemoteAbsolutePath } from "../shared/machine-types.ts"
import { nonEmpty, resolveCwd } from "./runner-support.ts"

export interface WorkerMachineFields {
  machineId?: string
  machineName?: string
  roleId?: string
}

export function workerMachineFields(input: WorkerMachineFields): WorkerMachineFields {
  const machineId = nonEmpty(input.machineId)
  const machineName = nonEmpty(input.machineName)
  const roleId = nonEmpty(input.roleId)
  return {
    ...(machineId === undefined ? {} : { machineId }),
    ...(machineName === undefined ? {} : { machineName }),
    ...(roleId === undefined ? {} : { roleId }),
  }
}

export function resolveDispatchCwd(
  cwdInput: string,
  machineId: string | undefined,
): { ok: true; cwd: string } | { ok: false; output: string } {
  const remoteMachine = nonEmpty(machineId)
  if (remoteMachine !== undefined) {
    const problem = validateRemoteAbsolutePath(cwdInput)
    if (problem !== undefined) return { ok: false, output: `worker remote cwd is invalid: ${problem}` }
    return { ok: true, cwd: cleanRemotePath("/", cwdInput) }
  }
  const resolved = resolveCwd(cwdInput, cwdInput)
  if (resolved === undefined) return { ok: false, output: `worker cwd does not exist: ${cwdInput}` }
  return { ok: true, cwd: resolved }
}
