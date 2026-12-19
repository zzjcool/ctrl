import type { DatabaseSync } from "node:sqlite"
import { settingSpec } from "../settings/registry.ts"
import { SettingsError, isOverridden, setSettings } from "../settings/settings.ts"
import { readWorkQueueLimitConfig } from "../settings/config-file.ts"

type Seed = readonly [string, number]

interface CliSeedConfig {
  jobTimeoutMinutes?: number
  stallMinutes?: number
  heartbeatIdleMinutes?: number
  heartbeatBudget?: number
  heartbeatMaxPerDay?: number
}

export function cliSeeds(config: CliSeedConfig): Seed[] {
  const candidates: Array<[string, number | undefined]> = [
    ["jobTimeoutMinutes", config.jobTimeoutMinutes],
    ["stallMinutes", config.stallMinutes],
    ["heartbeatIdleMinutes", config.heartbeatIdleMinutes],
    ["heartbeatTokenBudget", config.heartbeatBudget],
    ["heartbeatMaxPerDay", config.heartbeatMaxPerDay],
  ]
  const seeds: Seed[] = []
  for (const [key, value] of candidates) {
    if (value === undefined || !Number.isInteger(value)) continue
    seeds.push([key, value])
  }
  return seeds
}

function seedRange(key: string): readonly [number, number] {
  const spec = settingSpec(key)
  const min = spec?.min ?? Number.NEGATIVE_INFINITY
  const max = spec?.max ?? Number.POSITIVE_INFINITY
  return [min, max]
}

export function refuseOutOfRangeSeeds(seeds: readonly Seed[]): void {
  const refused: string[] = []
  for (const [key, value] of seeds) {
    const [min, max] = seedRange(key)
    if (value < min || value > max) refused.push(`${key}=${value} (allowed ${min}..${max})`)
  }
  if (refused.length === 0) return
  throw new SettingsError(
    400,
    `refusing the command line: ${refused.join(", ")}. ctrl does not clamp a flag into range — pass a value inside the range, or drop the flag and set it on the settings page.`,
  )
}

export function seedCliSettings(db: DatabaseSync | undefined, config: CliSeedConfig): void {
  if (db === undefined) return
  const seeds = cliSeeds(config)
  refuseOutOfRangeSeeds(seeds)
  const patch: Record<string, number> = {}
  for (const [key, value] of seeds) {
    if (isOverridden(key)) continue
    patch[key] = value
  }
  if (Object.keys(patch).length === 0) return
  setSettings(db, patch)
}

export function seedConfigFileSettings(db: DatabaseSync | undefined, root: string): void {
  if (db === undefined) return
  if (isOverridden("workQueueLimit")) return
  const value = readWorkQueueLimitConfig(root)
  if (value === undefined) return
  setSettings(db, { workQueueLimit: value })
}
