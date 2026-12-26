import type { DatabaseSync } from "node:sqlite"
import { deleteMeta, deleteMetaPrefix, readMeta, readMetaPrefix, writeMetaMany } from "../memory/db.ts"
import { SETTING_SPECS, settingSpec } from "./registry.ts"
import { DEFAULT_LOCALE, normalizeLocale, setRuntimeLocale, type Locale } from "../shared/i18n.ts"
import type {
  SettingBlock,
  SettingGroup,
  SettingKind,
  SettingSpec,
  SettingTier,
  SettingValue,
} from "./registry.ts"

export const SETTINGS_PATH = "/api/settings"

export const SETTING_PREFIX = "setting."

export class SettingsError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = "SettingsError"
    this.status = status
  }
}

export interface SettingView {
  key: string
  group: SettingGroup
  block: SettingBlock
  tier: SettingTier
  kind: SettingKind
  value: SettingValue
  fallback: SettingValue
  min?: number
  max?: number
  options?: readonly string[]
  unit?: string
  label: string
  notes: string
  overridden: boolean
  valueUnknown?: boolean
  restartRequired?: boolean
}

interface SettingClamp {
  key: string
  requested: number
  applied: number
}

interface SettingsWrite {
  settings: SettingView[]
  clamped: SettingClamp[]
}

const cache = new Map<string, SettingValue>()

type SettingsChangeListener = (changedKeys: readonly string[]) => void

const changeListeners: SettingsChangeListener[] = []

export function onSettingsChange(listener: SettingsChangeListener | undefined): () => void {
  if (listener === undefined) {
    changeListeners.length = 0
    return () => {}
  }
  changeListeners.push(listener)
  return () => {
    const index = changeListeners.indexOf(listener)
    if (index === -1) return
    changeListeners.splice(index, 1)
  }
}

function notifySettingsChange(changedKeys: readonly string[]): void {
  if (changedKeys.length === 0) return
  for (const listener of [...changeListeners]) {
    try {
      listener(changedKeys)
    } catch {
      continue
    }
  }
}

export function settingDbKey(key: string): string {
  return `${SETTING_PREFIX}${key}`
}

export function clearSettingsCache(): void {
  cache.clear()
  syncRuntimeLocale()
}

function requireSpec(key: string): SettingSpec {
  const spec = settingSpec(key)
  if (spec === undefined) throw new SettingsError(400, `unknown setting: ${key}`)
  return spec
}

function boundInt(spec: SettingSpec, requested: number): number {
  const min = spec.min ?? Number.NEGATIVE_INFINITY
  const max = spec.max ?? Number.POSITIVE_INFINITY
  return Math.min(max, Math.max(min, Math.floor(requested)))
}

function specOptions(spec: SettingSpec): readonly string[] | undefined {
  return spec.optionsOf === undefined ? spec.options : spec.optionsOf()
}

function parseStored(spec: SettingSpec, raw: string): SettingValue | undefined {
  if (spec.kind === "int") {
    const trimmed = raw.trim()
    if (!/^-?\d+$/.test(trimmed)) return undefined
    const parsed = Number.parseInt(trimmed, 10)
    if (!Number.isFinite(parsed)) return undefined
    return boundInt(spec, parsed)
  }
  if (spec.kind === "enum") {
    if (raw === "") return undefined
    const options = specOptions(spec)
    if (options !== undefined && options.includes(raw)) return raw
    if (spec.allowUnknownValue === true) return raw
    return undefined
  }
  return raw
}

function syncRuntimeLocale(): void {
  const stored = cache.get("language")
  const value = typeof stored === "string" ? stored : "zh-CN"
  if (value === "auto") {
    const raw = process.env.CTRL_LOCALE ?? process.env.LC_ALL ?? process.env.LC_MESSAGES ?? process.env.LANG ?? ""
    const system = normalizeLocale(raw)
    setRuntimeLocale(system ?? DEFAULT_LOCALE)
    return
  }
  const fixed: Locale = normalizeLocale(value) ?? DEFAULT_LOCALE
  setRuntimeLocale(fixed)
}

export function loadSettings(db: DatabaseSync | undefined): void {
  cache.clear()
  if (db === undefined) {
    syncRuntimeLocale()
    return
  }
  const rows = readMetaPrefix(db, SETTING_PREFIX)
  for (const [storedKey, raw] of Object.entries(rows)) {
    const key = storedKey.slice(SETTING_PREFIX.length)
    const spec = settingSpec(key)
    if (spec === undefined) continue
    const parsed = parseStored(spec, raw)
    if (parsed === undefined) continue
    cache.set(key, parsed)
  }
  syncRuntimeLocale()
}

export function getSetting(key: string): SettingValue {
  const spec = requireSpec(key)
  const stored = cache.get(key)
  return stored === undefined ? spec.fallback() : stored
}

export function getIntSetting(key: string): number {
  const spec = requireSpec(key)
  if (spec.kind !== "int") throw new SettingsError(400, `setting ${key} is not an integer`)
  const value = getSetting(key)
  if (typeof value === "number") return value
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : Number(spec.fallback())
}

export function isOverridden(key: string): boolean {
  return cache.has(key)
}

function describeSetting(spec: SettingSpec): SettingView {
  const value = getSetting(spec.key)
  const options = specOptions(spec)
  const view: SettingView = {
    key: spec.key,
    group: spec.group,
    block: spec.block,
    tier: spec.tier,
    kind: spec.kind,
    value,
    fallback: spec.fallback(),
    label: spec.label,
    notes: spec.notes,
    overridden: cache.has(spec.key),
  }
  if (spec.min !== undefined) view.min = spec.min
  if (spec.max !== undefined) view.max = spec.max
  if (options !== undefined) view.options = [...options]
  if (spec.unit !== undefined) view.unit = spec.unit
  if (spec.restartRequired === true) view.restartRequired = true
  if (typeof value === "string" && options !== undefined && !options.includes(value)) view.valueUnknown = true
  return view
}

export function describeSettings(): SettingView[] {
  return SETTING_SPECS.map((spec: SettingSpec): SettingView => describeSetting(spec))
}

function readValue(spec: SettingSpec, raw: unknown): SettingValue {
  if (spec.kind === "int") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      throw new SettingsError(400, `${spec.key} must be an integer`)
    }
    return Math.floor(raw)
  }
  if (spec.kind === "enum") {
    const options = specOptions(spec) ?? []
    if (typeof raw !== "string" || !options.includes(raw)) {
      throw new SettingsError(400, `${spec.key} must be one of: ${options.join(", ")}`)
    }
    return raw
  }
  if (typeof raw !== "string") throw new SettingsError(400, `${spec.key} must be a string`)
  return raw
}

function writeRank(key: string): number {
  return key === "jobsListLimitMax" ? 0 : 1
}

function noteClamp(target: Map<string, SettingClamp>, key: string, requested: number, applied: number): void {
  if (requested === applied) return
  const existing = target.get(key)
  if (existing === undefined) {
    target.set(key, { key, requested, applied })
    return
  }
  target.set(key, { key, requested: existing.requested, applied })
}

export function setSettings(db: DatabaseSync | undefined, patch: Record<string, unknown>): SettingsWrite {
  if (db === undefined) throw new SettingsError(503, "memory database unavailable")
  const specs = Object.keys(patch).map((key) => requireSpec(key))
  const requested = new Map<string, SettingValue>()
  const removals: string[] = []
  for (const spec of specs) {
    const raw = patch[spec.key]
    if (raw === null) {
      removals.push(spec.key)
      continue
    }
    requested.set(spec.key, readValue(spec, raw))
  }
  const clamped = new Map<string, SettingClamp>()
  const applied = new Map<string, SettingValue>()
  const removed = new Set(removals)
  const effective = (key: string): number => {
    if (removed.has(key)) return Number(requireSpec(key).fallback())
    const written = applied.get(key)
    return Number(written ?? getSetting(key))
  }
  const ordered = [...specs].sort((left, right) => writeRank(left.key) - writeRank(right.key))
  for (const spec of ordered) {
    const raw = requested.get(spec.key)
    if (raw === undefined) continue
    if (spec.kind !== "int") {
      applied.set(spec.key, raw)
      continue
    }
    const value = boundInt(spec, raw as number)
    noteClamp(clamped, spec.key, raw as number, value)
    applied.set(spec.key, value)
  }

  const listMax = effective("jobsListLimitMax")
  const listLimit = effective("jobsListLimit")
  if (listLimit > listMax && !removed.has("jobsListLimit")) {
    noteClamp(clamped, "jobsListLimit", listLimit, listMax)
    applied.set("jobsListLimit", listMax)
  }

  const rows: Record<string, string> = {}
  for (const [key, value] of applied) rows[settingDbKey(key)] = String(value)
  for (const key of removals) deleteMeta(db, settingDbKey(key))
  writeMetaMany(db, rows)
  const changedKeys: string[] = []
  for (const [key, value] of applied) {
    if (cache.get(key) !== value) changedKeys.push(key)
    cache.set(key, value)
  }
  for (const key of removals) {
    if (cache.delete(key)) changedKeys.push(key)
  }
  syncRuntimeLocale()
  notifySettingsChange(changedKeys)
  return { settings: describeSettings(), clamped: [...clamped.values()] }
}

export function deleteSetting(db: DatabaseSync | undefined, key: string): SettingView {
  const spec = requireSpec(key)
  const stored = db === undefined ? false : readMeta(db, settingDbKey(spec.key)) !== undefined
  if (db !== undefined) deleteMeta(db, settingDbKey(spec.key))
  const cached = cache.delete(spec.key)
  syncRuntimeLocale()
  if (stored || cached) notifySettingsChange([spec.key])
  return describeSetting(spec)
}

export function resetSettings(db: DatabaseSync | undefined): SettingView[] {
  const changed = new Set<string>(cache.keys())
  if (db !== undefined) {
    for (const stored of Object.keys(readMetaPrefix(db, SETTING_PREFIX))) {
      const key = stored.slice(SETTING_PREFIX.length)
      if (settingSpec(key) !== undefined) changed.add(key)
    }
    deleteMetaPrefix(db, SETTING_PREFIX)
  }
  cache.clear()
  syncRuntimeLocale()
  notifySettingsChange([...changed])
  return describeSettings()
}
