import { existsSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isJobId, jobPaths } from "./store.ts"

export const NO_RESUME_FILENAME = "no-resume"

export function markJobNoResume(agentHome: string, id: string): void {
  if (!isJobId(id)) return
  try {
    writeFileSync(path.join(jobPaths(agentHome, id).dir, NO_RESUME_FILENAME), "1\n", "utf8")
  } catch {}
}

export function jobAllowsResume(agentHome: string, id: string): boolean {
  if (!isJobId(id)) return false
  try {
    return !existsSync(path.join(jobPaths(agentHome, id).dir, NO_RESUME_FILENAME))
  } catch {
    return false
  }
}
