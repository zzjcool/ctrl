import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const USAGE = [
  "focus dispatch rate baseline from the on-disk pi session JSONL logs (read-only)",
  "",
  "  node scripts/focus-dispatch-stats.mjs [options]",
  "",
  "  --home <dir>   agent home (default $CTRL_DATA_DIR/agents/$CTRL_AGENT, else ~/.ctrl/agents/main)",
  "  --since <iso>  only count sessions/files modified at or after this timestamp",
  "  --json         print the raw metrics as JSON",
  "  --help         print this text",
].join("\n")

function parseArgs(argv) {
  const opts = { home: undefined, since: undefined, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--json") {
      opts.json = true
      continue
    }
    if (arg === "--help" || arg === "-h") {
      opts.help = true
      continue
    }
    if (arg === "--home" || arg === "--since") {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`)
      opts[arg.slice(2)] = value
      index += 1
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  return opts
}

function defaultRoot() {
  for (const key of ["CTRL_DATA_DIR", "CTRL_ROOT", "CTRL_HOME"]) {
    const value = process.env[key]
    if (value !== undefined && value.trim() !== "") return value
  }
  return path.join(homedir(), ".ctrl")
}

function defaultHome() {
  const agent = process.env.CTRL_AGENT
  const name = agent !== undefined && agent !== "" ? agent : "main"
  return path.join(defaultRoot(), "agents", name)
}

function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined
}

function count(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}

function listJsonl(dir) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names.filter((name) => name.endsWith(".jsonl")).map((name) => path.join(dir, name))
}

function blocksOf(content) {
  if (typeof content === "string") return [{ type: "text", text: content }]
  if (!Array.isArray(content)) return []
  return content.map(asRecord).filter((block) => block !== undefined)
}

function emptyUsage() {
  return { prompt: 0, completion: 0, cached: 0, calls: 0 }
}

function addUsage(target, source) {
  target.prompt += source.prompt
  target.completion += source.completion
  target.cached += source.cached
  target.calls += source.calls
}

function scanSessionFile(file) {
  const result = {
    toolCalls: new Map(),
    dispatchBatches: [],
    usage: emptyUsage(),
    assistantMessages: 0,
  }
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return result
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry === null || typeof entry !== "object") continue
    if (entry.type !== "message") continue
    const message = asRecord(entry.message)
    if (message === undefined) continue
    const usage = asRecord(message.usage)
    if (usage !== undefined) {
      const prompt = count(usage.input)
      const completion = count(usage.output)
      const cached = count(usage.cacheRead)
      if (prompt > 0 || completion > 0 || cached > 0) {
        result.usage.prompt += prompt
        result.usage.completion += completion
        result.usage.cached += cached
        result.usage.calls += 1
      }
    }
    if (message.role !== "assistant") continue
    result.assistantMessages += 1
    for (const block of blocksOf(message.content)) {
      if (block.type !== "toolCall") continue
      const name = typeof block.name === "string" ? block.name.trim() : ""
      if (name === "") continue
      result.toolCalls.set(name, (result.toolCalls.get(name) ?? 0) + 1)
      if (name === "dispatch_workers") {
        const args = asRecord(block.arguments) ?? {}
        const tasks = Array.isArray(args.tasks) ? args.tasks : []
        result.dispatchBatches.push(tasks.length)
      }
    }
  }
  return result
}

function mergeInto(target, source) {
  for (const [name, hits] of source.toolCalls) target.toolCalls.set(name, (target.toolCalls.get(name) ?? 0) + hits)
  target.dispatchBatches.push(...source.dispatchBatches)
  addUsage(target.usage, source.usage)
  target.assistantMessages += source.assistantMessages
}

function freshAggregate() {
  return { toolCalls: new Map(), dispatchBatches: [], usage: emptyUsage(), assistantMessages: 0, files: 0 }
}

function mtimeOk(file, sinceMs) {
  if (sinceMs === undefined) return true
  try {
    return statSync(file).mtimeMs >= sinceMs
  } catch {
    return false
  }
}

function scanFocusSessions(home, sinceMs) {
  const root = path.join(home, "focus")
  let dirs
  try {
    dirs = readdirSync(root)
  } catch {
    return []
  }
  const sessions = []
  for (const name of dirs) {
    const files = listJsonl(path.join(root, name, "pi")).filter((file) => mtimeOk(file, sinceMs))
    if (files.length === 0) continue
    const session = freshAggregate()
    session.focusId = name
    session.files = files.length
    for (const file of files) mergeInto(session, scanSessionFile(file))
    sessions.push(session)
  }
  return sessions
}

function scanWorkerSessions(home, sinceMs) {
  const root = path.join(home, "jobs")
  let dirs
  try {
    dirs = readdirSync(root)
  } catch {
    return { all: freshAggregate(), focusOwned: freshAggregate(), jobs: 0 }
  }
  const all = freshAggregate()
  const focusOwned = freshAggregate()
  let jobs = 0
  for (const name of dirs) {
    const dir = path.join(root, name)
    const files = listJsonl(path.join(dir, "pi")).filter((file) => mtimeOk(file, sinceMs))
    if (files.length === 0) continue
    jobs += 1
    const session = freshAggregate()
    for (const file of files) mergeInto(session, scanSessionFile(file))
    mergeInto(all, session)
    const metaPath = path.join(dir, "meta.json")
    let ownsFocus = false
    if (existsSync(metaPath)) {
      try {
        const meta = asRecord(JSON.parse(readFileSync(metaPath, "utf8")))
        ownsFocus = meta !== undefined && typeof meta.focusId === "string" && meta.focusId !== ""
      } catch {
        ownsFocus = false
      }
    }
    if (ownsFocus) mergeInto(focusOwned, session)
  }
  return { all, focusOwned, jobs }
}

function toolTotal(session, name) {
  return session.toolCalls.get(name) ?? 0
}

function sumTool(sessions, names) {
  let total = 0
  for (const session of sessions) {
    for (const name of names) total += toolTotal(session, name)
  }
  return total
}

function tokenTotal(usage) {
  return usage.prompt + usage.completion
}

function ratio(part, whole) {
  if (whole <= 0) return "0.0%"
  return `${((part / whole) * 100).toFixed(1)}%`
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function buildMetrics(home, sinceMs) {
  const focusSessions = scanFocusSessions(home, sinceMs)
  const allFocus = freshAggregate()
  for (const session of focusSessions) mergeInto(allFocus, session)
  const dispatchNames = ["dispatch_subagent", "dispatch_workers"]
  const withAnyDispatch = focusSessions.filter((session) =>
    dispatchNames.some((name) => toolTotal(session, name) > 0),
  ).length
  const withBatch = focusSessions.filter((session) => toolTotal(session, "dispatch_workers") > 0).length
  const withWait = focusSessions.filter((session) => toolTotal(session, "subagent_wait") > 0).length
  const batches = allFocus.dispatchBatches.slice().sort((left, right) => left - right)
  const workers = scanWorkerSessions(home, sinceMs)
  const focusTokens = tokenTotal(allFocus.usage)
  const workerTokens = tokenTotal(workers.focusOwned.usage)
  const toolCallTotals = Object.fromEntries(
    [...allFocus.toolCalls.entries()].sort((left, right) => right[1] - left[1]),
  )
  return {
    home,
    since: sinceMs === undefined ? undefined : new Date(sinceMs).toISOString(),
    focus: {
      sessions: focusSessions.length,
      assistantMessages: allFocus.assistantMessages,
      withAnyDispatch,
      withAnyDispatchRatio: ratio(withAnyDispatch, focusSessions.length),
      withDispatchWorkers: withBatch,
      withSubagentWait: withWait,
      dispatchSubagentCalls: toolTotal(allFocus, "dispatch_subagent"),
      dispatchWorkersCalls: toolTotal(allFocus, "dispatch_workers"),
      dispatchWorkersBatches: batches.length,
      batchSizes: batches,
      batchAvg: batches.length === 0 ? 0 : batches.reduce((sum, value) => sum + value, 0) / batches.length,
      batchMax: batches.length === 0 ? 0 : batches[batches.length - 1],
      batchP50: percentile(batches, 50),
      ownToolCalls: {
        bash: toolTotal(allFocus, "bash"),
        edit: toolTotal(allFocus, "edit"),
        write: toolTotal(allFocus, "write"),
        read: toolTotal(allFocus, "read"),
        codemode: toolTotal(allFocus, "codemode"),
        subagentWait: toolTotal(allFocus, "subagent_wait"),
        subagentStatus: toolTotal(allFocus, "subagent_status"),
      },
      toolCalls: toolCallTotals,
      usage: allFocus.usage,
    },
    workers: {
      jobs: workers.jobs,
      focusOwnedUsage: workers.focusOwned.usage,
      allUsage: workers.all.usage,
      focusOwnedToolCalls: Object.fromEntries(workers.focusOwned.toolCalls.entries()),
    },
    tokens: {
      focusTotal: focusTokens,
      workerFocusOwnedTotal: workerTokens,
      workerAllTotal: tokenTotal(workers.all.usage),
      workerShare: ratio(workerTokens, focusTokens + workerTokens),
      focusShare: ratio(focusTokens, focusTokens + workerTokens),
    },
  }
}

function render(metrics) {
  const focus = metrics.focus
  const lines = []
  lines.push(`focus dispatch stats — ${metrics.home}${metrics.since === undefined ? "" : ` (since ${metrics.since})`}`)
  lines.push("")
  lines.push(`focus sessions: ${focus.sessions} (assistant messages: ${focus.assistantMessages})`)
  lines.push(
    `sessions that dispatched a worker: ${focus.withAnyDispatch}/${focus.sessions} = ${focus.withAnyDispatchRatio}`,
  )
  lines.push(
    `  dispatch_subagent calls: ${focus.dispatchSubagentCalls}; dispatch_workers calls: ${focus.dispatchWorkersCalls}; ` +
      `sessions with subagent_wait: ${focus.withSubagentWait}`,
  )
  lines.push(
    `dispatch_workers batches: ${focus.dispatchWorkersBatches}; sizes: [${focus.batchSizes.join(", ")}]; ` +
      `avg ${focus.batchAvg.toFixed(1)}, p50 ${focus.batchP50}, max ${focus.batchMax}`,
  )
  lines.push("")
  lines.push("focus's own tool calls:")
  for (const [name, hits] of Object.entries(focus.ownToolCalls)) lines.push(`  ${name}: ${hits}`)
  lines.push("")
  lines.push(
    `tokens: focus ${metrics.tokens.focusTotal} (${metrics.tokens.focusShare}) vs ` +
      `worker(focus-owned) ${metrics.tokens.workerFocusOwnedTotal} (${metrics.tokens.workerShare}); ` +
      `worker(all jobs) ${metrics.tokens.workerAllTotal}`,
  )
  lines.push(
    "  focus prompt/completion/cached: " +
      `${focus.usage.prompt}/${focus.usage.completion}/${focus.usage.cached} over ${focus.usage.calls} messages`,
  )
  const workerUsage = metrics.workers.focusOwnedUsage
  lines.push(
    "  worker(focus-owned) prompt/completion/cached: " +
      `${workerUsage.prompt}/${workerUsage.completion}/${workerUsage.cached} over ${workerUsage.calls} messages`,
  )
  lines.push(`  worker jobs scanned: ${metrics.workers.jobs}`)
  return lines.join("\n")
}

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  process.stdout.write(`${USAGE}\n`)
  process.exit(0)
}
const home = path.resolve(opts.home ?? defaultHome())
let sinceMs
if (opts.since !== undefined) {
  const parsed = Date.parse(opts.since)
  if (!Number.isFinite(parsed)) throw new Error(`--since is not a valid timestamp: ${opts.since}`)
  sinceMs = parsed
}
const metrics = buildMetrics(home, sinceMs)
process.stdout.write(`${opts.json ? JSON.stringify(metrics, null, 2) : render(metrics)}\n`)
