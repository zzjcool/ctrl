import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { settingSpec } from "../../settings/registry.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const SETTINGS_PATH = `${API_ROOT}/settings`

export interface CliSetting {
  key?: string
  kind?: string
  value?: unknown
  fallback?: unknown
  min?: number
  max?: number
  options?: readonly string[]
  overridden?: boolean
}

export interface CliSettingClamp {
  key?: string
  requested?: number
  applied?: number
}

export interface CliSettingsPayload {
  settings?: CliSetting[]
  clamped?: CliSettingClamp[]
}

export interface SettingsGetOptions extends ClientOptions {
  key: string
}

export interface SettingsSetOptions extends ClientOptions {
  key: string
  value: string
}

export function settingPatch(key: string, raw: string): Record<string, number | string> {
  const spec = settingSpec(key)
  if (spec?.kind === "int" && /^-?\d+$/.test(raw.trim())) {
    return { [key]: Number.parseInt(raw.trim(), 10) }
  }
  return { [key]: raw }
}

export async function runSettingsListCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const payload = await apiRequest<CliSettingsPayload>(SETTINGS_PATH, requestOf(options))
    out(options.json ? JSON.stringify(payload, null, 2) : formatSettings(payload))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runSettingsGetCommand(options: SettingsGetOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const payload = await apiRequest<CliSettingsPayload>(SETTINGS_PATH, requestOf(options))
    const setting = (payload.settings ?? []).find((entry) => entry.key === options.key)
    if (setting === undefined) {
      err(`ctrl: no setting ${options.key}`)
      return 1
    }
    out(options.json ? JSON.stringify(setting, null, 2) : formatSetting(setting))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runSettingsSetCommand(options: SettingsSetOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const payload = await apiRequest<CliSettingsPayload>(SETTINGS_PATH, {
      ...requestOf(options),
      method: "POST",
      body: { values: settingPatch(options.key, options.value) },
    })
    out(options.json ? JSON.stringify(payload, null, 2) : formatSettingWrite(payload, options.key))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatSettings(payload: CliSettingsPayload): string {
  const settings = payload.settings ?? []
  if (settings.length === 0) return "no settings"
  const width = Math.max(...settings.map((setting) => (setting.key ?? "").length))
  return settings
    .map((setting) => `${(setting.key ?? "?").padEnd(width)}  ${show(setting.value)}${setting.overridden === true ? "  (set)" : ""}`)
    .join("\n")
}

export function formatSetting(setting: CliSetting): string {
  const key = setting.key ?? "?"
  const bounds = settingBounds(setting)
  return `${key} = ${show(setting.value)}  (${setting.overridden === true ? "set" : "default"}; fallback ${show(setting.fallback)}${bounds})`
}

export function formatSettingWrite(payload: CliSettingsPayload, key: string): string {
  const setting = (payload.settings ?? []).find((entry) => entry.key === key)
  const clamped = (payload.clamped ?? []).find((entry) => entry.key === key)
  const head = `${key} = ${show(setting?.value)}`
  if (clamped === undefined) return head
  return `${head} (clamped from ${clamped.requested} to ${clamped.applied})`
}

function settingBounds(setting: CliSetting): string {
  if (setting.min !== undefined && setting.max !== undefined) return `; range ${setting.min}..${setting.max}`
  if (setting.options !== undefined && setting.options.length > 0) return `; one of ${setting.options.join(", ")}`
  return ""
}

function show(value: unknown): string {
  if (value === undefined || value === null) return "-"
  if (typeof value === "string") return value === "" ? '""' : value
  return String(value)
}
