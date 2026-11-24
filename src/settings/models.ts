import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { MODEL_CHOICES, MODEL_INHERIT } from "../engine/llm.ts"

export const MODELS_ENV = "CTRL_MODELS"

export const PI_MODEL_ENV = "PI_DURABLE_MODEL"

export const CONFIG_MODELS_KEY = "models"

export const CONFIG_FILENAME = "config.json"

export const BUILTIN_MODELS: readonly string[] = MODEL_CHOICES.filter((name) => name !== MODEL_INHERIT)

export function knownModels(env: NodeJS.ProcessEnv = process.env, root?: string): readonly string[] {
  const fromConfig = configModels(root ?? ctrlRoot(env))
  const fromEnv = envModels(env)
  const models = fromConfig.length > 0 ? fromConfig : fromEnv.length > 0 ? fromEnv : BUILTIN_MODELS
  return [MODEL_INHERIT, ...sortNames(models)]
}

function ctrlRoot(env: NodeJS.ProcessEnv): string {
  const explicit = (env.CTRL_ROOT ?? "").trim()
  return explicit === "" ? join(homedir(), ".ctrl") : explicit
}

function configModels(root: string): readonly string[] {
  const config = readConfig(root)
  if (config === undefined) return []
  const listed = config[CONFIG_MODELS_KEY]
  if (!Array.isArray(listed)) return []
  return sortNames(listed.filter((entry): entry is string => typeof entry === "string"))
}

function readConfig(root: string): Record<string, unknown> | undefined {
  let text: string
  try {
    text = readFileSync(join(root, CONFIG_FILENAME), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}

function envModels(env: NodeJS.ProcessEnv): readonly string[] {
  const listed = (env[MODELS_ENV] ?? "").split(",")
  const single = (env[PI_MODEL_ENV] ?? "").trim()
  return sortNames(single === "" ? listed : [...listed, single])
}

function sortNames(names: readonly string[]): string[] {
  const cleaned = names.map((name) => name.trim()).filter((name) => name !== "")
  return [...new Set(cleaned)].sort()
}
