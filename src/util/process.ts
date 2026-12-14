import { readdirSync, readlinkSync } from "node:fs"
import { containedStrict } from "./path.ts"

export function cwdHeldByProcess(real: string): boolean {
  if (process.platform !== "linux") return false
  let pids: string[]
  try {
    pids = readdirSync("/proc")
  } catch {
    return false
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue
    let cwd: string
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`)
    } catch {
      continue
    }
    if (cwd === real || containedStrict(real, cwd)) return true
  }
  return false
}
