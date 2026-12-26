import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent"
import { resolveTmpDir } from "../shared/data-dirs.ts"

export const BASH_RESULT_MAX_CHARS = 24_000
const BASH_RESULT_HEAD_CHARS = 9_600
const BASH_RESULT_OUTPUT_DIR = path.join(resolveTmpDir(), "ctrl-bash-output")

interface BashResultTruncationOptions {
  maxChars?: number
  headChars?: number
  outputDir?: string
}

export function truncateBashToolResult(
  event: ToolResultEvent,
  opts: BashResultTruncationOptions = {},
): ToolResultEventResult | undefined {
  if (event.toolName !== "bash") return undefined
  const maxChars = positiveInteger(opts.maxChars, BASH_RESULT_MAX_CHARS)
  const headChars = positiveInteger(opts.headChars, BASH_RESULT_HEAD_CHARS)
  const fullText = event.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
  if (fullText.length <= maxChars) return undefined
  const existingPath = existingFullOutputPath(event.details, event.structuredContent)
  const fullPath = existingPath ?? writeFullOutput(fullText, opts.outputDir ?? BASH_RESULT_OUTPUT_DIR)
  const clipped = truncateBashText(fullText, maxChars, headChars, fullPath)
  const nonText = event.content.filter((block) => block.type !== "text")
  return {
    content: [{ type: "text", text: clipped }, ...nonText],
    ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
  }
}

function truncateBashText(text: string, maxChars: number, headChars: number, fullPath: string): string {
  const headBudget = Math.min(Math.max(1, headChars), Math.max(1, maxChars - 1))
  let tailBudget = Math.max(1, maxChars - headBudget)
  let removed = Math.max(1, text.length - headBudget - tailBudget)
  let marker = truncationMarker(text.length, removed, fullPath)
  const overflow = headBudget + tailBudget + marker.length - maxChars
  if (overflow > 0) {
    tailBudget = Math.max(1, tailBudget - overflow)
    removed = Math.max(1, text.length - headBudget - tailBudget)
    marker = truncationMarker(text.length, removed, fullPath)
  }
  return `${text.slice(0, headBudget)}${marker}${text.slice(text.length - tailBudget)}`
}

function truncationMarker(totalChars: number, removedChars: number, fullPath: string): string {
  return `\n... [bash 输出 ${totalChars} 字符已截断，中间省略 ${removedChars} 字符，完整输出已写到 ${fullPath}，用 read/tail 查看] ...\n`
}

function writeFullOutput(text: string, outputDir: string): string {
  mkdirSync(outputDir, { recursive: true, mode: 0o700 })
  const file = path.join(outputDir, `bash-${Date.now()}-${randomUUID()}.log`)
  writeFileSync(file, text, { encoding: "utf8", mode: 0o600 })
  return file
}

function existingFullOutputPath(details: unknown, structuredContent: unknown): string | undefined {
  for (const candidate of [recordField(details, "fullOutputPath"), recordField(structuredContent, "full_output_path")]) {
    if (typeof candidate === "string" && candidate.trim() !== "" && existsSync(candidate)) return candidate
  }
  return undefined
}

function recordField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return (value as Record<string, unknown>)[key]
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}
