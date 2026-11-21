import { readFileSync } from "node:fs"
import path from "node:path"
import { EXPERIENCE_URL_ENV } from "../selfedit/gate.ts"

export const CONFIG_FILENAME = "config.json"

export const AUTO_APPLY_ENV = "CTRL_AUTO_APPLY"

export const EXPERIENCE_URL_KEY = "experienceUrl"

export const AGENTS_DIRNAME = "agents"

export interface AutoApplyConfig {
  enabled: boolean
  source: "config" | "env" | "default"
}

export interface ExperienceTarget {
  url: string
  source: "env" | "config"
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
  const config = readConfigObject(agentHome)
  const fallback: AutoApplyConfig = { enabled: false, source: "default" }
  if (config === undefined) return fallback
  const value = config.autoApply
  if (value === true) return { enabled: true, source: "config" }
  if (value === false) return { enabled: false, source: "config" }
  return fallback
}

export function readExperienceUrl(
  agentHome: string,
  env: NodeJS.ProcessEnv = process.env,
): ExperienceTarget | undefined {
  const fromEnv = (env[EXPERIENCE_URL_ENV] ?? "").trim()
  if (fromEnv !== "") return { url: fromEnv, source: "env" }
  const config = readConfigObject(agentHome)
  if (config === undefined) return undefined
  const value = config[EXPERIENCE_URL_KEY]
  if (typeof value !== "string") return undefined
  const url = value.trim()
  if (url === "") return undefined
  return { url, source: "config" }
}

function readConfigObject(agentHome: string): Record<string, unknown> | undefined {
  let raw: string
  try {
    raw = readFileSync(autoApplyConfigPath(agentHome), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}
