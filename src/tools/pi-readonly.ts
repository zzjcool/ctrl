import path from "node:path"
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
} from "@earendil-works/pi-coding-agent"
import type { JsonSchema, ToolContext, ToolResult, ToolSpec } from "../engine/types.ts"
import { errorMessage } from "../memory/events.ts"

const READ_MAX_OUTPUT_CHARS = 56_000

interface PiContentBlock {
  type: string
  text?: string
}

interface PiTruncation {
  totalLines?: number
  outputLines?: number
  firstLineExceedsLimit?: boolean
  maxLines?: number
}

interface PiToolResult {
  content: PiContentBlock[]
  isError?: boolean
  details?: { truncation?: PiTruncation }
}

interface PiToolDefinition {
  name: string
  description: string
  parameters: unknown
  execute(
    toolCallId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ): Promise<PiToolResult>
}

function asPiTool(definition: unknown): PiToolDefinition {
  return definition as PiToolDefinition
}

function textOf(content: PiContentBlock[]): string {
  return content
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n")
}

function imageOutput(args: Record<string, unknown>, ctx: ToolContext, content: PiContentBlock[]): string {
  const raw = typeof args.path === "string" ? args.path : ""
  const target = raw === "" ? ctx.cwd : path.resolve(ctx.cwd, raw)
  const note =
    `this tool returned an image, which this turn cannot show inline: ` +
    `call view_image with path ${target} to look at it`
  const text = textOf(content)
  return text === "" ? note : `${text}\n${note}`
}

async function runPiTool(
  definition: PiToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const result = await definition.execute("", args, undefined, undefined, { cwd: ctx.cwd })
    if (result.content.some((block) => block.type === "image")) {
      return { ok: true, output: imageOutput(args, ctx, result.content) }
    }
    const output = textOf(result.content)
    if (result.isError === true) return { ok: false, output: output === "" ? `${definition.name} failed` : output }
    const warning = truncationWarning(definition.name, args, result.details?.truncation)
    return { ok: true, output, ...(warning === undefined ? {} : { warnings: [warning] }) }
  } catch (error) {
    return { ok: false, output: errorMessage(error) }
  }
}

function truncationWarning(name: string, args: Record<string, unknown>, truncation: PiTruncation | undefined): string | undefined {
  if (truncation === undefined) return undefined
  const shown = Number(truncation.outputLines)
  const total = Number(truncation.totalLines)
  const target = typeof args.path === "string" && args.path !== "" ? ` ${args.path}` : ""
  if (truncation.firstLineExceedsLimit === true) {
    const limit = Number(truncation.maxLines)
    return `${name}${target} showed a single line that is longer than the ${Number.isFinite(limit) ? limit : 2000} line budget, so the rest of the line was cut`
  }
  if (!Number.isFinite(shown) || !Number.isFinite(total) || shown >= total) return undefined
  return `${name}${target} showed ${shown} of ${total} lines, so it is partial (continue with offset=${shown + 1})`
}

function adapt(definition: PiToolDefinition, maxOutputChars?: number): ToolSpec {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters as JsonSchema,
    ...(maxOutputChars === undefined ? {} : { maxOutputChars }),
    async execute(args, ctx) {
      return runPiTool(definition, args, ctx)
    },
  }
}

export function createPiReadOnlyTools(cwd: string = process.cwd()): ToolSpec[] {
  return [
    adapt(asPiTool(createReadToolDefinition(cwd)), READ_MAX_OUTPUT_CHARS),
    adapt(asPiTool(createGrepToolDefinition(cwd))),
    adapt(asPiTool(createFindToolDefinition(cwd))),
    adapt(asPiTool(createLsToolDefinition(cwd))),
  ]
}

export function readOnlyToolNames(): string[] {
  return createPiReadOnlyTools().map((tool) => tool.name)
}
