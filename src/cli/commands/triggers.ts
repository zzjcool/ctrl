import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, flatLine, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"
import type { Flags } from "../flags.ts"

export const TRIGGERS_PATH = `${API_ROOT}/triggers`

const TRIGGER_EXPR_CHARS = 60

const TRIGGER_TEXT_CHARS = 120

const TRIGGER_ERROR_CHARS = 160

const TRIGGER_RUN_ERROR_CHARS = 100

export interface CliTriggerTemplate {
  title?: string
  goal?: string
  stages?: string[]
  role?: string
  repo?: string
  cwd?: string
  checks?: unknown[]
  deployRequired?: boolean
  tokenBudget?: number
  maxSteps?: number
}

export interface CliTriggerUsage {
  calls?: number
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
}

export interface CliTrigger {
  id?: string
  name?: string
  kind?: string
  expr?: string
  timezone?: string
  timezoneInherited?: boolean
  enabled?: boolean
  template?: CliTriggerTemplate
  overlap?: string
  catchUp?: string
  graceMs?: number | null
  maxRunsPerDay?: number | null
  notifyFailures?: boolean
  nextRunAt?: string | null
  lastRunAt?: string | null
  lastStatus?: string | null
  lastError?: string | null
  failureStreak?: number
  createdBy?: string
  createdAt?: string
  updatedAt?: string
  usage?: CliTriggerUsage
}

export interface CliTriggerRun {
  id?: string
  triggerId?: string
  scheduledFor?: string
  claimedAt?: string
  finishedAt?: string | null
  durationMs?: number
  status?: string
  focusId?: string | null
  skipReason?: string | null
  error?: string | null
  manual?: boolean
}

export interface CliTriggersPayload {
  items?: CliTrigger[]
}

export interface CliTriggerDetail {
  item?: CliTrigger
  runs?: CliTriggerRun[]
}

export interface CliTriggerReply {
  item?: CliTrigger
}

export interface CliTriggerDeleteReply {
  deleted?: boolean
  id?: string
}

export interface CliTriggerRunReply {
  outcome?: string
  item?: CliTrigger
  run?: CliTriggerRun
}

export interface CliTriggerRunsPayload {
  items?: CliTriggerRun[]
}

export function triggerPath(id: string): string {
  return `${TRIGGERS_PATH}/${encodeURIComponent(id)}`
}

export function triggerActionPath(id: string, action: string): string {
  return `${triggerPath(id)}/${action}`
}

export function triggerRunsPath(id: string): string {
  return `${triggerPath(id)}/runs`
}

function triggerTemplate(flags: Flags): Record<string, unknown> {
  const template: Record<string, unknown> = {}
  if (flags.title !== undefined) template.title = flags.title
  if (flags.goal !== undefined) template.goal = flags.goal
  if (flags.stages !== undefined) template.stages = [...flags.stages]
  if (flags.role !== undefined) template.role = flags.role
  if (flags.repo !== undefined) template.repo = flags.repo
  if (flags.cwd !== undefined) template.cwd = flags.cwd
  if (flags.tokenBudget !== undefined) template.tokenBudget = flags.tokenBudget
  if (flags.maxSteps !== undefined) template.maxSteps = flags.maxSteps
  return template
}

function setIfDefined(body: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) body[key] = value
}

export function triggerCreateBody(flags: Flags): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: flags.name ?? "",
    kind: flags.kind ?? "",
    expr: flags.expr ?? "",
    template: triggerTemplate(flags),
  }
  setIfDefined(body, "timezone", flags.timezone)
  setIfDefined(body, "enabled", flags.enabled)
  setIfDefined(body, "overlap", flags.overlap)
  setIfDefined(body, "catchUp", flags.catchUp)
  setIfDefined(body, "graceMs", flags.graceMs)
  setIfDefined(body, "maxRunsPerDay", flags.maxRunsPerDay)
  setIfDefined(body, "notifyFailures", flags.notifyFailures)
  return body
}

export function triggerUpdateBody(flags: Flags): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  setIfDefined(body, "name", flags.name)
  setIfDefined(body, "kind", flags.kind)
  setIfDefined(body, "expr", flags.expr)
  setIfDefined(body, "timezone", flags.timezone)
  setIfDefined(body, "enabled", flags.enabled)
  setIfDefined(body, "overlap", flags.overlap)
  setIfDefined(body, "catchUp", flags.catchUp)
  setIfDefined(body, "graceMs", flags.graceMs)
  setIfDefined(body, "maxRunsPerDay", flags.maxRunsPerDay)
  setIfDefined(body, "notifyFailures", flags.notifyFailures)
  const template = triggerTemplate(flags)
  if (Object.keys(template).length > 0) body.template = template
  return body
}

interface TriggerTargetOptions extends ClientOptions {
  id: string
}

interface TriggerAddOptions extends ClientOptions {
  body: Record<string, unknown>
}

interface TriggerUpdateOptions extends ClientOptions {
  id: string
  body: Record<string, unknown>
}

async function requestTrigger<T>(
  options: ClientOptions,
  path: string,
  method: string,
  body: unknown,
  render: (reply: T) => string,
): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<T>(path, {
      ...requestOf(options),
      method,
      ...(body === undefined ? {} : { body }),
    })
    out(options.json ? JSON.stringify(reply, null, 2) : render(reply))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runTriggersListCommand(options: ClientOptions): Promise<number> {
  return await requestTrigger<CliTriggersPayload>(options, TRIGGERS_PATH, "GET", undefined, formatTriggers)
}

export async function runTriggersShowCommand(options: TriggerTargetOptions): Promise<number> {
  return await requestTrigger<CliTriggerDetail>(options, triggerPath(options.id), "GET", undefined, (reply) =>
    formatTriggerDetail(reply, options.id),
  )
}

export async function runTriggersAddCommand(options: TriggerAddOptions): Promise<number> {
  return await requestTrigger<CliTriggerReply>(options, TRIGGERS_PATH, "POST", options.body, (reply) =>
    formatTriggerSaved(reply, "created", "?"),
  )
}

export async function runTriggersUpdateCommand(options: TriggerUpdateOptions): Promise<number> {
  return await requestTrigger<CliTriggerReply>(options, triggerPath(options.id), "PATCH", options.body, (reply) =>
    formatTriggerSaved(reply, "updated", options.id),
  )
}

export async function runTriggersRemoveCommand(options: TriggerTargetOptions): Promise<number> {
  return await requestTrigger<CliTriggerDeleteReply>(options, triggerPath(options.id), "DELETE", undefined, (reply) =>
    formatTriggerDeleted(reply, options.id),
  )
}

export async function runTriggersPauseCommand(options: TriggerTargetOptions): Promise<number> {
  return await requestTrigger<CliTriggerReply>(options, triggerActionPath(options.id, "pause"), "POST", undefined, (reply) =>
    formatTriggerAction(reply, "paused", options.id),
  )
}

export async function runTriggersResumeCommand(options: TriggerTargetOptions): Promise<number> {
  return await requestTrigger<CliTriggerReply>(options, triggerActionPath(options.id, "resume"), "POST", undefined, (reply) =>
    formatTriggerAction(reply, "resumed", options.id),
  )
}

export async function runTriggersRunCommand(options: TriggerTargetOptions): Promise<number> {
  return await requestTrigger<CliTriggerRunReply>(options, triggerActionPath(options.id, "run"), "POST", undefined, (reply) =>
    formatTriggerRunReply(reply, options.id),
  )
}

export async function runTriggersRunsCommand(options: TriggerTargetOptions): Promise<number> {
  return await requestTrigger<CliTriggerRunsPayload>(options, triggerRunsPath(options.id), "GET", undefined, (reply) =>
    formatTriggerRuns(reply, options.id),
  )
}

export async function runTriggersCommand(flags: Flags, options: ClientOptions): Promise<number> {
  const id = flags.id ?? ""
  switch (flags.mode) {
    case "triggers-ls":
      return await runTriggersListCommand(options)
    case "triggers-show":
      return await runTriggersShowCommand({ ...options, id })
    case "triggers-add":
      return await runTriggersAddCommand({ ...options, body: triggerCreateBody(flags) })
    case "triggers-update":
      return await runTriggersUpdateCommand({ ...options, id, body: triggerUpdateBody(flags) })
    case "triggers-rm":
      return await runTriggersRemoveCommand({ ...options, id })
    case "triggers-pause":
      return await runTriggersPauseCommand({ ...options, id })
    case "triggers-resume":
      return await runTriggersResumeCommand({ ...options, id })
    case "triggers-run":
      return await runTriggersRunCommand({ ...options, id })
    case "triggers-runs":
      return await runTriggersRunsCommand({ ...options, id })
    default:
      throw new Error(`not a trigger command: ${flags.mode}`)
  }
}

function textOrDash(value: string | null | undefined): string {
  return value === undefined || value === null || value === "" ? "-" : value
}

function numberOrDash(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "-"
}

function enabledLabel(trigger: CliTrigger): string {
  return trigger.enabled === true ? "enabled" : "disabled"
}

export function formatTriggers(payload: CliTriggersPayload): string {
  const items = payload.items ?? []
  if (items.length === 0) return "no triggers"
  return items.map(formatTriggerRow).join("\n")
}

function formatTriggerRow(trigger: CliTrigger): string {
  const schedule = `${trigger.kind ?? "?"} ${flatLine(trigger.expr ?? "", TRIGGER_EXPR_CHARS)}`
  return [
    trigger.name ?? "?",
    schedule,
    textOrDash(trigger.timezone),
    textOrDash(trigger.nextRunAt),
    textOrDash(trigger.lastStatus),
    enabledLabel(trigger),
    trigger.id ?? "?",
  ].join("  ")
}

export function formatTriggerDetail(detail: CliTriggerDetail, id: string): string {
  const trigger = detail.item ?? { id }
  const lines = [`${trigger.name ?? "trigger"} — ${trigger.id ?? id} (${enabledLabel(trigger)})`]
  lines.push(`  schedule: ${trigger.kind ?? "?"} ${flatLine(trigger.expr ?? "", TRIGGER_EXPR_CHARS)}`)
  const inherited = trigger.timezoneInherited === true ? " (inherited)" : ""
  lines.push(`  timezone: ${textOrDash(trigger.timezone)}${inherited}`)
  lines.push(
    `  next: ${textOrDash(trigger.nextRunAt)}   last: ${textOrDash(trigger.lastRunAt)}   ` +
      `status: ${textOrDash(trigger.lastStatus)}   streak: ${trigger.failureStreak ?? 0}`,
  )
  if (trigger.lastError !== undefined && trigger.lastError !== null && trigger.lastError !== "") {
    lines.push(`  last error: ${flatLine(trigger.lastError, TRIGGER_ERROR_CHARS)}`)
  }
  lines.push(...formatTriggerTemplate(trigger.template))
  lines.push(
    `  policy: overlap=${trigger.overlap ?? "-"}  catch-up=${trigger.catchUp ?? "-"}  ` +
      `grace-ms=${numberOrDash(trigger.graceMs)}  max/day=${numberOrDash(trigger.maxRunsPerDay)}  ` +
      `notify=${trigger.notifyFailures !== false}`,
  )
  lines.push(`  usage: ${formatTriggerUsage(trigger.usage)}`)
  lines.push(
    `  created: ${textOrDash(trigger.createdAt)} by ${textOrDash(trigger.createdBy)}   ` +
      `updated: ${textOrDash(trigger.updatedAt)}`,
  )
  const runs = detail.runs ?? []
  if (runs.length === 0) {
    lines.push("  runs: none")
  } else {
    lines.push(`  runs: ${runs.length} recent`)
    for (const run of runs) lines.push(`    ${formatTriggerRun(run)}`)
  }
  return lines.join("\n")
}

function formatTriggerTemplate(template: CliTriggerTemplate | undefined): string[] {
  const value = template ?? {}
  const lines = [
    `  template: ${flatLine(value.title ?? "-", TRIGGER_TEXT_CHARS)}`,
    `    goal: ${flatLine(value.goal ?? "-", TRIGGER_TEXT_CHARS)}`,
    `    stages: ${(value.stages ?? []).join(" -> ") || "-"}`,
  ]
  const extras: string[] = []
  if (value.role !== undefined) extras.push(`role ${value.role}`)
  if (value.repo !== undefined) extras.push(`repo ${value.repo}`)
  if (value.cwd !== undefined) extras.push(`cwd ${value.cwd}`)
  if (value.tokenBudget !== undefined) extras.push(`token-budget ${value.tokenBudget}`)
  if (value.maxSteps !== undefined) extras.push(`max-steps ${value.maxSteps}`)
  if (value.deployRequired === true) extras.push("deploy-required")
  if (Array.isArray(value.checks) && value.checks.length > 0) extras.push(`checks ${value.checks.length}`)
  if (extras.length > 0) lines.push(`    ${extras.join("  ")}`)
  return lines
}

function formatTriggerUsage(usage: CliTriggerUsage | undefined): string {
  const value = usage ?? {}
  return (
    `calls=${value.calls ?? 0} prompt=${value.promptTokens ?? 0} ` +
    `completion=${value.completionTokens ?? 0} total=${value.totalTokens ?? 0}`
  )
}

export function formatTriggerRuns(payload: CliTriggerRunsPayload, id: string): string {
  const runs = payload.items ?? []
  if (runs.length === 0) return `no runs for ${id}`
  return runs.map(formatTriggerRun).join("\n")
}

export function formatTriggerRun(run: CliTriggerRun): string {
  const parts = [
    textOrDash(run.scheduledFor),
    run.status ?? "unknown",
    `${typeof run.durationMs === "number" ? run.durationMs : 0}ms`,
  ]
  if (run.manual === true) parts.push("manual")
  if (run.focusId !== undefined && run.focusId !== null && run.focusId !== "") parts.push(`focus ${run.focusId}`)
  if (run.skipReason !== undefined && run.skipReason !== null && run.skipReason !== "") parts.push(`skip ${run.skipReason}`)
  if (run.error !== undefined && run.error !== null && run.error !== "") {
    parts.push(`error ${flatLine(run.error, TRIGGER_RUN_ERROR_CHARS)}`)
  }
  if (run.id !== undefined && run.id !== "") parts.push(run.id)
  return parts.join("  ")
}

function formatTriggerSaved(reply: CliTriggerReply, verb: string, fallbackId: string): string {
  const trigger = reply.item ?? {}
  const id = trigger.id ?? fallbackId
  const name = trigger.name === undefined ? "" : ` (${trigger.name})`
  const state = trigger.enabled === undefined ? "" : `  ${enabledLabel(trigger)}`
  const next = trigger.nextRunAt === undefined || trigger.nextRunAt === null ? "" : `  next ${trigger.nextRunAt}`
  return `${verb} trigger ${id}${name}${state}${next}`
}

function formatTriggerDeleted(reply: CliTriggerDeleteReply, fallbackId: string): string {
  const id = reply.id ?? fallbackId
  return reply.deleted === false ? `trigger ${id} was not deleted` : `deleted trigger ${id}`
}

function formatTriggerAction(reply: CliTriggerReply, verb: string, fallbackId: string): string {
  const trigger = reply.item ?? {}
  const id = trigger.id ?? fallbackId
  const name = trigger.name === undefined ? "" : ` (${trigger.name})`
  const state = trigger.enabled === undefined ? "" : `  ${enabledLabel(trigger)}`
  const next = trigger.nextRunAt === undefined || trigger.nextRunAt === null ? "" : `  next ${trigger.nextRunAt}`
  return `${verb} trigger ${id}${name}${state}${next}`
}

export function formatTriggerRunReply(reply: CliTriggerRunReply, fallbackId: string): string {
  const triggerId = reply.item?.id ?? reply.run?.triggerId ?? fallbackId
  const run = reply.run ?? {}
  const outcome = reply.outcome ?? run.status ?? "unknown"
  const parts = [`ran trigger ${triggerId}`, `outcome ${outcome}`]
  if (reply.outcome === "skipped" || (run.skipReason !== undefined && run.skipReason !== null && run.skipReason !== "")) {
    parts.push(`reason ${textOrDash(run.skipReason)}`)
  } else {
    parts.push(`focus ${textOrDash(run.focusId)}`)
  }
  parts.push(`status ${run.status ?? "-"}`)
  if (run.error !== undefined && run.error !== null && run.error !== "") {
    parts.push(`error ${flatLine(run.error, TRIGGER_RUN_ERROR_CHARS)}`)
  }
  if (run.id !== undefined) parts.push(`run ${run.id}`)
  return parts.join("  ")
}
