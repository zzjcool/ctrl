import { readFileSync } from "node:fs"
import path from "node:path"

export const CONFIG_FILENAME = "config.json"

export const AUTO_APPLY_ENV = "CTRL_AUTO_APPLY"

export const AGENTS_DIRNAME = "agents"

export interface AutoApplyConfig {
  enabled: boolean
  source: "config" | "env" | "default"
}

export function autoApplyConfigPath(agentHome: string): string {
  const home = path.resolve(agentHome)
  const parent = path.dirname(home)
  const root = path.basename(parent) === AGENTS_DIRNAME ? path.dirname(parent) : parent
  return path.join(root, CONFIG_FILENAME)
}

export function readAutoApplyConfig(agentHome: string, env: NodeJS.ProcessEnv = process.env): AutoApplyConfig {
  const fromEnv = (env[AUTO_APPLY_ENV] ?? "").trim().toLowerCase()
  if (fromEnv === "0" || fromEnv === "false") return { enabled: false, source: "env" }
  if (fromEnv === "1" || fromEnv === "true") return { enabled: true, source: "env" }
  return readConfigFile(agentHome)
}

function readConfigFile(agentHome: string): AutoApplyConfig {
  const fallback: AutoApplyConfig = { enabled: false, source: "default" }
  let raw: string
  try {
    raw = readFileSync(autoApplyConfigPath(agentHome), "utf8")
  } catch {
    return fallback
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return fallback
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fallback
  const value = (parsed as Record<string, unknown>).autoApply
  if (value === true) return { enabled: true, source: "config" }
  if (value === false) return { enabled: false, source: "config" }
  return fallback
}
