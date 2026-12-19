import { readFileSync } from "node:fs"
import { join } from "node:path"

const CONFIG_FILENAME = "config.json"

function readConfigFile(root: string): Record<string, unknown> | undefined {
  try {
    const text = readFileSync(join(root, CONFIG_FILENAME), "utf8")
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function integerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined
}

export function readWorkQueueLimitConfig(root: string): number | undefined {
  const config = readConfigFile(root)
  if (config === undefined) return undefined
  const direct = integerValue(config.workQueueLimit)
  if (direct !== undefined) return direct
  const nested = config.workQueue
  if (typeof nested !== "object" || nested === null || Array.isArray(nested)) return undefined
  const record = nested as Record<string, unknown>
  const max = integerValue(record.max)
  if (max !== undefined) return max
  return integerValue(record.limit)
}

export function readConfigFileSetting(root: string): number | undefined {
  return readWorkQueueLimitConfig(root)
}
