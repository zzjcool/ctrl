import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { formatForwardTargetHost } from "./port-forward-config.ts"

export interface PidRecord {
  pid: number
  machineId: string
  forwardId: string
  localPort: number
  targetHost: string
  targetPort: number
  startedAt: string
}


function isForwardOwnedPid(pid: number, entry: PidRecord): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform !== "linux") return false
  try {
    const environ = readFileSync(`/proc/${pid}/environ`, "utf8")
    if (environ.includes(`CTRL_PORT_FORWARD_ID=${entry.forwardId}`) && environ.includes(`CTRL_PORT_FORWARD_MACHINE=${entry.machineId}`)) {
      return true
    }
  } catch {}
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8")
    const argv = raw.split("\u0000").filter((part) => part !== "")
    const ssh = argv.length > 0 && path.basename(argv[0] as string).includes("ssh")
    const expected = `127.0.0.1:${entry.localPort}:${formatForwardTargetHost(entry.targetHost)}:${entry.targetPort}`
    return ssh && argv.includes("-N") && argv.includes(expected)
  } catch {
    return false
  }
}

async function waitPidGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

export function readPidRecords(file: string): PidRecord[] {
  let raw = ""
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    const list = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { entries?: unknown }).entries)
      ? (parsed as { entries: unknown[] }).entries
      : []
    const out: PidRecord[] = []
    for (const item of list) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue
      const record = item as Record<string, unknown>
      const pid = typeof record.pid === "number" ? record.pid : Number.NaN
      const machineId = typeof record.machineId === "string" ? record.machineId : ""
      const forwardId = typeof record.forwardId === "string" ? record.forwardId : ""
      const localPort = typeof record.localPort === "number" ? record.localPort : Number.NaN
      const targetHost = typeof record.targetHost === "string" ? record.targetHost : ""
      const targetPort = typeof record.targetPort === "number" ? record.targetPort : Number.NaN
      const startedAt = typeof record.startedAt === "string" ? record.startedAt : ""
      if (!Number.isInteger(pid) || pid <= 1 || machineId === "" || forwardId === "" || !Number.isInteger(localPort) || targetHost === "" || !Number.isInteger(targetPort)) continue
      out.push({ pid, machineId, forwardId, localPort, targetHost, targetPort, startedAt })
    }
    return out
  } catch {
    return []
  }
}

export function writePidRecords(file: string, records: PidRecord[]): void {
  try {
    if (records.length === 0) {
      rmSync(file, { force: true })
      return
    }
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    const payload = JSON.stringify({ version: 1, entries: records }, null, 2)
    writeFileSync(tmp, payload, { mode: 0o600 })
    try {
      chmodSync(tmp, 0o600)
    } catch {}
    renameSync(tmp, file)
  } catch {}
}

export async function cleanupOrphanProcesses(records: PidRecord[], ownedPids: Set<number>): Promise<void> {
  for (const entry of records) {
    if (ownedPids.has(entry.pid)) continue
    if (!isForwardOwnedPid(entry.pid, entry)) continue
    if (process.platform !== "win32") {
      try {
        process.kill(-entry.pid, "SIGTERM")
      } catch {}
    }
    try {
      process.kill(entry.pid, "SIGTERM")
    } catch {}
    const gone = await waitPidGone(entry.pid, 400)
    if (gone) continue
    if (process.platform !== "win32") {
      try {
        process.kill(-entry.pid, "SIGKILL")
      } catch {}
    }
    try {
      process.kill(entry.pid, "SIGKILL")
    } catch {}
    await waitPidGone(entry.pid, 300)
  }
}
