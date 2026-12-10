import type { Context } from "@earendil-works/chord/context"
import { copyJson } from "@earendil-works/chord/json"
import type { JsonValue } from "@earendil-works/chord/json"
import { createRegistry, defineExtension, defineTool, section } from "@earendil-works/pi-durable"
import type {
  PromptSection,
  Registry,
  ToolExecutionApi,
  ToolRegistration,
} from "@earendil-works/pi-durable"
import { executeTool, isDeclaredToModel } from "../tools.ts"
import type { ToolContext, ToolSpec } from "../types.ts"

export const CTRL_EXTENSION_NAME = "ctrl"

export const CTRL_PROFILE_SECTION = "ctrl-profile"

export const CTRL_AGENTS_MD_SECTION = "ctrl-agents-md"

export const CTRL_MEMORY_SECTION = "ctrl-memory"

const SAFE_REPLAY_TOOLS: readonly string[] = [
  "read",
  "grep",
  "find",
  "ls",
  "recall",
  "search_context",
  "focus_list",
  "tool_help",
]

const CODEMODE_TOOL = "codemode"

const MODEL_ONLY_TOOLS: readonly string[] = [CODEMODE_TOOL]

const TOOL_TIMEOUT_MS = 10_000

const TOOL_OUTPUT_CHARS = 8_000

export interface CtrlSectionText {
  profile?: string
  agentsMd?: string
  memory?: string
}

export interface CtrlRegistryOptions {
  tools: readonly ToolSpec[]
  sections?: CtrlSectionText
}

export function createCtrlRegistry(options: CtrlRegistryOptions): Registry {
  const registry = createRegistry()
  registry.install(
    defineExtension({
      name: CTRL_EXTENSION_NAME,
      tools: options.tools.filter(isDeclaredToModel).map(durableTool),
      sections: ctrlSections(options.sections ?? {}),
    }),
  )
  return registry
}

export function isSafeReplayTool(name: string): boolean {
  return SAFE_REPLAY_TOOLS.includes(name)
}

function durableTool(spec: ToolSpec): ToolRegistration {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    replay: isSafeReplayTool(spec.name) ? "safe" : "unsafe",
    ...(MODEL_ONLY_TOOLS.includes(spec.name) ? { callers: ["model"] as const } : {}),
    async execute(args: unknown, api, context: Context) {
      const result = await executeTool(spec, argumentsOf(args), await toolContext(api, context))
      for (const warning of result.warnings ?? []) {
        api.diagnostic({ severity: "warn", message: warning })
      }
      const details: JsonValue =
        result.nested === undefined ? { ok: result.ok } : { ok: result.ok, nested: copyJson(result.nested) }
      return {
        output: [{ type: "text", text: result.output }],
        isError: !result.ok,
        details,
      }
    },
  })
}

async function toolContext(api: ToolExecutionApi, context: Context): Promise<ToolContext> {
  const cwd = api.env?.cwd ?? (await api.agent(context)).cwd ?? process.cwd()
  return { cwd, allowBash: false, timeoutMs: TOOL_TIMEOUT_MS, maxOutputChars: TOOL_OUTPUT_CHARS }
}

function argumentsOf(args: unknown): Record<string, unknown> {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return {}
  return args as Record<string, unknown>
}

function ctrlSections(text: CtrlSectionText): PromptSection[] {
  return [
    section(CTRL_PROFILE_SECTION, () => rendered(text.profile)),
    section(CTRL_AGENTS_MD_SECTION, () => rendered(text.agentsMd)),
    section(CTRL_MEMORY_SECTION, () => rendered(text.memory)),
  ]
}

function rendered(text: string | undefined): string | undefined {
  if (text === undefined || text.trim() === "") return undefined
  return text
}
