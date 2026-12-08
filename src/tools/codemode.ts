import { InlineCodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode"
import type {
  CodemodeDeclaredTool,
  CodemodeHostCall,
  CodemodeOutcome,
  CodemodeOutputItem,
  CodemodeResult,
  CodemodeRun,
  CodemodeWasmModule,
} from "@earendil-works/pi-codemode"
import { DEFAULT_SCRIPT_CALLABLE_TOOLS, executeTool, isScriptCallable, toolExposure } from "../engine/tools.ts"
import type { JsonSchema, NestedCallRecord, ToolContext, ToolResult, ToolSpec } from "../engine/types.ts"

export const CODEMODE_TOOL_NAMES = DEFAULT_SCRIPT_CALLABLE_TOOLS

export const CODEMODE_TOOL_NAME = "codemode"

export const CODEMODE_SCRIPT_TIMEOUT_MS = 60_000

export const CODEMODE_MAX_WARNINGS = 6

export const CODEMODE_MAX_TOOL_CALLS = 200

export const CODEMODE_MAX_CONCURRENT_CALLS = 8

export const CODEMODE_MAX_REPORTED_FAILURES = 6

export const CODEMODE_ERROR_CHARS = 200

export type CodemodeMode = "on" | "only"

const CODEMODE_NOTE =
  "Codemode: tools.{name}(args) runs this tool inside a codemode snippet and resolves to its text output."

export const CODEMODE_INTERRUPT_POLLS_PER_SECOND = 20_000

export const CODEMODE_CPU_CAP_MS = 10_000

const TIMEOUT_GRACE_MS = 10_000

const MIN_INTERRUPT_BUDGET = 1_000

const TOOL_SUMMARY_CHARS = 140

const DESCRIPTION_HEAD =
  "Run one JavaScript snippet that calls this turn's read-only tools, and get back only what the snippet prints. " +
  "Use it when answering needs more than one lookup: read several files in a single shot, filter or count search hits, " +
  "or join a few files and text() the summary. " +
  "For a single file, call the read tool directly; for a shell command, a test run or an edit, delegate a worker. " +
  "Inside the snippet: tools.<name>(args) runs a read-only tool and resolves to its text output; " +
  "text(value) adds a line to the answer, console.* comes back too, and a returned value comes back when nothing was printed. " +
  "The snippet's inputs are the read-only tools listed below, plus text(), console.* and a top-level return. " +
  "Intermediate tool results never reach you; only the snippet's own output does."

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

export interface CreateCodemodeToolOptions {
  tools: ToolSpec[]
  timeoutMs?: number
}

export function createCodemodeTool(opts: CreateCodemodeToolOptions): ToolSpec {
  const callable = scriptCallableTools(opts.tools)
  const timeoutMs = positiveInteger(opts.timeoutMs, CODEMODE_SCRIPT_TIMEOUT_MS)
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
            "top-level await works; the snippet's inputs are the tools listed below.",
        },
      },
      required: ["code"],
      additionalProperties: false,
    } satisfies JsonSchema,
    async execute(args, ctx) {
      const code = typeof args.code === "string" ? args.code : ""
      if (code.trim() === "") return { ok: false, output: "codemode requires a code string" }
      return runSnippet({ code, callable, ctx, timeoutMs })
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

interface RunSnippetOptions {
  code: string
  callable: ToolSpec[]
  ctx: ToolContext
  timeoutMs: number
}

async function runSnippet(opts: RunSnippetOptions): Promise<ToolResult> {
  const { callable, ctx, timeoutMs } = opts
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
      timeoutMs,
      signal: abort.signal,
      onCall(call: CodemodeHostCall) {
        seq += 1
        if (seq > CODEMODE_MAX_TOOL_CALLS) {
          overflow = true
          abort.abort()
          return
        }
        const work = limit(() => answer(run, seq, call, callable, nestedContext, warnings, records))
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
    return renderResult(result, overflow, warnings, records)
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
    outcome = { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  records.push({ name: call.name, ok: outcome.ok, ...(outcome.ok ? {} : { message: outcome.message }) })
  try {
    run.deliver(seq, Date.now(), call.id, outcome)
  } catch {
    return
  }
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
): ToolResult {
  const printed = renderOutput(result.output)
  const trailer = [callsTrailer(records), warningsTrailer(warnings)].filter((part) => part !== "").join("\n\n")
  if (result.ok) {
    const body = printed !== "" ? printed : renderValue(result.value)
    return {
      ok: true,
      output: trailer === "" ? body : `${body}\n\n${trailer}`,
      ...(records.length === 0 ? {} : { nested: records }),
    }
  }
  const reason = overflow
    ? `the snippet was stopped after more than ${CODEMODE_MAX_TOOL_CALLS} tool calls`
    : `the snippet ${failureLabel(result)}: ${result.error.message}`
  const body = printed === "" ? reason : `${reason}\noutput before it stopped:\n${printed}`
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
  if (warnings.length === 0) return ""
  const lines = warnings.slice(0, CODEMODE_MAX_WARNINGS).map((warning) => `- ${warning}`)
  const hidden = warnings.length - lines.length
  if (hidden > 0) lines.push(`- and ${hidden} more`)
  return (
    `[codemode] ${warnings.length} tool result${warnings.length === 1 ? " was" : "s were"} truncated, so anything above may rest on partial data:\n` +
    lines.join("\n")
  )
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
