import { spawn } from "node:child_process"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import type {
  LlmToolSpec,
  MemoryKind,
  ToolContext,
  ToolResult,
  ToolSpec,
  TruncateMode,
} from "./types.ts"
import { hasAssertionEvidence, isCountClaim } from "../memory/claims.ts"
import { errorMessage } from "../shared/strings.ts"
import { ARG_CHECK_PREFIX, checkArgs } from "./arg-check.ts"
import { recordArgCheck } from "./arg-check-stats.ts"

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_OUTPUT_CHARS = 8_000
const READ_FILE_MAX_CHARS = 20_000
const HEAD_TAIL_HEAD_SHARE = 0.35

export const STOPPED_TOOL_OUTPUT = "stopped by the user before the tool finished"

const STOPPED = Symbol("stopped")

export interface BuildToolsOptions {
  allowBash?: boolean
}

function schema(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false }
}

const CORE_MEMORY_TOOL = {
  remember: "remember",
} as const

export const CORE_MEMORY_TOOL_NAMES: readonly string[] = [CORE_MEMORY_TOOL.remember]

const tools: ToolSpec[] = [
  {
    name: CORE_MEMORY_TOOL.remember,
    description:
      "Write a durable memory to long-term memory. Pick kind deliberately: fact for stable facts about the user, " +
      "the codebase or the environment; preference for how the user wants you to work; event for something that " +
      "happened at a point in time; skill for reusable how-to knowledge (a command, a workflow, a recipe); " +
      "lesson for experience to do differently next time — a mistake you made, a pitfall you hit, what went " +
      "wrong and what to do instead. Prefer lesson over skill whenever the text is about avoiding a repeat.",
    parameters: schema({
      kind: {
        type: "string",
        enum: ["fact", "preference", "decision", "event", "skill", "lesson"],
        description:
          "fact | preference | event | skill | lesson. Use lesson for lessons learned: what went wrong, pitfalls, " +
          "and how to do it better next time. Use skill only for reusable procedures with no failure story.",
      },
      text: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      salience: {
        type: "number",
        description:
          "How much this matters long-term, 0 to 1. 0.9-1.0 for identity, " +
          "hard constraints and standing preferences the user expects you to " +
          "always honour; 0.6-0.8 for durable project context; 0.3-0.5 for " +
          "useful-but-routine facts; 0.1-0.2 for transient or one-off details.",
      },
    }, ["kind", "text"]),
    async execute(args, ctx) {
      if (!ctx.remember) return { ok: false, output: "memory unavailable" }
      const kind = args.kind as MemoryKind
      const text = args.text
      if (!isMemoryKind(kind) || typeof text !== "string") {
        return { ok: false, output: "remember requires a valid kind and text" }
      }
      if (text.trim() === "") {
        return { ok: false, output: "remember requires text that says something; an empty memory is not stored" }
      }
      if (isCountClaim(text) && !hasAssertionEvidence(text)) {
        return {
          ok: false,
          output:
            'a count is a claim: quote the assertion as tests/unit/foo.test.ts:79 "断言原文", ' +
            "or write 未核实 and say where the evidence would be.",
        }
      }
      const tags = stringArray(args.tags)

      const rawSalience = typeof args.salience === "number" && Number.isFinite(args.salience) ? args.salience : undefined
      const salience = rawSalience === undefined ? undefined : Math.min(1, Math.max(0, rawSalience))
      const entry = ctx.remember({
        kind,
        text,
        ...(tags ? { tags } : {}),
        ...(salience !== undefined ? { salience } : {}),
      })
      return { ok: true, output: JSON.stringify(entry) }
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file (at most 20000 characters).",
    parameters: schema({ path: { type: "string" } }, ["path"]),
    async execute(args, ctx) {
      if (typeof args.path !== "string") return { ok: false, output: "read_file requires a path" }
      const content = await readFile(resolvePath(args.path, ctx.cwd), "utf8")
      return { ok: true, output: content.slice(0, READ_FILE_MAX_CHARS) }
    },
  },
  {
    name: "write_file",
    description: "Write UTF-8 text to a file, creating parent directories as needed.",
    parameters: schema({ path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
    async execute(args, ctx) {
      if (typeof args.path !== "string" || typeof args.content !== "string") {
        return { ok: false, output: "write_file requires path and content strings" }
      }
      const target = resolvePath(args.path, ctx.cwd)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, args.content, "utf8")
      return { ok: true, output: `Wrote ${args.content.length} characters to ${target}` }
    },
  },
  {
    name: "list_dir",
    description: "List entries in a directory (one level only).",
    parameters: schema({ path: { type: "string" } }, ["path"]),
    async execute(args, ctx) {
      if (typeof args.path !== "string") return { ok: false, output: "list_dir requires a path" }
      const target = resolvePath(args.path, ctx.cwd)
      const entries = await readdir(target, { withFileTypes: true })
      const lines = entries.map((entry) => `${entry.isDirectory() ? "[dir] " : "[file] "}${entry.name}`)
      return { ok: true, output: lines.join("\n") }
    },
  },
  {
    name: "bash",
    description: "Run a shell command in the session working directory.",
    parameters: schema({ command: { type: "string" } }, ["command"]),
    hidden: true,
    async execute(args, ctx) {
      if (!ctx.allowBash) return { ok: false, output: "bash is disabled" }
      if (typeof args.command !== "string") return { ok: false, output: "bash requires a command string" }
      return runBash(args.command, ctx.cwd, ctx.timeoutMs, ctx)
    },
  },
]

export function buildTools(opts: BuildToolsOptions = {}): ToolSpec[] {
  return tools
    .filter((tool) => tool.name !== "bash" || opts.allowBash === true)
    .map((tool) => ({ ...tool, hidden: false }))
}

export const DEFAULT_SCRIPT_CALLABLE_TOOLS = ["read", "grep", "find", "ls", "read_file", "list_dir"]

export function toolExposure(tool: ToolSpec): "direct" | "codemode" | "deferred" {
  return tool.exposure ?? "direct"
}

export function isDeclaredToModel(tool: ToolSpec): boolean {
  return tool.hidden !== true && toolExposure(tool) === "direct"
}

export function isScriptCallable(tool: ToolSpec): boolean {
  if (tool.hidden === true) return false
  const exposure = toolExposure(tool)
  if (exposure === "codemode" || exposure === "deferred") return true
  if (tool.scriptCallable !== undefined) return tool.scriptCallable
  return DEFAULT_SCRIPT_CALLABLE_TOOLS.includes(tool.name)
}

export function toLlmTools(toolSpecs: ToolSpec[]): LlmToolSpec[] {
  return toolSpecs.filter(isDeclaredToModel).map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }))
}

export function toolTextForModel(result: ToolResult): string {
  const warnings = result.warnings ?? []
  if (warnings.length === 0) return result.output
  return `${result.output}\n\n${warnings.map((warning) => `warning: ${warning}`).join("\n")}`
}

export async function executeTool(
  spec: ToolSpec,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const fallbackTimeoutMs = positiveInteger(ctx.timeoutMs, DEFAULT_TIMEOUT_MS)
  const timeoutMs = positiveInteger(spec.timeoutMs, fallbackTimeoutMs)
  const maxOutputChars = positiveInteger(spec.maxOutputChars ?? ctx.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS)
  const argIssues = checkArgs(spec.parameters, args)
  recordArgCheck(spec.name, argIssues)
  const argWarnings = argIssues.map((issue) => `${ARG_CHECK_PREFIX}${issue.message}`)
  const stoppedResult = (): ToolResult => ({
    ok: false,
    output: STOPPED_TOOL_OUTPUT,
    ...(argWarnings.length === 0 ? {} : { warnings: argWarnings }),
  })
  const signal = ctx.signal
  if (signal?.aborted === true) return stoppedResult()
  let timer: ReturnType<typeof setTimeout> | undefined

  let cleanup: (() => void) | undefined
  let detach: (() => void) | undefined
  const registration = { setCleanup: (fn: () => void) => { cleanup = fn } }
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        cleanup?.()
        reject(new Error(`tool timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    })
    const work = spec.execute(args, { ...ctx, ...registration })
    const stop = stopOnAbort(signal, () => cleanup?.(), (fn) => { detach = fn })
    const result = await Promise.race([work, timeout, stop])
    const limited = truncate(result.output, maxOutputChars, spec.truncateMode)
    const warnings = [...argWarnings, ...(result.warnings ?? [])]
    if (limited !== result.output) {
      warnings.push(`${spec.name} output was cut to ${maxOutputChars} chars (it was ${result.output.length})`)
    }
    return {
      ok: result.ok,
      output: limited,
      ...(warnings.length === 0 ? {} : { warnings }),
      ...(result.nested === undefined ? {} : { nested: result.nested }),
    }
  } catch (error) {
    if (error === STOPPED) return stoppedResult()
    const message = errorMessage(error)
    return {
      ok: false,
      output: truncate(message, maxOutputChars),
      ...(argWarnings.length === 0 ? {} : { warnings: argWarnings }),
    }
  } finally {
    if (timer) clearTimeout(timer)
    detach?.()
    cleanup?.()
  }
}

function stopOnAbort(
  signal: AbortSignal | undefined,
  kill: () => void,
  register: (detach: () => void) => void,
): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal === undefined) return
    if (signal.aborted) {
      kill()
      reject(STOPPED)
      return
    }
    const onAbort = (): void => {
      kill()
      reject(STOPPED)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    register(() => signal.removeEventListener("abort", onAbort))
  })
}

function runBash(command: string, cwd: string, timeoutMs: number, ctx?: ToolContext): Promise<ToolResult> {
  return new Promise((resolve) => {

    const child = spawn("bash", ["-lc", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    let settled = false

    let exited = false
    const killTree = () => {
      if (exited) return
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
      } catch {
        try {
          child.kill("SIGKILL")
        } catch {

        }
      }
    }

    ctx?.setCleanup?.(killTree)
    const timer = setTimeout(() => {
      killTree()
      finish({ ok: false, output: `bash timed out after ${timeoutMs}ms${output ? `\n${output}` : ""}` })
    }, timeoutMs)
    const append = (chunk: Buffer) => { output += chunk.toString("utf8") }
    child.stdout.on("data", append)
    child.stderr.on("data", append)
    child.on("error", (error) => { exited = true; finish({ ok: false, output: error.message }) })
    child.on("close", (code) => {
      exited = true
      finish({ ok: code === 0, output: output || (code === 0 ? "" : `bash exited with code ${code}`) })
    })

    function finish(result: ToolResult) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
  })
}

function resolvePath(filePath: string, cwd: string): string {
  return path.resolve(cwd, filePath)
}

export function truncate(output: string, maxChars: number, mode: TruncateMode = "head"): string {
  if (output.length <= maxChars) return output
  if (mode === "tail") {
    const removed = output.length - maxChars
    return `... [truncated ${removed} chars]\n${output.slice(-maxChars)}`
  }
  if (mode === "head-tail") {
    const headChars = Math.max(1, Math.floor(maxChars * HEAD_TAIL_HEAD_SHARE))
    const tailChars = Math.max(1, maxChars - headChars)
    const removed = output.length - headChars - tailChars
    return `${output.slice(0, headChars)}\n... [truncated ${removed} chars] ...\n${output.slice(-tailChars)}`
  }
  const removed = output.length - maxChars
  return `${output.slice(0, maxChars)}... [truncated ${removed} chars]`
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function isMemoryKind(value: unknown): value is MemoryKind {
  return (
    value === "fact" ||
    value === "preference" ||
    value === "decision" ||
    value === "event" ||
    value === "skill" ||
    value === "lesson"
  )
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined
}
