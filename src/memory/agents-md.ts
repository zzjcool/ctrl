import { readFileSync } from "node:fs"
import path from "node:path"

export const AGENTS_MD_FILE = "AGENTS.md"

export function agentsMdPath(agentHome: string): string {
  return path.join(agentHome, AGENTS_MD_FILE)
}

export function readAgentsMd(agentHome: string): string | undefined {
  try {
    const text = readFileSync(agentsMdPath(agentHome), "utf8").trim()
    return text === "" ? undefined : text
  } catch {
    return undefined
  }
}
