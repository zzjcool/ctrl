import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import { TOOL_SUMMARY, clippedSummary } from "./summary.ts"

export const TOOL_HELP_TOOL_NAME = "tool_help"

export const TOOL_HELP_CATALOGUE_HEADER = "Every tool advertised this turn, one line each:"

export interface ToolHelpOptions {
  tools: ToolSpec[]
}

function requestedNames(args: Record<string, unknown>): string[] {
  if (!Array.isArray(args.names)) return []
  const names: string[] = []
  for (const value of args.names) {
    if (typeof value !== "string") continue
    const name = value.trim()
    if (name !== "") names.push(name)
  }
  return names
}

function summaryLine(tool: { name: string; summary?: string; description: string }): string {
  return tool.summary ?? clippedSummary(tool)
}

function catalogueLine(tool: ToolSpec): string {
  return `- ${tool.name} — ${summaryLine(tool)}`
}

function detailBlock(tool: ToolSpec): string {
  return [`## ${tool.name} — ${summaryLine(tool)}`, tool.description, `parameters: ${JSON.stringify(tool.parameters)}`].join(
    "\n\n",
  )
}

export function createToolHelpTool(opts: ToolHelpOptions): ToolSpec {
  return {
    name: TOOL_HELP_TOOL_NAME,
    summary: TOOL_SUMMARY.tool_help,
    parallel: true,
    truncateMode: "head-tail",
    description:
      "Read the manual of the tools this turn advertises. Call it with no argument for the one-line catalogue: " +
      "every tool's name and the moment to reach for it. Call it with names to get those tools' full description and " +
      "parameter schema — one call pays for the schemas you ask about, and the other schemas cost nothing. " +
      "Use it when a tool's arguments are not obvious from its summary, or when you want to check that a tool exists " +
      "before you call it.",
    parameters: {
      type: "object",
      properties: {
        names: {
          type: "array",
          items: { type: "string" },
          description: "Tool names to describe in full. Leave it out for the catalogue of every advertised tool.",
        },
      },
      required: [],
      additionalProperties: false,
    } satisfies JsonSchema,
    async execute(args): Promise<ToolResult> {
      const names = requestedNames(args)
      if (names.length === 0) {
        const lines = opts.tools.map((tool) => catalogueLine(tool))
        return { ok: true, output: [TOOL_HELP_CATALOGUE_HEADER, ...lines].join("\n") }
      }
      const blocks: string[] = []
      const missing: string[] = []
      for (const name of names) {
        const tool = opts.tools.find((candidate) => candidate.name === name)
        if (tool === undefined) {
          missing.push(name)
          continue
        }
        blocks.push(detailBlock(tool))
      }
      if (missing.length > 0) {
        blocks.push(`${TOOL_HELP_CATALOGUE_HEADER}\n${opts.tools.map((tool) => catalogueLine(tool)).join("\n")}`)
        blocks.push(`not advertised this turn: ${missing.join(", ")}`)
      }
      return { ok: true, output: blocks.join("\n\n") }
    },
  }
}
