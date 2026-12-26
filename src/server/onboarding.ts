import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { listSessions } from "../engine/durable.ts"
import { describeProviders } from "../settings/providers.ts"
import { listAgents } from "./agents.ts"
import { HttpError } from "./http.ts"

export const ONBOARDING_PATH = "/api/onboarding"

export const ONBOARDING_FILENAME = "onboarding.json"

export const ONBOARDING_VERSION = 1

export const ONBOARDING_STATUSES = ["pending", "completed", "skipped"] as const

export const ONBOARDING_STEPS = ["welcome", "provider", "preferences", "first-message"] as const

export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number]

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]

export interface OnboardingState {
  version: 1
  status: OnboardingStatus
  step: OnboardingStep
  providerSkipped: boolean
  updatedAt: string
  completedAt: string | null
  skippedAt: string | null
}

export interface OnboardingSignals {
  providers: number
  sessions: number
  events: number
  focus: number
  memories: number
  proposals: number
  settings: number
  configFile: boolean
}

export interface OnboardingSnapshot {
  version: 1
  status: OnboardingStatus
  needsOnboarding: boolean
  step: OnboardingStep
  providerSkipped: boolean
  firstRun: boolean
  providerConfigured: boolean
  dataDir: string
  workspace: string
  container: boolean
  completedAt: string | null
  skippedAt: string | null
  signals: OnboardingSignals
}

export interface OnboardingOptions {
  root: string
  agent: string
  agentHome: string
  workspace: string
  env?: NodeJS.ProcessEnv
  db?: DatabaseSync | undefined
}

export interface OnboardingPatch {
  status?: OnboardingStatus
  step?: OnboardingStep
  providerSkipped?: boolean
}

export function onboardingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CTRL_ONBOARDING ?? process.env.CTRL_ONBOARDING
  return raw !== "0" && raw !== "false"
}

export function onboardingFilePath(root: string): string {
  return path.join(root, ONBOARDING_FILENAME)
}

function isStatus(value: unknown): value is OnboardingStatus {
  return typeof value === "string" && (ONBOARDING_STATUSES as readonly string[]).includes(value)
}

function isStep(value: unknown): value is OnboardingStep {
  return typeof value === "string" && (ONBOARDING_STEPS as readonly string[]).includes(value)
}

function isStoredTime(value: unknown): value is string | null {
  return value === null || typeof value === "string"
}

export function parseOnboardingState(value: unknown): OnboardingState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== ONBOARDING_VERSION) return undefined
  if (!isStatus(record.status) || !isStep(record.step)) return undefined
  if (typeof record.providerSkipped !== "boolean") return undefined
  if (typeof record.updatedAt !== "string") return undefined
  if (!isStoredTime(record.completedAt) || !isStoredTime(record.skippedAt)) return undefined
  return {
    version: ONBOARDING_VERSION,
    status: record.status,
    step: record.step,
    providerSkipped: record.providerSkipped,
    updatedAt: record.updatedAt,
    completedAt: record.completedAt,
    skippedAt: record.skippedAt,
  }
}

export function readOnboardingState(root: string): OnboardingState | undefined {
  let text: string
  try {
    text = readFileSync(onboardingFilePath(root), "utf8")
  } catch {
    return undefined
  }
  try {
    return parseOnboardingState(JSON.parse(text))
  } catch {
    return undefined
  }
}

export function writeOnboardingState(root: string, state: OnboardingState): void {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = onboardingFilePath(root)
  const temporary = `${file}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    chmodSync(temporary, 0o600)
    renameSync(temporary, file)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {}
    throw error
  }
}

function safeCount(db: DatabaseSync | undefined, sql: string): number {
  if (db === undefined) return 0
  try {
    const row = db.prepare(sql).get() as { count?: unknown } | undefined
    const value = Number(row?.count ?? 0)
    return Number.isFinite(value) ? value : 0
  } catch {
    return 0
  }
}

function providerCount(root: string, env: NodeJS.ProcessEnv): number {
  try {
    return describeProviders({ root, env }).providers.length
  } catch {
    return 0
  }
}

function sessionSignals(agentHome: string): { sessions: number; events: number } {
  let sessions = 0
  let events = 0
  try {
    const list = listSessions({ home: agentHome })
    sessions = list.length
    for (const session of list) {
      events += Number.isFinite(session.eventCount) ? session.eventCount : 0
    }
  } catch {
    sessions = 0
    events = 0
  }
  return { sessions, events }
}

export function collectOnboardingSignals(options: OnboardingOptions): OnboardingSignals {
  const env = options.env ?? process.env
  const { sessions, events } = sessionSignals(options.agentHome)
  const db = options.db
  return {
    providers: providerCount(options.root, env),
    sessions,
    events,
    focus: safeCount(db, "SELECT COUNT(*) AS count FROM focus"),
    memories: safeCount(db, "SELECT COUNT(*) AS count FROM memories"),
    proposals: safeCount(db, "SELECT COUNT(*) AS count FROM proposals"),
    settings: safeCount(db, "SELECT COUNT(*) AS count FROM meta WHERE key LIKE 'setting.%'"),
    configFile: existsSync(path.join(options.root, "config.json")),
  }
}

function hasOtherAgentTrace(root: string, currentAgent: string): boolean {
  try {
    return listAgents(root).some((summary) => summary.name !== currentAgent)
  } catch {
    return false
  }
}

export function isLegacyOnboarding(signals: OnboardingSignals, root: string, agent: string): boolean {
  return (
    signals.providers > 0 ||
    signals.configFile ||
    signals.sessions > 1 ||
    signals.events > 1 ||
    signals.focus > 0 ||
    signals.memories > 0 ||
    signals.proposals > 0 ||
    signals.settings > 0 ||
    hasOtherAgentTrace(root, agent)
  )
}

function containerMode(root: string, env: NodeJS.ProcessEnv): boolean {
  return path.resolve(root) === "/data" || env.CTRL_CONTAINER === "1"
}

function snapshotFromState(
  state: OnboardingState,
  firstRun: boolean,
  options: OnboardingOptions,
  signals: OnboardingSignals,
): OnboardingSnapshot {
  const env = options.env ?? process.env
  return {
    version: ONBOARDING_VERSION,
    status: state.status,
    needsOnboarding: state.status === "pending",
    step: state.step,
    providerSkipped: state.providerSkipped,
    firstRun,
    providerConfigured: signals.providers > 0,
    dataDir: options.root,
    workspace: options.workspace,
    container: containerMode(options.root, env),
    completedAt: state.completedAt,
    skippedAt: state.skippedAt,
    signals,
  }
}

function derivedState(options: OnboardingOptions, signals: OnboardingSignals): { state: OnboardingState; firstRun: boolean } {
  const now = new Date().toISOString()
  if (isLegacyOnboarding(signals, options.root, options.agent)) {
    return {
      firstRun: false,
      state: {
        version: ONBOARDING_VERSION,
        status: "completed",
        step: "welcome",
        providerSkipped: false,
        updatedAt: now,
        completedAt: null,
        skippedAt: null,
      },
    }
  }
  return {
    firstRun: true,
    state: {
      version: ONBOARDING_VERSION,
      status: "pending",
      step: "welcome",
      providerSkipped: false,
      updatedAt: now,
      completedAt: null,
      skippedAt: null,
    },
  }
}

export function onboardingSnapshot(options: OnboardingOptions): OnboardingSnapshot {
  const env = options.env ?? process.env
  const signals = collectOnboardingSignals(options)
  if (!onboardingEnabled(env)) {
    return {
      version: ONBOARDING_VERSION,
      status: "completed",
      needsOnboarding: false,
      step: "welcome",
      providerSkipped: false,
      firstRun: false,
      providerConfigured: signals.providers > 0,
      dataDir: options.root,
      workspace: options.workspace,
      container: containerMode(options.root, env),
      completedAt: null,
      skippedAt: null,
      signals,
    }
  }
  const stored = readOnboardingState(options.root)
  if (stored !== undefined) return snapshotFromState(stored, false, options, signals)
  const resolved = derivedState(options, signals)
  return snapshotFromState(resolved.state, resolved.firstRun, options, signals)
}

export function validateOnboardingPatch(body: Record<string, unknown>): OnboardingPatch {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "request body must be a JSON object")
  }
  const patch: OnboardingPatch = {}
  if (body.status !== undefined) {
    if (!isStatus(body.status)) throw new HttpError(400, "status must be pending, completed or skipped")
    patch.status = body.status
  }
  if (body.step !== undefined) {
    if (!isStep(body.step)) throw new HttpError(400, "step must be welcome, provider, preferences or first-message")
    patch.step = body.step
  }
  if (body.providerSkipped !== undefined) {
    if (typeof body.providerSkipped !== "boolean") throw new HttpError(400, "providerSkipped must be a boolean")
    patch.providerSkipped = body.providerSkipped
  }
  return patch
}

export function updateOnboarding(options: OnboardingOptions, input: Record<string, unknown>): OnboardingSnapshot {
  const patch = validateOnboardingPatch(input)
  const stored = readOnboardingState(options.root)
  const now = new Date().toISOString()
  const hasStatus = patch.status !== undefined
  const status = patch.status ?? stored?.status ?? "pending"
  let step = patch.step ?? stored?.step ?? "welcome"
  let providerSkipped = patch.providerSkipped ?? stored?.providerSkipped ?? false
  let completedAt = stored?.completedAt ?? null
  let skippedAt = stored?.skippedAt ?? null
  if (hasStatus) {
    if (status === "pending") {
      completedAt = null
      skippedAt = null
      if (patch.step === undefined) step = "welcome"
      if (patch.providerSkipped === undefined) providerSkipped = false
    } else if (status === "completed") {
      completedAt = now
      skippedAt = null
    } else {
      skippedAt = now
      completedAt = null
    }
  }
  const state: OnboardingState = {
    version: ONBOARDING_VERSION,
    status,
    step,
    providerSkipped,
    updatedAt: now,
    completedAt,
    skippedAt,
  }
  writeOnboardingState(options.root, state)
  const signals = collectOnboardingSignals(options)
  return snapshotFromState(state, false, options, signals)
}
