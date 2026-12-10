import { DEFAULT_ENGINE, isEngine } from "../settings/defaults.ts"
import type { EngineKind } from "../settings/defaults.ts"
import { getSetting } from "../settings/settings.ts"

export const ENGINE_SETTING = "engine"

export function resolveEngine(): EngineKind {
  const stored = getSetting(ENGINE_SETTING)
  return isEngine(stored) ? stored : DEFAULT_ENGINE
}
