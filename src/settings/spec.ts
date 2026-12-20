export type SettingKind = "int" | "enum" | "string"

export type SettingGroup = "core" | "tuning" | "advanced"

export type SettingBlock = "model" | "memory" | "jobs" | "automation" | "observe" | "appearance"

export type SettingTier = "basic" | "advanced"

export type SettingValue = number | string

export interface SettingSpec {
  key: string
  group: SettingGroup
  block: SettingBlock
  tier: SettingTier
  kind: SettingKind
  min?: number
  max?: number
  options?: readonly string[]
  optionsOf?: () => readonly string[]
  allowUnknownValue?: boolean
  fallback: () => SettingValue
  label: string
  unit?: string
  notes: string
  restartRequired?: boolean
}
