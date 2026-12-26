#!/usr/bin/env node

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_AGENT,
  AgentError,
  agentHome,
  isAgentName,
  listAgents,
  LOG_ID,
  logPath,
  newAgent,
  removeAgent,
  resolveRoot,
} from "../server/agents.ts"
import { AgentBusyError } from "../server/agent-lock.ts"
import type { Heartbeat } from "../server/heartbeat.ts"
import { describeRunningTasks, startLoopLagMonitor } from "../server/loop-lag.ts"
import { runCompactionCommand } from "./compaction.ts"
import { UsageError, checkClientArguments, triggerFlagOptions, triggerValueOptions, word } from "./commands/args.ts"
import { runBackupCommand, runRestoreCommand } from "./commands/backup.ts"
import { formatServeDataLines, runDataCommand } from "./commands/data.ts"
import { isClientMode, runClientCommand } from "./commands/dispatch.ts"
import type { CommandIo } from "./commands/dispatch.ts"
import { AGENT_SUBCOMMANDS, CLIENT_COMMANDS, GROUP_SUBCOMMANDS, JOB_SUBCOMMANDS, LOCAL_COMMANDS } from "./commands/table.ts"
import { USAGE } from "./usage.ts"
import type { AuthManager } from "../server/auth.ts"
import { isLoopbackHost } from "../server/auth.ts"
import {
  DEFAULT_HOST,
  DEFAULT_MODEL,
  DEFAULT_PORT,
  DEFAULT_SWEEP_INTERVAL_MS,
  startServer,
} from "../server/server.ts"
import type { RunningServer, ServerConfig } from "../server/server.ts"
import { OBSERVE_MAX_DAYS } from "../server/observe-types.ts"
import { applyUpdate, checkForUpdate, SERVICE_RESTART_ENV } from "../release/update.ts"
import { settingSpec } from "../settings/registry.ts"
import { REASONING_EFFORT_VALUES } from "../engine/llm.ts"
import { errorMessage } from "../shared/strings.ts"
import type { Flags, Mode } from "./flags.ts"

export type { Flags, Mode }

export { USAGE }

export { UsageError }

interface ParsedOption {
  name: string
  inline: string | undefined
}

interface OptionContext extends ParsedOption {
  flags: Flags
  take: () => string
}

const MODE_OPTIONS: Readonly<Record<string, Mode>> = {
  "--help": "help",
  "-h": "help",
  "--version": "version",
  "-v": "version",
}

function valueOptions(flags: Flags): Record<string, (ctx: OptionContext) => void> {
  return {
    ...triggerValueOptions(flags),
    "--port": ({ take }) => {
      flags.port = integer(take(), "--port", 0, 65_535)
    },
    "--host": ({ take }) => {
      flags.host = take()
    },
    "--workspace": ({ take }) => {
      flags.workspace = take()
    },
    "--root": ({ take }) => {
      flags.root = take()
    },
    "--agent": ({ take }) => {
      flags.agent = agentNameFlag("--agent", take())
    },
    "--job-timeout": ({ take }) => {
      flags.jobTimeoutMinutes = bounded(take(), "--job-timeout", "jobTimeoutMinutes")
    },
    "--stall-minutes": ({ take }) => {
      flags.stallMinutes = bounded(take(), "--stall-minutes", "stallMinutes")
    },
    "--heartbeat": ({ take }) => {
      flags.heartbeatMinutes = bounded(take(), "--heartbeat", "heartbeatIdleMinutes")
    },
    "--heartbeat-budget": ({ take }) => {
      flags.heartbeatBudget = bounded(take(), "--heartbeat-budget", "heartbeatTokenBudget")
    },
    "--heartbeat-max": ({ take }) => {
      flags.heartbeatMax = bounded(take(), "--heartbeat-max", "heartbeatMaxPerDay")
    },
    "--model": ({ take }) => {
      flags.model = word(take(), "--model")
    },
    "--reasoning-effort": ({ take }) => {
      flags.reasoningEffort = effort(take())
    },
    "--tail": ({ take }) => {
      flags.tail = integer(take(), "--tail", 1, 10_000)
    },
    "--lines": ({ take }) => {
      flags.lines = integer(take(), "--lines", 1, 10_000)
    },
    "--days": ({ take }) => {
      flags.days = integer(take(), "--days", 1, OBSERVE_MAX_DAYS)
    },
    "--state": ({ take }) => {
      flags.state = word(take(), "--state")
    },
    "--out": ({ take }) => {
      flags.output = word(take(), "--out")
    },
    "--idempotency-key": ({ take }) => {
      flags.idempotencyKey = word(take(), "--idempotency-key")
    },
  }
}

function flagOptions(flags: Flags): Record<string, () => void> {
  return {
    ...triggerFlagOptions(flags),
    "--json": () => {
      flags.json = true
    },
    "--purge": () => {
      flags.purge = true
    },
    "--force": () => {
      flags.force = true
    },
    "--redirect": () => {
      flags.redirect = true
    },
    "--yes": () => {
      flags.yes = true
    },
    "--dry-run": () => {
      flags.dryRun = true
    },
    "--follow-up": () => {
      flags.followUp = true
    },
    "--unread": () => {
      flags.unread = true
    },
    "--all": () => {
      flags.all = true
    },
    "-y": () => {
      flags.yes = true
    },
  }
}

function splitOption(raw: string): ParsedOption {
  const at = raw.indexOf("=")
  return at < 0 ? { name: raw, inline: undefined } : { name: raw.slice(0, at), inline: raw.slice(at + 1) }
}

function takeValue(rest: readonly string[], index: number, name: string, inline: string | undefined): { value: string; used: number } {
  if (inline !== undefined) return { value: inline, used: index }
  const next = rest[index + 1]
  if (next === undefined || next.startsWith("-")) throw new UsageError(`${name} requires a value`)
  return { value: next, used: index + 1 }
}

const TRIGGER_SUBCOMMAND_ALIASES: Readonly<Record<string, string>> = { list: "ls", create: "add", "run-now": "run" }

function subcommandAlias(group: string, sub: string): string {
  if (group !== "triggers") return sub
  return TRIGGER_SUBCOMMAND_ALIASES[sub] ?? sub
}

export function parseArgs(argv: string[]): Flags {
  const flags: Flags = {
    mode: "serve",
    agent: DEFAULT_AGENT,
    json: false,
    purge: false,
    yes: false,
    force: false,
    redirect: false,
  }
  const rest = [...argv]

  const first = rest[0]
  if (first === "agent") {
    rest.shift()
    const sub = rest.shift()
    if (sub === undefined) throw new UsageError(`agent needs a subcommand: ${AGENT_SUBCOMMANDS.join(", ")}`)
    if (!(AGENT_SUBCOMMANDS as readonly string[]).includes(sub)) throw new UsageError(`unknown agent subcommand: ${sub}`)
    flags.mode = `agent-${sub}` as Mode
  } else if (first === "jobs") {
    rest.shift()
    const sub = rest.shift()
    if (sub === undefined) throw new UsageError(`jobs needs a subcommand: ${JOB_SUBCOMMANDS.join(", ")}`)
    if (!(JOB_SUBCOMMANDS as readonly string[]).includes(sub)) throw new UsageError(`unknown jobs subcommand: ${sub}`)
    flags.mode = `jobs-${sub}` as Mode
  } else if (first !== undefined && GROUP_SUBCOMMANDS[first] !== undefined) {
    rest.shift()
    const known = GROUP_SUBCOMMANDS[first]
    const rawSub = rest.shift()
    if (rawSub === undefined) throw new UsageError(`${first} needs a subcommand: ${known.join(", ")}`)
    const sub = subcommandAlias(first, rawSub)
    if (!known.includes(sub)) throw new UsageError(`unknown ${first} subcommand: ${rawSub}`)
    flags.mode = `${first}-${sub}` as Mode
  } else if (first !== undefined && CLIENT_COMMANDS[first] !== undefined) {
    rest.shift()
    flags.mode = CLIENT_COMMANDS[first]
  } else if (first !== undefined && LOCAL_COMMANDS[first] !== undefined) {
    rest.shift()
    flags.mode = LOCAL_COMMANDS[first]
  } else if (first !== undefined && !first.startsWith("-")) {
    if (first !== "serve") throw new UsageError(`unknown command: ${first}`)
    rest.shift()
  }
  const read = readOptions(rest, flags)
  if (read.mode !== undefined) return { ...flags, mode: read.mode }
  checkArguments(flags, read.positional)
  return flags
}

interface ReadOptions {
  positional: string[]
  mode?: Mode
}

function readOptions(rest: readonly string[], flags: Flags): ReadOptions {
  const positional: string[] = []
  const values = valueOptions(flags)
  const switches = flagOptions(flags)
  for (let index = 0; index < rest.length; index += 1) {
    const raw = rest[index] ?? ""
    if (!raw.startsWith("-")) {
      positional.push(raw)
      continue
    }
    const option = splitOption(raw)
    const mode = MODE_OPTIONS[option.name]
    if (mode !== undefined) return { positional, mode }
    const apply = values[option.name]
    if (apply !== undefined) {
      const taken = takeValue(rest, index, option.name, option.inline)
      index = taken.used
      apply({ ...option, flags, take: () => taken.value })
      continue
    }
    const toggle = switches[option.name]
    if (toggle === undefined) throw new UsageError(`unknown option: ${raw}`)
    noValue(option.name, option.inline)
    toggle()
  }
  return { positional }
}

function checkArguments(flags: Flags, positional: readonly string[]): void {
  if (flags.dryRun && flags.mode !== "data-migrate") throw new UsageError("--dry-run is only for ctrl data migrate")
  if (isClientMode(flags.mode)) {
    checkClientArguments(flags, positional)
    return
  }
  if (flags.mode === "agent-list" || flags.mode === "agent-new" || flags.mode === "agent-rm") {
    if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`)
    const name = positional[0]
    if (flags.mode !== "agent-list") {
      if (name === undefined) throw new UsageError(`ctrl agent ${flags.mode.slice("agent-".length)} needs a name`)
      flags.name = name
    } else if (name !== undefined) {
      throw new UsageError(`agent list takes no arguments (got "${name}")`)
    }
    if (flags.json && flags.mode === "agent-rm") throw new UsageError("--json is not a thing for agent rm")
    if (flags.purge && flags.mode !== "agent-rm") throw new UsageError("--purge is only for agent rm")
    return
  }
  if (flags.mode === "backup" || flags.mode === "restore") {
    checkBackupArguments(flags, positional)
  } else if (positional.length > 0) throw new UsageError(`unexpected argument: ${positional[0]}`)
  if (flags.purge) throw new UsageError("--purge is only for agent rm")
  if (flags.yes && flags.mode !== "update") throw new UsageError("--yes is only for update")
  if (flags.output !== undefined && flags.mode !== "backup") throw new UsageError("--out is only for ctrl backup")
  if (flags.force && flags.mode !== "compaction" && flags.mode !== "restore") {
    throw new UsageError("--force is only for ctrl compaction and ctrl restore")
  }
}

function checkBackupArguments(flags: Flags, positional: readonly string[]): void {
  if (flags.mode === "backup") {
    if (positional.length > 0) throw new UsageError(`unexpected argument: ${positional[0]}`)
    return
  }
  const archive = positional[0]
  if (archive === undefined) throw new UsageError("ctrl restore needs an archive")
  if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`)
  flags.archive = word(archive, "archive")
}

function agentNameFlag(label: string, raw: string): string {
  const trimmed = word(raw, label)
  if (!isAgentName(trimmed)) {
    throw new UsageError(`${label} must match ${/^[a-z0-9][a-z0-9_-]{0,31}$/.source}, got "${raw}"`)
  }
  return trimmed
}

function noValue(label: string, inline: string | undefined): void {
  if (inline !== undefined) throw new UsageError(`${label} takes no value`)
}

const EFFORTS = REASONING_EFFORT_VALUES

function effort(raw: string): string {
  const level = raw.trim().toLowerCase()
  if (!(EFFORTS as readonly string[]).includes(level)) {
    throw new UsageError(`--reasoning-effort must be one of ${EFFORTS.join(", ")}, got "${raw}"`)
  }
  return level
}

function integer(raw: string, label: string, min: number, max: number, note = ""): number {
  if (!/^\d+$/.test(raw)) throw new UsageError(`${label} must be a number, got "${raw}"`)
  const value = Number.parseInt(raw, 10)
  if (value < min || value > max) throw new UsageError(`${label} must be between ${min} and ${max}${note}, got ${value}`)
  return value
}

function bounded(raw: string, label: string, key: string): number {
  const spec = settingSpec(key)
  if (spec === undefined || spec.min === undefined || spec.max === undefined) {
    throw new UsageError(`${label} maps to setting ${key}, which has no range in the settings registry`)
  }
  return integer(raw, label, spec.min, spec.max, ` (setting ${key}; ctrl refuses instead of clamping it)`)
}

export function version(): string {
  try {
    const file = fileURLToPath(new URL("../../package.json", import.meta.url))
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : "unknown"
  } catch {
    return "unknown"
  }
}

export async function runCommand(flags: Flags, io: CommandIo = {}): Promise<number> {
  switch (flags.mode) {
    case "help":
      process.stdout.write(USAGE)
      return 0
    case "version":
      process.stdout.write(`${version()}\n`)
      return 0
    case "agent-list":
      return listCommand(flags)
    case "agent-new":
      return newCommand(flags)
    case "agent-rm":
      return removeCommand(flags)
    case "update":
      return await updateCommand(flags)
    case "compaction":
      return await runCompactionCommand({
        root: flags.root,
        agent: flags.agent,
        force: flags.force,
        json: flags.json,
        ...(flags.host === undefined ? {} : { host: flags.host }),
        ...(flags.port === undefined ? {} : { port: flags.port }),
      })
    case "backup":
      return await runBackupCommand({
        root: flags.root,
        agent: flags.agent,
        json: flags.json,
        ...(flags.output === undefined ? {} : { output: flags.output }),
        ...(io.env === undefined ? {} : { env: io.env }),
        ...(io.out === undefined ? {} : { write: io.out }),
        ...(io.err === undefined ? {} : { fail: io.err }),
      })
    case "data-status":
    case "data-migrate":
      return runDataCommand(flags, io)
    case "restore":
      return await runRestoreCommand({
        root: flags.root,
        agent: flags.agent,
        archive: flags.archive ?? "",
        force: flags.force,
        json: flags.json,
        ...(io.env === undefined ? {} : { env: io.env }),
        ...(io.out === undefined ? {} : { write: io.out }),
        ...(io.err === undefined ? {} : { fail: io.err }),
      })
    case "serve":
      return serveCommand(flags)
    default:
      return await runClientCommand(flags, io)
  }
}

async function main(argv: string[]): Promise<number> {
  let flags: Flags
  try {
    flags = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`ctrl: ${errorMessage(error)}\n\n${USAGE}`)
    return 2
  }
  return runCommand(flags)
}

async function updateCommand(flags: Flags): Promise<number> {
  const status = await checkForUpdate()
  if (!flags.yes) {
    process.stdout.write(flags.json ? `${JSON.stringify(status, null, 2)}\n` : formatUpdateStatus(status))
    return status.error !== undefined && status.latest === null ? 1 : 0
  }
  if (!status.installed) {
    process.stderr.write("ctrl: this checkout is not an installed release; run scripts/install.sh first\n")
    return 1
  }
  if (!status.updateAvailable || status.latest === null) {
    process.stdout.write(flags.json ? `${JSON.stringify(status, null, 2)}\n` : `ctrl ${status.current} is current\n`)
    return 0
  }
  try {
    const applied = await applyUpdate()
    process.stdout.write(
      flags.json
        ? `${JSON.stringify(applied, null, 2)}\n`
        : `updated ${applied.from} -> ${applied.to}${applied.restarted ? "" : ` (service was not restarted; set ${SERVICE_RESTART_ENV} to a command that restarts it)`}\n`,
    )
    return 0
  } catch (error) {
    process.stderr.write(`ctrl: ${errorMessage(error)}\n`)
    return 1
  }
}

function formatUpdateStatus(status: Awaited<ReturnType<typeof checkForUpdate>>): string {
  const lines = [`ctrl ${status.current}`]
  if (status.error !== undefined && status.latest === null) lines.push(`update check failed: ${status.error}`)
  else if (status.updateAvailable && status.latest !== null) lines.push(`update available: ${status.latest} (ctrl update --yes)`)
  else lines.push("up to date")
  if (!status.installed) lines.push("not an installed release; panel install and ctrl update --yes stay off")
  return `${lines.join("\n")}\n`
}

function rootOf(flags: Flags): string {

  return resolveRoot(flags.root)
}

function listCommand(flags: Flags): number {
  const root = rootOf(flags)
  const agents = listAgents(root)
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ root, agents }, null, 2)}\n`)
    return 0
  }
  if (agents.length === 0) {
    process.stdout.write(`no agents in ${root}/agents\n`)
    return 0
  }
  const width = Math.max(...agents.map((agent) => agent.name.length))
  for (const agent of agents) {
    process.stdout.write(
      `${agent.name.padEnd(width)}  ${agent.createdAt}  ${String(agent.events).padStart(4)} events  last ${agent.lastActivity}\n`,
    )
  }
  return 0
}

function newCommand(flags: Flags): number {
  const name = flags.name ?? ""
  try {
    const root = rootOf(flags)
    const created = newAgent({
      root,
      name,
      cwd: defaultWorkspace(flags),
      model: resolveModel(flags),
    })
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ name: created.name, home: created.home, model: created.meta.model, createdAt: created.meta.createdAt }, null, 2)}\n`,
      )
      return 0
    }
    process.stdout.write(
      `created agent ${created.name}\n` +
        `  directory: ${created.home}\n` +
        `  model: ${created.meta.model}\n` +
        `  log: ${logPath(created.home)}\n` +
        `start it with: ctrl --agent ${created.name}${flags.root !== undefined ? ` --root ${flags.root}` : ""}\n`,
    )
    return 0
  } catch (error) {
    return report(error)
  }
}

function removeCommand(flags: Flags): number {
  const name = flags.name ?? ""
  try {
    const root = rootOf(flags)
    const removed = removeAgent({ root, name, purge: flags.purge })
    process.stdout.write(
      removed.purged
        ? `purged agent ${removed.name} (${removed.from})\n`
        : `archived agent ${removed.name}\n  ${removed.from}\n  → ${removed.to}\n`,
    )
    return 0
  } catch (error) {
    return report(error)
  }
}

function resolveModel(flags: Flags): string {
  return flags.model?.trim() || process.env.PI_DURABLE_MODEL?.trim() || DEFAULT_MODEL
}

function defaultWorkspace(flags: Flags): string {
  return flags.workspace ?? process.cwd()
}

function report(error: unknown): number {
  process.stderr.write(`ctrl: ${errorMessage(error)}\n`)
  if (error instanceof AgentError) return error.kind === "invalid-name" ? 2 : 1
  return 1
}

export const DEFAULT_RESTART_TIMEOUT_MS = 10_000

interface RestartOptions {
  exit?: (code: number) => void
  log?: (line: string) => void
  timeoutMs?: number
}

export function createGracefulRestart(close: () => Promise<void>, opts: RestartOptions = {}): () => void {
  const exit = opts.exit ?? ((code: number) => process.exit(code))
  const log = opts.log ?? ((line: string) => process.stdout.write(line))
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS
  let started = false
  return () => {
    if (started) return
    started = true
    log("\nctrl: self-edit restart — closing\n")
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs)
    })
    const closing = close().then(
      () => "closed" as const,
      (error: unknown) => {
        log(`ctrl: close failed during restart: ${errorMessage(error)} — exiting anyway\n`)
        return "closed" as const
      },
    )
    void Promise.race([closing, deadline]).then((outcome) => {
      if (timer !== undefined) clearTimeout(timer)
      if (outcome === "timeout") log(`ctrl: close did not finish within ${timeoutMs}ms — exiting anyway\n`)
      exit(0)
    })
  }
}

interface SignalShutdownOptions {
  exit?: (code: number) => void
  log?: (line: string) => void
  fail?: (line: string) => void
}

export function createSignalShutdown(
  close: () => Promise<void>,
  opts: SignalShutdownOptions = {},
): (signal: string) => void {
  const exit = opts.exit ?? ((code: number) => process.exit(code))
  const log = opts.log ?? ((line: string) => process.stdout.write(line))
  const fail = opts.fail ?? ((line: string) => process.stderr.write(line))
  return (signal: string) => {
    log(`\nctrl: ${signal} — closing\n`)
    void close().then(
      () => exit(0),
      (error: unknown) => {
        fail(`ctrl: close failed during ${signal}: ${errorMessage(error)} — exiting anyway\n`)
        exit(0)
      },
    )
  }
}

export function serveServerConfig(flags: Flags, root: string, workspace: string, restart: () => void): ServerConfig {
  const effectiveHost = flags.host?.trim() || (process.env.CTRL_HOST ?? "").trim() || DEFAULT_HOST
  return {
    root,
    agent: flags.agent,
    port: flags.port,
    requireAuth: !isLoopbackHost(effectiveHost),
    ...(flags.host !== undefined ? { host: flags.host } : {}),
    workspace,
    ...(flags.jobTimeoutMinutes !== undefined ? { jobTimeoutMinutes: flags.jobTimeoutMinutes } : {}),
    ...(flags.stallMinutes !== undefined ? { stallMinutes: flags.stallMinutes } : {}),
    ...(flags.heartbeatMinutes !== undefined ? { heartbeatIdleMinutes: flags.heartbeatMinutes } : {}),
    ...(flags.heartbeatBudget !== undefined ? { heartbeatBudget: flags.heartbeatBudget } : {}),
    ...(flags.heartbeatMax !== undefined ? { heartbeatMaxPerDay: flags.heartbeatMax } : {}),
    ...(flags.model !== undefined ? { model: flags.model } : {}),
    ...(flags.reasoningEffort !== undefined ? { reasoningEffort: flags.reasoningEffort } : {}),
    selfEdit: { restart },
  }
}

const DEFAULT_LOCK_WAIT_MS = 10_000

const LOCK_RETRY_INTERVAL_MS = 250

function lockWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CTRL_LOCK_WAIT_MS?.trim()
  if (raw === undefined || raw === "") return DEFAULT_LOCK_WAIT_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_LOCK_WAIT_MS
}

class LockWaitInterrupted extends Error {
  readonly signal: string

  constructor(signal: string) {
    super(`interrupted by ${signal} while waiting for the agent home`)
    this.name = "LockWaitInterrupted"
    this.signal = signal
  }
}

interface LockWaitOptions {
  waitMs: number
  intervalMs?: number
  log?: (line: string) => void
  sleep?: (ms: number) => Promise<void>
  interrupted?: () => string | undefined
}

async function startAwaitingLock<T>(start: () => Promise<T>, opts: LockWaitOptions): Promise<T> {
  const intervalMs = Math.max(1, opts.intervalMs ?? LOCK_RETRY_INTERVAL_MS)
  const log = opts.log ?? ((line: string) => process.stderr.write(line))
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = Date.now() + Math.max(0, opts.waitMs)
  let announced = false
  for (;;) {
    const signal = opts.interrupted?.()
    if (signal !== undefined) throw new LockWaitInterrupted(signal)
    try {
      return await start()
    } catch (error) {
      if (!(error instanceof AgentBusyError)) throw error
      const left = deadline - Date.now()
      if (left <= 0) throw error
      const holder = `${error.owner} (pid ${error.pid}, started ${error.startedAt || "unknown"})`
      const seconds = Math.ceil(left / 1000)
      log(
        announced
          ? `ctrl: still waiting for ${error.home} — ${holder} holds it (${seconds}s left)\n`
          : `ctrl: another writer holds ${error.home}: ${holder} — waiting up to ${seconds}s for it to exit\n`,
      )
      announced = true
      await sleep(Math.min(intervalMs, left))
    }
  }
}

async function startServerAwaitingLock(start: () => Promise<RunningServer>): Promise<RunningServer> {
  const signalled: { value?: string } = {}
  const onSigint = () => {
    signalled.value = "SIGINT"
  }
  const onSigterm = () => {
    signalled.value = "SIGTERM"
  }
  process.on("SIGINT", onSigint)
  process.on("SIGTERM", onSigterm)
  try {
    const running = await startAwaitingLock(start, { waitMs: lockWaitMs(), interrupted: () => signalled.value })
    if (signalled.value !== undefined) {
      await running.close()
      throw new LockWaitInterrupted(signalled.value)
    }
    return running
  } finally {
    process.off("SIGINT", onSigint)
    process.off("SIGTERM", onSigterm)
  }
}

async function serveCommand(flags: Flags): Promise<number> {
  let root: string
  try {
    root = rootOf(flags)

    agentHome(root, flags.agent)
  } catch (error) {
    return report(error)
  }

  const workspace = flags.workspace ?? process.cwd()
  const port = flags.port ?? DEFAULT_PORT

  let running
  const restartClose: { close?: () => Promise<void> } = {}
  const restart = createGracefulRestart(() => restartClose.close?.() ?? Promise.resolve())
  try {
    running = await startServerAwaitingLock(() => startServer(serveServerConfig(flags, root, workspace, restart)))
  } catch (error) {
    if (error instanceof LockWaitInterrupted) {
      process.stderr.write(`ctrl: ${error.signal} — stopped waiting for ${agentHome(root, flags.agent)}\n`)
      return 0
    }
    if (error instanceof AgentError) return report(error)
    if (error instanceof AgentBusyError) return report(error)
    if (isPortInUse(error)) {
      process.stderr.write(
        `ctrl: port ${port} is already in use — another ctrl is probably running (try --port ${port + 1})\n`,
      )
      return 1
    }
    process.stderr.write(`ctrl: failed to start: ${errorMessage(error)}\n`)
    return 1
  }

  restartClose.close = () => running.close()

  const loopLag = loopLagEnabled(process.env)
    ? startLoopLagMonitor({ tasks: () => describeRunningTasks({ turns: running.ctx.turns }, LOG_ID) })
    : undefined
  if (loopLag !== undefined) running.server.once("close", () => loopLag.stop())

  const summary = listAgents(root).find((agent) => agent.name === running.ctx.agent)
  const model = running.ctx.defaultModel
  process.stdout.write(
    `ctrl ${version()} listening on ${running.url}\n` +
      `  agent: ${running.ctx.agent} (log ${summary?.events ?? 0} events)\n` +
      `  workspace: ${workspace}\n` +
      `  model: ${model}\n` +
      `  job timeout: ${running.ctx.jobTimeoutMinutes > 0 ? `${running.ctx.jobTimeoutMinutes}m (swept every ${Math.round(DEFAULT_SWEEP_INTERVAL_MS / 1000)}s)` : "none"}\n` +
      `  stall guard: ${running.ctx.jobs.stallMinutes > 0 ? `${running.ctx.jobs.stallMinutes}m without new output (swept every ${Math.round(DEFAULT_SWEEP_INTERVAL_MS / 1000)}s)` : "off"}\n` +
      `  heartbeat: ${heartbeatLine(running.ctx.heartbeat)}\n` +
      authLine(running.ctx.auth) +
      formatServeDataLines(running.ctx.root, process.env) +
      `  directory: ${running.ctx.agentHome}\n`,
  )

  const shutdown = createSignalShutdown(() => running.close())
  process.once("SIGINT", () => shutdown("SIGINT"))
  process.once("SIGTERM", () => shutdown("SIGTERM"))

  await new Promise<void>((resolve) => running.server.once("close", resolve))
  return 0
}

export function loopLagEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.CTRL_LOOP_LAG ?? "").trim().toLowerCase()
  return value !== "0" && value !== "false" && value !== "off"
}

function heartbeatLine(heartbeat: Heartbeat): string {
  if (heartbeat.idleMinutes <= 0 || heartbeat.maxPerDay <= 0) return "off"
  return `after ${heartbeat.idleMinutes}m idle, max ${heartbeat.maxPerDay}/day, ${heartbeat.dailyTokenBudget} tokens/day`
}

function authLine(auth: AuthManager | undefined): string {
  if (auth === undefined || !auth.required) return ""
  return (
    `  auth: required (this server is not on loopback) — pair a device with ctrl auth login\n` +
    `  token file: ${auth.tokenPath}\n`
  )
}

function isPortInUse(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EADDRINUSE"
}

const entry = process.argv[1]
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  const code = await main(process.argv.slice(2))
  process.exitCode = code
}
