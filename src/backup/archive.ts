import { spawn } from "node:child_process"
import { statSync } from "node:fs"

export const ARCHIVE_TIMEOUT_MS = 10 * 60 * 1000

export interface ArchiveGroup {
  dir: string
  names: readonly string[]
}

export function runTar(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", [...args], { stdio: ["ignore", "pipe", "pipe"] })
    const timer = setTimeout(() => child.kill("SIGKILL"), ARCHIVE_TIMEOUT_MS)
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve(stdout)
        return
      }
      reject(new Error(`tar ${args[0] ?? ""} failed (${code ?? "signal"}): ${stderr.trim().slice(0, 300)}`))
    })
  })
}

export async function writeArchive(file: string, groups: readonly ArchiveGroup[]): Promise<void> {
  const args = ["-czf", file]
  for (const group of groups) {
    if (group.names.length === 0) continue
    args.push("-C", group.dir, ...group.names)
  }
  await runTar(args)
}

export async function archiveMembers(file: string): Promise<string[]> {
  const listing = await runTar(["-tzf", file])
  return listing
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

export async function extractArchive(file: string, dir: string): Promise<void> {
  await runTar(["-xzf", file, "-C", dir])
}

export function archiveBytes(file: string): number {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

export function fileMembers(members: readonly string[]): string[] {
  return members.filter((name) => !name.endsWith("/"))
}
