import { InlineCodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode"
import type {
  CodemodeDeclaredGlobal,
  CodemodeDeclaredTool,
  CodemodeHostCall,
  CodemodeOutcome,
  CodemodeOutputItem,
  CodemodeResult,
  CodemodeRun,
  CodemodeStoreWrites,
  CodemodeWasmModule,
} from "@earendil-works/pi-codemode"
import { ARG_CHECK_PREFIX } from "../engine/arg-check.ts"
import { DEFAULT_SCRIPT_CALLABLE_TOOLS, executeTool, isScriptCallable, toolExposure } from "../engine/tools.ts"
import type { JsonSchema, NestedCallRecord, ToolContext, ToolResult, ToolSpec } from "../engine/types.ts"
import { errorMessage } from "../shared/strings.ts"

export const CODEMODE_TOOL_NAMES = DEFAULT_SCRIPT_CALLABLE_TOOLS

const CODEMODE_TOOL_NAME = "codemode"

export const CODEMODE_SCRIPT_TIMEOUT_MS = 60_000

const CODEMODE_MAX_WARNINGS = 6

const CODEMODE_MAX_TOOL_CALLS = 200

export const CODEMODE_MAX_CONCURRENT_CALLS = 8

const CODEMODE_MAX_REPORTED_FAILURES = 6

const CODEMODE_MAX_OUTPUT_CHARS = 1_048_576

const CODEMODE_MAX_OUTPUT_ITEMS = 10_000

const CODEMODE_MIN_SCRIPT_TIMEOUT_MS = 1_000

const CODEMODE_SEARCH_LIMIT = 8

const CODEMODE_GLOBALS: CodemodeDeclaredGlobal[] = [
  { name: "searchTools", spread: true },
  { name: "describeTool", spread: true },
]

const CODEMODE_ERROR_CHARS = 200

type CodemodeMode = "on" | "only"

const CODEMODE_NOTE =
  "Codemode: tools.{name}(args) runs this tool inside a codemode snippet and resolves to its text output."

const CODEMODE_INTERRUPT_POLLS_PER_SECOND = 20_000

export const CODEMODE_CPU_CAP_MS = 10_000

const TIMEOUT_GRACE_MS = 10_000

const MIN_INTERRUPT_BUDGET = 1_000

const TOOL_SUMMARY_CHARS = 140

const DESCRIPTION_HEAD =
  "Run one JavaScript snippet that calls this turn's read-only tools, and get back only what the snippet prints. " +
  "Use it when answering needs more than one lookup: read several files in a single shot, filter or count search hits, " +
  "or join a few files and text() the summary. " +
  "Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls. " +
  "For a single file, call the read tool directly; for a shell command, a test run or an edit, dispatch a worker. " +
  "Inside the snippet: tools.<name>(args) runs a read-only tool and resolves to its text output; " +
  "text(value) adds a line to the answer, console.* comes back too, and a returned value comes back when nothing was printed. " +
  "The snippet's inputs are the read-only tools listed below, plus text(), console.* and a top-level return. " +
  "Intermediate tool results never reach you; only the snippet's own output does." +
  " ALL_TOOLS lists every callable tool; await searchTools(query, { limit }) ranks them and await describeTool(name) returns one tool's schema." +
  " store(key, value) and load(key) carry small JSON between the snippets of this agent." +
  " An optional first line // @options: {\"max_output_tokens\": N, \"timeout_ms\": N} bounds the answer and the deadline."

let wasmCache: Promise<CodemodeWasmModule> | undefined

export function codemodeWasm(): Promise<CodemodeWasmModule> {
  if (wasmCache !== undefined) return wasmCache
  const pending: Promise<CodemodeWasmModule> = loadQuickJSWasm().catch((error: unknown) => {
    if (wasmCache === pending) wasmCache = undefined
    throw error
  })
  wasmCache = pending
  return pending
}

export function scriptCallableTools(tools: ToolSpec[]): ToolSpec[] {
  return tools.filter(isScriptCallable)
}

export function applyCodemodeMode(tools: ToolSpec[], mode: CodemodeMode): ToolSpec[] {
  return tools.map((tool) => {
    if (!isScriptCallable(tool)) return tool
    if (mode === "only") return { ...tool, exposure: "codemode" }
    return { ...tool, description: `${tool.description}\n\n${CODEMODE_NOTE.replace("{name}", tool.name)}` }
  })
}

interface CreateCodemodeToolOptions {
  tools: ToolSpec[]
  timeoutMs?: number
  store?: Map<string, unknown>
}

export function createCodemodeTool(opts: CreateCodemodeToolOptions): ToolSpec {
  const callable = scriptCallableTools(opts.tools)
  const timeoutMs = positiveInteger(opts.timeoutMs, CODEMODE_SCRIPT_TIMEOUT_MS)
  const store = opts.store ?? new Map<string, unknown>()
  return {
    name: CODEMODE_TOOL_NAME,
    timeoutMs: timeoutMs + TIMEOUT_GRACE_MS,
    truncateMode: "head-tail",
    description: renderCodemodeDescription(callable),
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "Async JavaScript function body. Read-only tools are on tools.<name>(args); text() adds to the answer; " +
            "top-level await works; the snippet's inputs are the tools listed below, plus ALL_TOOLS, searchTools, describeTool, store and load. " +
            "An optional first line // @options: {\"max_output_tokens\": N, \"timeout_ms\": N} bounds the answer and the deadline; " +
            `timeout_ms must be an integer ${CODEMODE_MIN_SCRIPT_TIMEOUT_MS}–${CODEMODE_SCRIPT_TIMEOUT_MS} (default ${CODEMODE_SCRIPT_TIMEOUT_MS}) and max_output_tokens an integer ${Math.ceil(1_000 / 4)}–${Math.floor(Math.min(8_000, CODEMODE_MAX_OUTPUT_CHARS) / 4)} (4 chars per token); out-of-range or non-integer values are rejected with a fix hint, never clamped.`,
        },
      },
      required: ["code"],
      additionalProperties: false,
    } satisfies JsonSchema,
    async execute(args, ctx) {
      const code = typeof args.code === "string" ? args.code : ""
      if (code.trim() === "") return { ok: false, output: "codemode requires a code string" }
      let options: SnippetOptions
      try {
        options = parseSnippetOptions(code, timeoutMs, ctx.maxOutputChars)
      } catch (error) {
        return { ok: false, output: errorMessage(error) }
      }
      const refused = refusedToolNames(options.code, callable)
      if (refused.length > 0) {
        return { ok: false, output: refusedToolOutput(refused, callable.map((tool) => tool.name)) }
      }
      return runSnippet({ ...options, callable, ctx, store })
    },
  }
}

function renderCodemodeDescription(callable: ToolSpec[]): string {
  const listed = callable.filter((tool) => toolExposure(tool) !== "deferred")
  const deferred = callable.length - listed.length
  const tail = deferred === 0 ? "" : `\n${deferred} more tool(s) are callable but unlisted: read ALL_TOOLS for their names.`
  if (listed.length === 0) {
    return `${DESCRIPTION_HEAD} No read-only tool is wired into this turn right now, so only text() and console output come back.${tail}`
  }
  const lines = listed.map((tool) => `- tools.${tool.name}(${argumentNames(tool)}): ${summarize(tool.description)}`)
  return `${DESCRIPTION_HEAD}\nRead-only tools available to the snippet:\n${lines.join("\n")}${tail}`
}

function argumentNames(tool: ToolSpec): string {
  const properties = tool.parameters.properties
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) return "args"
  const keys = Object.keys(properties as Record<string, unknown>)
  return keys.length === 0 ? "args" : keys.join(", ")
}

function summarize(description: string): string {
  const oneLine = description.replace(/\s+/g, " ").trim()
  if (oneLine.length <= TOOL_SUMMARY_CHARS) return oneLine
  return `${oneLine.slice(0, TOOL_SUMMARY_CHARS).trimEnd()}...`
}

interface SnippetOptions {
  code: string
  timeoutMs: number
  maxOutputChars: number
}

interface RunSnippetOptions extends SnippetOptions {
  callable: ToolSpec[]
  ctx: ToolContext
  store: Map<string, unknown>
}

function parseSnippetOptions(code: string, timeoutMs: number, maxOutputChars: number): SnippetOptions {
  const marker = "// @options:"
  const first = code.split("\n", 1)[0] ?? ""
  if (!first.includes(marker)) {
    if (misplacedMarker(code, marker)) throw new Error(`the ${marker} line must be the first line of the snippet`)
    return { code, timeoutMs, maxOutputChars }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(first.slice(first.indexOf(marker) + marker.length))
  } catch {
    throw new Error(`the ${marker} line must hold one JSON object`)
  }
  const record = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  const ceiling = Math.min(maxOutputChars, CODEMODE_MAX_OUTPUT_CHARS)
  const minTokens = Math.ceil(1_000 / 4)
  const maxTokens = Math.floor(ceiling / 4)
  const requestedTimeout = record.timeout_ms
  if (requestedTimeout !== undefined) {
    if (
      typeof requestedTimeout !== "number" ||
      !Number.isFinite(requestedTimeout) ||
      !Number.isInteger(requestedTimeout) ||
      requestedTimeout < CODEMODE_MIN_SCRIPT_TIMEOUT_MS ||
      requestedTimeout > timeoutMs
    ) {
      throw new Error(
        `// @options timeout_ms 当前 ${JSON.stringify(requestedTimeout)}，必须是 ${CODEMODE_MIN_SCRIPT_TIMEOUT_MS}–${timeoutMs} 之间的整数毫秒` +
          `（got ${JSON.stringify(requestedTimeout)}, range ${CODEMODE_MIN_SCRIPT_TIMEOUT_MS}–${timeoutMs}）；` +
          `请改成范围内的整数（默认 ${timeoutMs}，例如 5000）`,
      )
    }
  }
  const requestedTokens = record.max_output_tokens
  if (requestedTokens !== undefined) {
    if (
      typeof requestedTokens !== "number" ||
      !Number.isFinite(requestedTokens) ||
      !Number.isInteger(requestedTokens) ||
      requestedTokens < minTokens ||
      requestedTokens > maxTokens
    ) {
      throw new Error(
        `// @options max_output_tokens 当前 ${JSON.stringify(requestedTokens)}，必须是 ${minTokens}–${maxTokens} 之间的整数` +
          `（got ${JSON.stringify(requestedTokens)}, range ${minTokens}–${maxTokens}）；` +
          `每 token 按 4 字符计，输出上限 ${ceiling} 字符；请改成范围内的整数（例如 ${minTokens}）`,
      )
    }
  }
  return {
    code,
    timeoutMs: requestedTimeout === undefined ? timeoutMs : requestedTimeout,
    maxOutputChars: requestedTokens === undefined ? ceiling : requestedTokens * 4,
  }
}

function misplacedMarker(code: string, marker: string): boolean {
  return code.split("\n").slice(1).some((line) => line.trimStart().startsWith(marker))
}

const TOOL_REFERENCE = /\btools\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g

const REGEX_PREFIX_CHARS = new Set(["", "(", "[", "{", ",", ";", ":", "=", "!", "?", "+", "-", "*", "/", "%", "&", "|", "^", "~", "<", ">"])

function maskedCode(code: string): string {
  const out: string[] = []
  let last = ""
  let index = 0
  while (index < code.length) {
    const char = code[index]
    const next = code[index + 1]
    if (char === "/" && next === "/") {
      while (index < code.length && code[index] !== "\n") {
        out.push(" ")
        index += 1
      }
      continue
    }
    if (char === "/" && next === "*") {
      out.push(" ", " ")
      index += 2
      while (index < code.length && !(code[index] === "*" && code[index + 1] === "/")) {
        out.push(code[index] === "\n" ? "\n" : " ")
        index += 1
      }
      if (index < code.length) {
        out.push(" ", " ")
        index += 2
      }
      continue
    }
    if (char === "'" || char === '"' || char === "`") {
      out.push(" ")
      index += 1
      while (index < code.length) {
        const current = code[index]
        if (current === "\\") {
          out.push(" ", " ")
          index += 2
          continue
        }
        out.push(current === "\n" ? "\n" : " ")
        index += 1
        if (current === char) break
      }
      last = "value"
      continue
    }
    if (char === "/" && REGEX_PREFIX_CHARS.has(last)) {
      const end = regexLiteralEnd(code, index)
      if (end !== -1) {
        out.push(" ".repeat(end - index))
        index = end
        last = "value"
        continue
      }
    }
    out.push(char)
    if (char.trim() !== "") last = char
    index += 1
  }
  return out.join("")
}

function regexLiteralEnd(code: string, start: number): number {
  let index = start + 1
  let inClass = false
  while (index < code.length) {
    const char = code[index]
    if (char === "\n") return -1
    if (char === "\\") {
      index += 2
      continue
    }
    if (char === "[") inClass = true
    else if (char === "]") inClass = false
    else if (char === "/" && !inClass) {
      index += 1
      while (index < code.length && /[A-Za-z]/.test(code[index])) index += 1
      return index
    }
    index += 1
  }
  return -1
}

function namedToolCalls(code: string): string[] {
  const names = new Set<string>()
  for (const match of maskedCode(code).matchAll(TOOL_REFERENCE)) names.add(match[1])
  return [...names]
}

function refusedToolNames(code: string, callable: ToolSpec[]): string[] {
  const allowed = new Set(callable.map((tool) => tool.name))
  return namedToolCalls(code).filter((name) => !allowed.has(name))
}

function refusedToolOutput(names: string[], allowed: string[]): string {
  const subject = names.length === 1 ? "is" : "are"
  const listed = allowed.length === 0 ? "the read-only tools of this turn (none are wired right now)" : `the read-only tools: ${allowed.join(", ")}`
  return `${names.join(", ")} ${subject} not available to codemode, so the snippet was not started; a snippet may only call ${listed}`
}

async function runSnippet(opts: RunSnippetOptions): Promise<ToolResult> {
  const { callable, ctx, timeoutMs, store } = opts
  const abort = new AbortController()
  ctx.setCleanup?.(() => abort.abort())
  let sandbox: InlineCodemodeSandbox | undefined
  try {
    sandbox = new InlineCodemodeSandbox({
      wasm: await codemodeWasm(),
      interruptBudget: interruptBudget(timeoutMs),
    })
    const nestedContext: ToolContext = {
      cwd: ctx.cwd,
      allowBash: ctx.allowBash,
      timeoutMs: Math.min(ctx.timeoutMs, timeoutMs),
      maxOutputChars: ctx.maxOutputChars,
      ...(ctx.remember === undefined ? {} : { remember: ctx.remember }),
    }
    let seq = 0
    let overflow = false
    const warnings: string[] = []
    const records: NestedCallRecord[] = []
    const pending = new Set<Promise<void>>()
    const limit = createLimiter(CODEMODE_MAX_CONCURRENT_CALLS)
    const run: CodemodeRun = sandbox.start(opts.code, {
      startedAt: Date.now(),
      seed: 1,
      tools: callable.map(declareTool),
      globals: CODEMODE_GLOBALS,
      store: Object.fromEntries(store),
      timeoutMs,
      signal: abort.signal,
      onCall(call: CodemodeHostCall) {
        seq += 1
        if (seq > CODEMODE_MAX_TOOL_CALLS) {
          overflow = true
          abort.abort()
          return
        }
        const work = limit(() =>
          call.target === "global"
            ? answerGlobal(run, seq, call, callable)
            : answer(run, seq, call, callable, nestedContext, warnings, records),
        )
        const tracked: Promise<void> = work.then(
          () => {
            pending.delete(tracked)
          },
          () => {
            pending.delete(tracked)
          },
        )
        pending.add(tracked)
      },
    })
    const result = await run.result
    await Promise.allSettled([...pending])
    if (result.ok) applyStoreWrites(store, result.storeWrites)
    return renderResult(result, overflow, warnings, records, opts.maxOutputChars)
  } finally {
    await sandbox?.close().catch(() => {})
  }
}

function createLimiter(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: Array<() => void> = []
  const release = (): void => {
    active -= 1
    const resume = waiting.shift()
    if (resume !== undefined) resume()
  }
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    active += 1
    try {
      return await work()
    } finally {
      release()
    }
  }
}

async function answer(
  run: CodemodeRun,
  seq: number,
  call: CodemodeHostCall,
  callable: ToolSpec[],
  ctx: ToolContext,
  warnings: string[],
  records: NestedCallRecord[],
): Promise<void> {
  let outcome: CodemodeOutcome
  try {
    outcome = await callOutcome(call, callable, ctx, warnings)
  } catch (error) {
    outcome = { ok: false, message: errorMessage(error) }
  }
  records.push({ name: call.name, ok: outcome.ok, ...(outcome.ok ? {} : { message: outcome.message }) })
  try {
    run.deliver(seq, Date.now(), call.id, outcome)
  } catch {
    return
  }
}

function applyStoreWrites(store: Map<string, unknown>, writes: CodemodeStoreWrites): void {
  for (const [key, value] of Object.entries(writes.set)) store.set(key, value)
  for (const key of writes.delete) store.delete(key)
}

async function answerGlobal(run: CodemodeRun, seq: number, call: CodemodeHostCall, callable: ToolSpec[]): Promise<void> {
  const outcome = globalOutcome(call, callable)
  try {
    run.deliver(seq, Date.now(), call.id, outcome)
  } catch {
    return
  }
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function globalOutcome(call: CodemodeHostCall, callable: ToolSpec[]): CodemodeOutcome {
  const args = Array.isArray(call.args) ? call.args : [call.args]
  if (call.name === "searchTools") {
    const query = typeof args[0] === "string" ? args[0] : ""
    const options = args[1] !== null && typeof args[1] === "object" ? (args[1] as Record<string, unknown>) : {}
    return { ok: true, value: searchCallable(callable, query, numberOf(options.limit) ?? CODEMODE_SEARCH_LIMIT) }
  }
  if (call.name === "describeTool") {
    const name = typeof args[0] === "string" ? args[0] : ""
    const tool = callable.find((candidate) => candidate.name === name)
    return { ok: true, value: tool === undefined ? null : { name: tool.name, description: tool.description, parameters: tool.parameters } }
  }
  return { ok: false, message: `${call.name} is not a codemode global` }
}

function searchCallable(callable: ToolSpec[], query: string, limit: number): Array<{ name: string; description: string }> {
  const tokens = query.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token !== "")
  return callable
    .map((tool) => {
      const name = tool.name.toLowerCase()
      const body = `${name} ${tool.description.toLowerCase()}`
      let score = 0
      for (const token of tokens) {
        if (name.includes(token)) score += 3
        else if (body.includes(token)) score += 1
      }
      return { tool, score }
    })
    .filter((entry) => entry.score > 0 || tokens.length === 0)
    .sort((left, right) => right.score - left.score || left.tool.name.localeCompare(right.tool.name))
    .slice(0, Math.max(1, Math.floor(limit)))
    .map((entry) => ({ name: entry.tool.name, description: entry.tool.description }))
}

async function callOutcome(
  call: CodemodeHostCall,
  callable: ToolSpec[],
  ctx: ToolContext,
  warnings: string[],
): Promise<CodemodeOutcome> {
  const tool = callable.find((candidate) => candidate.name === call.name)
  if (tool === undefined) {
    const known = callable.map((candidate) => candidate.name).join(", ")
    return { ok: false, message: `${call.name} is not available to codemode${known === "" ? "" : ` (only ${known})`}` }
  }
  const args = call.args
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const result = await executeTool(tool, args as Record<string, unknown>, ctx)
    for (const warning of result.warnings ?? []) warnings.push(warning)
    return result.ok ? { ok: true, value: result.output } : { ok: false, message: result.output }
  }
  return { ok: false, message: `${call.name} takes one object argument` }
}

function declareTool(tool: ToolSpec): CodemodeDeclaredTool {
  return { name: tool.name, description: tool.description }
}

function renderResult(
  result: CodemodeResult,
  overflow: boolean,
  warnings: string[] = [],
  records: NestedCallRecord[] = [],
  maxOutputChars: number = CODEMODE_MAX_OUTPUT_CHARS,
): ToolResult {
  if (result.output.length > CODEMODE_MAX_OUTPUT_ITEMS) {
    return {
      ok: false,
      output: `the snippet produced ${result.output.length} output items, over the ${CODEMODE_MAX_OUTPUT_ITEMS} cap; print less`,
    }
  }
  const printed = renderOutput(result.output)
  const trailer = [callsTrailer(records), warningsTrailer(warnings)].filter((part) => part !== "").join("\n\n")
  if (result.ok) {
    const body = shapeOutput(printed !== "" ? printed : renderValue(result.value), maxOutputChars)
    return {
      ok: true,
      output: trailer === "" ? body : `${body}\n\n${trailer}`,
      ...(records.length === 0 ? {} : { nested: records }),
    }
  }
  const reason = overflow
    ? `the snippet was stopped after more than ${CODEMODE_MAX_TOOL_CALLS} tool calls`
    : `the snippet ${failureLabel(result)}: ${result.error.message}`
  const body = shapeOutput(printed === "" ? reason : `${reason}\noutput before it stopped:\n${printed}`, maxOutputChars)
  return {
    ok: false,
    output: trailer === "" ? body : `${body}\n\n${trailer}`,
    ...(records.length === 0 ? {} : { nested: records }),
  }
}

function callsTrailer(records: NestedCallRecord[]): string {
  const failed = records.filter((record) => !record.ok)
  if (failed.length === 0) return ""
  const head = `[codemode] ${failed.length} of ${records.length} nested tool call${records.length === 1 ? "" : "s"} failed`
  const lines = failed
    .slice(0, CODEMODE_MAX_REPORTED_FAILURES)
    .map((record) => `- ${record.name}: ${clip(record.message ?? "failed", CODEMODE_ERROR_CHARS)}`)
  const hidden = failed.length - lines.length
  if (hidden > 0) lines.push(`- and ${hidden} more`)
  return `${head}\n${lines.join("\n")}`
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function warningsTrailer(warnings: string[]): string {
  const argumentChecks = warnings.filter((warning) => warning.startsWith(ARG_CHECK_PREFIX))
  const truncated = warnings.filter((warning) => !warning.startsWith(ARG_CHECK_PREFIX))
  const blocks = [truncationTrailer(truncated), argumentTrailer(argumentChecks)].filter((block) => block !== "")
  return blocks.join("\n\n")
}

function truncationTrailer(warnings: string[]): string {
  if (warnings.length === 0) return ""
  const lines = warnings.slice(0, CODEMODE_MAX_WARNINGS).map((warning) => `- ${warning}`)
  const hidden = warnings.length - lines.length
  if (hidden > 0) lines.push(`- and ${hidden} more`)
  return (
    `[codemode] ${warnings.length} tool result${warnings.length === 1 ? " was" : "s were"} truncated, so anything above may rest on partial data:\n` +
    lines.join("\n")
  )
}

function argumentTrailer(warnings: string[]): string {
  if (warnings.length === 0) return ""
  const lines = warnings.slice(0, CODEMODE_MAX_WARNINGS).map((warning) => `- ${warning}`)
  const hidden = warnings.length - lines.length
  if (hidden > 0) lines.push(`- and ${hidden} more`)
  return (
    `[codemode] ${warnings.length} argument problem${warnings.length === 1 ? "" : "s"} in nested tool calls:\n` +
    lines.join("\n")
  )
}

function shapeOutput(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.ceil(max / 2)
  const tail = max - head
  return `${text.slice(0, head)}\n…(${text.length - max} chars omitted; print less or keep it in store())\n${text.slice(text.length - tail)}`
}

function failureLabel(result: CodemodeResult): string {
  if (result.ok) return "failed"
  if (result.error.kind === "timeout") return "timed out"
  if (result.error.kind === "aborted") return "was stopped"
  if (result.error.kind === "sandbox") return "failed in the sandbox"
  return "threw"
}

function renderOutput(output: CodemodeOutputItem[]): string {
  const parts: string[] = []
  for (const item of output) {
    if (item.type === "text") {
      parts.push(item.text)
      continue
    }
    parts.push(`[image output omitted: ${item.mimeType}; the view_image tool can look at a file on disk]`)
  }
  return parts.join("\n").trimEnd()
}

function renderValue(value: unknown): string {
  if (value === undefined) return "the snippet produced no output"
  try {
    return JSON.stringify(value) ?? "the snippet produced no output"
  } catch {
    return String(value)
  }
}

function interruptBudget(timeoutMs: number): number {
  const cpuMs = Math.min(timeoutMs, CODEMODE_CPU_CAP_MS)
  const budget = Math.ceil((cpuMs / 1000) * CODEMODE_INTERRUPT_POLLS_PER_SECOND)
  return Math.max(MIN_INTERRUPT_BUDGET, budget)
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}
