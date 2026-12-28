import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"

export function machinePromptBlock(record: ActorFocusRecord | undefined): string {
  if (record === undefined || record.machineId === undefined || record.machineId === "") return ""
  return [
    "[执行位置]",
    `machine: ${record.machineName ?? record.machineId} (${record.machineId}, ssh)`,
    `workdir: ${record.cwd}`,
    "access: rw",
    "所有 read/write/edit/bash/grep/find/ls 都在该机器执行；远端失败不会回落本机。切机器请新开 Focus。",
  ].join("\n")
}

export function machineMessageLines(record: ActorFocusRecord, locationBlock: string | undefined): string[] {
  const lines: string[] = []
  if (record.machineId !== undefined && record.machineId !== "") {
    lines.push(`执行位置：${record.machineName ?? record.machineId}（${record.machineId}, ssh）· cwd ${record.cwd}`)
  }
  if (locationBlock !== undefined && locationBlock !== "") lines.push(locationBlock)
  return lines
}

export function machineSpecFields(record: ActorFocusRecord): { machineId?: string; machineName?: string } {
  return {
    ...(record.machineId === undefined ? {} : { machineId: record.machineId }),
    ...(record.machineName === undefined ? {} : { machineName: record.machineName }),
  }
}
