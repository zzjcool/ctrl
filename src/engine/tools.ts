import { spawn } from "node:child_process"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import type {
  LlmToolSpec,
  ToolContext,
  ToolResult,
  ToolSpec,
  TruncateMode,
} from "./types.ts"
import { errorMessage } from "../shared/strings.ts"
import { charLimit, limitExceededMessage } from "../shared/limits.ts"
import {
  parseRememberBatchArgs,
  REMEMBER_TOOL_DESCRIPTION,
  REMEMBER_TOOL_PARAMETERS,
} from "../memory/remember-tool.ts"
import { ARG_CHECK_PREFIX, checkArgs } from "./arg-check.ts"
import { recordArgCheck } from "./arg-check-stats.ts"

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_OUTPUT_CHARS = 8_000
const READ_FILE_MAX_CHARS = 20_000
const HEAD_TAIL_HEAD_SHARE = 0.35
const FILE_PATH_MAX_CHARS = 4_096
const FILE_PATH_LIMIT = charLimit(FILE_PATH_MAX_CHARS)
const FILE_PATH_MAX_HARD = FILE_PATH_LIMIT.hard
const BASH_COMMAND_MAX_CHARS = 4_096
const BASH_COMMAND_LIMIT = charLimit(BASH_COMMAND_MAX_CHARS)
const BASH_COMMAND_MAX_HARD = BASH_COMMAND_LIMIT.hard

export const STOPPED_TOOL_OUTPUT = "stopped by the user before the tool finished"

const STOPPED = Symbol("stopped")

export interface BuildToolsOptions {
  allowBash?: boolean
}

function schema(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false }
}

function filePathProblem(tool: string, raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return `${tool}: path 必须是字符串（got ${typeof raw}）；请传文件路径（如 src/focus/tool-limits.ts）`
  }
  if (raw.trim() === "") return `${tool}: path 不能为空；请传文件路径（如 src/focus/tool-limits.ts）`
  if (raw.length > FILE_PATH_MAX_HARD) {
    return limitExceededMessage({
      prefix: `${tool}: `,
      label: "path",
      current: raw.length,
      spec: FILE_PATH_LIMIT,
      kind: "char",
      fix:
        `请缩短 path 到 ≤${FILE_PATH_MAX_CHARS} 字符（容错上限 ${FILE_PATH_MAX_HARD} 字符；` +
        "如 src/focus/tool-limits.ts；可改用相对路径）",
    })
  }
  return undefined
}

const CORE_MEMORY_TOOL = {
  remember: "remember",
} as const

export const CORE_MEMORY_TOOL_NAMES: readonly string[] = [CORE_MEMORY_TOOL.remember]

const tools: ToolSpec[] = [
  {
    name: CORE_MEMORY_TOOL.remember,
    description: REMEMBER_TOOL_DESCRIPTION,
    parameters: REMEMBER_TOOL_PARAMETERS,
    async execute(args, ctx) {
      const remember = ctx.remember
      if (!remember) return { ok: false, output: "memory unavailable" }
      const parsed = parseRememberBatchArgs(args)
      if (!parsed.ok) return { ok: false, output: parsed.output }
      if (parsed.single) {
        return { ok: true, output: JSON.stringify(remember(parsed.inputs[0] as Parameters<typeof remember>[0])) }
      }
      const entries = parsed.inputs.map((input) => remember(input))
      return { ok: true, output: JSON.stringify({ count: entries.length, entries }) }
    },
  },
  {
    name: "read_file",
    description:
      `Read a UTF-8 text file. path is required (1–4096 characters, relative to cwd or absolute); output is capped at ${READ_FILE_MAX_CHARS} characters, and a longer file is cut with a warning (never silently).`,
    parameters: schema({ path: { type: "string", description: `File path to read; required non-empty string (1–4096 chars); output capped at ${READ_FILE_MAX_CHARS} characters.` } }, ["path"]),
    async execute(args, ctx) {
      const problem = filePathProblem("read_file", args.path)
      if (problem !== undefined) return { ok: false, output: problem }
      const content = await readFile(resolvePath(args.path as string, ctx.cwd), "utf8")
      if (content.length <= READ_FILE_MAX_CHARS) return { ok: true, output: content }
      return {
        ok: true,
        output: content.slice(0, READ_FILE_MAX_CHARS),
        warnings: [`read_file output was cut to ${READ_FILE_MAX_CHARS} chars (it was ${content.length}); 请分段读取或在 codemode 里筛选后再输出`],
      }
    },
  },
  {
    name: "write_file",
    description:
      "Write UTF-8 text to a file, creating parent directories as needed. path and content are required strings; path must be non-empty (≤4096 chars), content may be empty. Oversized tool output is capped with a warning.",
    parameters: schema(
      {
        path: { type: "string", description: "Target file path; required non-empty string (≤4096 chars)." },
        content: { type: "string", description: "UTF-8 file content; required string, may be empty." },
      },
      ["path", "content"],
    ),
    async execute(args, ctx) {
      const problem = filePathProblem("write_file", args.path)
      if (problem !== undefined) return { ok: false, output: problem }
      if (typeof args.content !== "string") {
        return { ok: false, output: "write_file: content 必须是字符串（got non-string）；请传要写入的 UTF-8 文本，可为空字符串" }
      }
      const target = resolvePath(args.path as string, ctx.cwd)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, args.content, "utf8")
      return { ok: true, output: `Wrote ${args.content.length} characters to ${target}` }
    },
  },
  {
    name: "list_dir",
    description: "List entries in a directory (one level only). path is required (non-empty string ≤4096 chars).",
    parameters: schema({ path: { type: "string", description: "Directory path; required non-empty string (≤4096 chars)." } }, ["path"]),
    async execute(args, ctx) {
      const problem = filePathProblem("list_dir", args.path)
      if (problem !== undefined) return { ok: false, output: problem }
      const target = resolvePath(args.path as string, ctx.cwd)
      const entries = await readdir(target, { withFileTypes: true })
      const lines = entries.map((entry) => `${entry.isDirectory() ? "[dir] " : "[file] "}${entry.name}`)
      return { ok: true, output: lines.join("\n") }
    },
  },
  {
    name: "bash",
    description:
      `Run a shell command in the session working directory. command is required and must be a non-empty string (≤4096 chars); ` +
      `the harness timeout defaults to ${DEFAULT_TIMEOUT_MS}ms and output is capped at 8000 chars with a truncation warning; bash is disabled when allowBash is false.`,
    parameters: schema(
      { command: { type: "string", description: "Shell command to run; required non-empty string (≤4096 chars)." } },
      ["command"],
    ),
    hidden: true,
    async execute(args, ctx) {
      if (!ctx.allowBash) return { ok: false, output: "bash is disabled; 当前会话未允许 bash，请改用只读工具或派 worker" }
      if (typeof args.command !== "string" || args.command.trim() === "") {
        return {
          ok: false,
          output:
            `bash: command 必须是非空字符串且 ≤${BASH_COMMAND_MAX_CHARS} 字符（got ${typeof args.command === "string" ? `${args.command.length} chars` : typeof args.command}）；` +
            "请传如 \"npm test\" 的命令",
        }
      }
      if (args.command.length > BASH_COMMAND_MAX_HARD) {
        return {
          ok: false,
          output: limitExceededMessage({
            prefix: "bash: ",
            label: "command",
            current: args.command.length,
            spec: BASH_COMMAND_LIMIT,
            kind: "char",
            fix:
              `请缩短 command 到 ≤${BASH_COMMAND_MAX_CHARS} 字符（容错上限 ${BASH_COMMAND_MAX_HARD} 字符；` +
              "把长逻辑写进脚本文件后再运行，如 bash scripts/run.sh；示例 \"npm test\"）",
          }),
        }
      }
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

