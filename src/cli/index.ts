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
import {
  DEFAULT_HEARTBEAT_IDLE_MINUTES,
  DEFAULT_HEARTBEAT_MAX_PER_DAY,
  DEFAULT_HEARTBEAT_TOKEN_BUDGET,
} from "../server/heartbeat.ts"
import type { Heartbeat } from "../server/heartbeat.ts"
import { describeRunningTasks, startLoopLagMonitor } from "../server/loop-lag.ts"
import { runCompactionCommand } from "./compaction.ts"
import type { AuthManager } from "../server/auth.ts"
import { isLoopbackHost } from "../server/auth.ts"
import { renderQr } from "../server/qr.ts"
import {
  DEFAULT_HOST,
  DEFAULT_MAX_STEPS,
  DEFAULT_MODEL,
  DEFAULT_PORT,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_SWEEP_INTERVAL_MS,
  startServer,
} from "../server/server.ts"
import type { ServerConfig } from "../server/server.ts"
import { DEFAULT_JOB_TIMEOUT_MINUTES, DEFAULT_MAX_WORKERS, DEFAULT_PI_BIN, DEFAULT_PI_PROVIDER, DEFAULT_STALL_MINUTES } from "../jobs/runner.ts"
import { applyUpdate, checkForUpdate } from "../release/update.ts"
import { settingSpec } from "../settings/registry.ts"
import { REASONING_EFFORT_VALUES } from "../engine/llm.ts"

export type Mode = "serve" | "agent-list" | "agent-new" | "agent-rm" | "update" | "compaction" | "help" | "version"

export interface Flags {
  mode: Mode

  name?: string
  port: number
  host?: string
  workspace?: string
  root?: string
  agent: string

  piBin: string

  piProvider: string

  maxWorkers?: number

  jobTimeoutMinutes?: number

  stallMinutes?: number
  maxSteps: number

  heartbeatMinutes?: number

  heartbeatBudget?: number

  heartbeatMax?: number

  model?: string
  reasoningEffort?: string

  json: boolean

  purge: boolean

  force: boolean

  yes: boolean
}

const AGENT_SUBCOMMANDS = ["list", "new", "rm"] as const

export const USAGE = `ctrl — one named agent, one log, one workspace.

Usage:
  ctrl [serve] [options]
  ctrl agent list [--root <dir>] [--json]
  ctrl agent new <name> [--model <id>] [--root <dir>] [--json]
  ctrl agent rm <name> [--root <dir>] [--purge]
  ctrl compaction [--force] [--json] [--agent <name>] [--root <dir>]
  ctrl update [--yes] [--json]

Serve options:
  --agent <name>     the agent to serve (default ${DEFAULT_AGENT}); its directory
                     is created on first start
  --root <dir>       where agents live (default $CTRL_ROOT or ~/.ctrl)
  --workspace <dir>  directory the agent works in (default: current directory)
  --pi-bin <path>    the pi binary a worker is spawned as (default ${DEFAULT_PI_BIN})
  --pi-provider <p>  provider a worker passes to pi (default: whatever pi is
                     configured to use)
  --max-workers <n>  how many workers may run at once when the settings page
                     has no value yet (default ${DEFAULT_MAX_WORKERS}; settings win)
  --job-timeout <m>  kill a worker that has run longer than m minutes, and report it
                     (default ${DEFAULT_JOB_TIMEOUT_MINUTES}; 0 = no limit; settings win)
  --stall-minutes <m>
                     kill a worker that wrote nothing to its log for m minutes
                     (default ${DEFAULT_STALL_MINUTES}; 0 = off; settings win)
  --max-steps <n>    tool-loop budget per turn (default ${DEFAULT_MAX_STEPS})
  --heartbeat <m>    wake on its own after m idle minutes to look at focus and
                     pending proposals (default ${DEFAULT_HEARTBEAT_IDLE_MINUTES}; 0 = off; settings win)
  --heartbeat-budget <tokens>
                     tokens a day the heartbeat may spend before it goes quiet
                     (default ${DEFAULT_HEARTBEAT_TOKEN_BUDGET}; settings win)
  --heartbeat-max <n>
                     heartbeats per day at most (default ${DEFAULT_HEARTBEAT_MAX_PER_DAY}; 0 = no cap;
                     settings win)
  --model <id>       model for a brand-new log (default workbuddy/deepseek-v4.1-flash,
                     or $PI_DURABLE_MODEL); afterwards the log decides
  --reasoning-effort <level>
                     thinking budget: ${REASONING_EFFORT_VALUES.join("|")}
                     (default ${DEFAULT_REASONING_EFFORT})
  --port <n>         port to listen on (default ${DEFAULT_PORT})
  --host <addr>      address to bind (default $CTRL_HOST, else ${DEFAULT_HOST})
  --help             show this message
  --version          show the version

Agent commands:
  list               every agent under <root>/agents
  new <name>         create <root>/agents/<name>/ and its empty log
  rm <name>          move the directory to <root>/trash/<name>-<stamp>/
                     (--purge deletes it for real)

Compaction command:
  compaction         run one memory compaction pass now, in this process, against
                     the agent's memory database — the same pass the server's
                     background loop runs once the library holds raw memories and
                     the agent has been idle. --force skips the idle gate and the
                     failure backoff; --json prints the run summary as JSON.
`

export class UsageError extends Error {}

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
    "--pi-bin": ({ take }) => {
      flags.piBin = word(take(), "--pi-bin")
    },
    "--pi-provider": ({ take, inline }) => {
      flags.piProvider = inline !== undefined ? inline.trim() : take().trim()
    },
    "--max-workers": ({ take }) => {
      flags.maxWorkers = bounded(take(), "--max-workers", "maxWorkers")
    },
    "--job-timeout": ({ take }) => {
      flags.jobTimeoutMinutes = bounded(take(), "--job-timeout", "jobTimeoutMinutes")
    },
    "--stall-minutes": ({ take }) => {
      flags.stallMinutes = bounded(take(), "--stall-minutes", "stallMinutes")
    },
    "--max-steps": ({ take }) => {
      flags.maxSteps = integer(take(), "--max-steps", 1, 200)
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
  }
}

function flagOptions(flags: Flags): Record<string, () => void> {
  return {
    "--json": () => {
      flags.json = true
    },
    "--purge": () => {
      flags.purge = true
    },
    "--force": () => {
      flags.force = true
    },
    "--yes": () => {
      flags.yes = true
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

export function parseArgs(argv: string[]): Flags {
  const flags: Flags = {
    mode: "serve",
    port: DEFAULT_PORT,
    agent: DEFAULT_AGENT,
    piBin: DEFAULT_PI_BIN,
    piProvider: DEFAULT_PI_PROVIDER,
    maxSteps: DEFAULT_MAX_STEPS,
    json: false,
    purge: false,
    yes: false,
    force: false,
  }
  const rest = [...argv]

  const first = rest[0]
  if (first === "agent") {
    rest.shift()
    const sub = rest.shift()
    if (sub === undefined) throw new UsageError(`agent needs a subcommand: ${AGENT_SUBCOMMANDS.join(", ")}`)
    if (!(AGENT_SUBCOMMANDS as readonly string[]).includes(sub)) throw new UsageError(`unknown agent subcommand: ${sub}`)
    flags.mode = `agent-${sub}` as Mode
  } else if (first === "update" || first === "compaction") {
    rest.shift()
    flags.mode = first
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
  if (positional.length > 0) throw new UsageError(`unexpected argument: ${positional[0]}`)
  if (flags.purge) throw new UsageError("--purge is only for agent rm")
  if (flags.yes && flags.mode !== "update") throw new UsageError("--yes is only for update")
  if (flags.force && flags.mode !== "compaction") throw new UsageError("--force is only for ctrl compaction")
}

function agentNameFlag(label: string, raw: string): string {
  const trimmed = word(raw, label)
  if (!isAgentName(trimmed)) {
    throw new UsageError(`${label} must match ${/^[a-z0-9][a-z0-9_-]{0,31}$/.source}, got "${raw}"`)
  }
  return trimmed
}

function word(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (trimmed === "") throw new UsageError(`${label} must not be empty`)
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

async function main(argv: string[]): Promise<number> {
  let flags: Flags
  try {
    flags = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`ctrl: ${errorMessage(error)}\n\n${USAGE}`)
    return 2
  }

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
      return await runCompactionCommand({ root: flags.root, agent: flags.agent, force: flags.force, json: flags.json })
    case "serve":
      return serveCommand(flags)
  }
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
        : `updated ${applied.from} -> ${applied.to}${applied.restarted ? "" : " (service was not restarted)"}\n`,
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

export interface RestartOptions {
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

export interface SignalShutdownOptions {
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
    piBin: flags.piBin,
    piProvider: flags.piProvider,
    ...(flags.maxWorkers !== undefined ? { maxWorkers: flags.maxWorkers } : {}),
    ...(flags.jobTimeoutMinutes !== undefined ? { jobTimeoutMinutes: flags.jobTimeoutMinutes } : {}),
    ...(flags.stallMinutes !== undefined ? { stallMinutes: flags.stallMinutes } : {}),
    maxSteps: flags.maxSteps,
    ...(flags.heartbeatMinutes !== undefined ? { heartbeatIdleMinutes: flags.heartbeatMinutes } : {}),
    ...(flags.heartbeatBudget !== undefined ? { heartbeatBudget: flags.heartbeatBudget } : {}),
    ...(flags.heartbeatMax !== undefined ? { heartbeatMaxPerDay: flags.heartbeatMax } : {}),
    ...(flags.model !== undefined ? { model: flags.model } : {}),
    ...(flags.reasoningEffort !== undefined ? { reasoningEffort: flags.reasoningEffort } : {}),
    selfEdit: { restart },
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

  let running
  const restartClose: { close?: () => Promise<void> } = {}
  const restart = createGracefulRestart(() => restartClose.close?.() ?? Promise.resolve())
  try {
    running = await startServer(serveServerConfig(flags, root, workspace, restart))
  } catch (error) {
    if (error instanceof AgentError) return report(error)
    if (isPortInUse(error)) {
      process.stderr.write(
        `ctrl: port ${flags.port} is already in use — another ctrl is probably running (try --port ${flags.port + 1})\n`,
      )
      return 1
    }
    process.stderr.write(`ctrl: failed to start: ${errorMessage(error)}\n`)
    return 1
  }

  restartClose.close = () => running.close()

  if (process.env.CTRL_LOOP_LAG === "1") {
    startLoopLagMonitor({ tasks: () => describeRunningTasks({ turns: running.ctx.turns }, LOG_ID) })
  }

  const summary = listAgents(root).find((agent) => agent.name === running.ctx.agent)
  const model = running.ctx.defaultModel
  process.stdout.write(
    `ctrl ${version()} listening on ${running.url}\n` +
      `  agent: ${running.ctx.agent} (log ${summary?.events ?? 0} events)\n` +
      `  workspace: ${workspace}\n` +
      `  model: ${model}\n` +
      `  pi bin: ${running.ctx.jobs.piBin} (provider ${running.ctx.jobs.piProvider || "default"})\n` +
      `  max workers: ${running.ctx.jobs.maxWorkers}\n` +
      `  job timeout: ${running.ctx.jobTimeoutMinutes > 0 ? `${running.ctx.jobTimeoutMinutes}m (swept every ${Math.round(DEFAULT_SWEEP_INTERVAL_MS / 1000)}s)` : "none"}\n` +
      `  stall guard: ${running.ctx.jobs.stallMinutes > 0 ? `${running.ctx.jobs.stallMinutes}m without new output (swept every ${Math.round(DEFAULT_SWEEP_INTERVAL_MS / 1000)}s)` : "off"}\n` +
      `  heartbeat: ${heartbeatLine(running.ctx.heartbeat)}\n` +
      authLine(running.ctx.auth, running.url) +
      `  directory: ${running.ctx.agentHome}\n`,
  )

  const shutdown = createSignalShutdown(() => running.close())
  process.once("SIGINT", () => shutdown("SIGINT"))
  process.once("SIGTERM", () => shutdown("SIGTERM"))

  await new Promise<void>((resolve) => running.server.once("close", resolve))
  return 0
}

function heartbeatLine(heartbeat: Heartbeat): string {
  if (heartbeat.idleMinutes <= 0 || heartbeat.maxPerDay <= 0) return "off"
  return `after ${heartbeat.idleMinutes}m idle, max ${heartbeat.maxPerDay}/day, ${heartbeat.dailyTokenBudget} tokens/day`
}

export function authLine(auth: AuthManager | undefined, base: string): string {
  if (auth === undefined || !auth.required) return ""
  const pair = auth.pairUrl(base)
  const qr = renderQr(pair)
    .map((line) => `  ${line}`)
    .join("\n")
  return (
    `  auth: required (this server is not on loopback) — pair a phone with this one-time link, valid 15m:\n` +
    `    ${pair}\n` +
    `  token file: ${auth.tokenPath}\n` +
    `${qr}\n`
  )
}

function isPortInUse(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EADDRINUSE"
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const entry = process.argv[1]
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  const code = await main(process.argv.slice(2))
  process.exitCode = code
}
