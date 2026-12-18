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
import { beginSlow } from "../../shared/slow-op.ts"
import { STOPPED_TOOL_OUTPUT, executeTool, isDeclaredToModel } from "../tools.ts"
import { createToolSlots } from "../tool-slots.ts"
import type { ToolContext, ToolResult, ToolSpec } from "../types.ts"

const CTRL_EXTENSION_NAME = "ctrl"

const CTRL_PROFILE_SECTION = "ctrl-profile"

const CTRL_AGENTS_MD_SECTION = "ctrl-agents-md"

const CTRL_MEMORY_SECTION = "ctrl-memory"

const SAFE_REPLAY_TOOLS: readonly string[] = [
  "read",
  "grep",
  "find",
  "ls",
  "recall",
  "search_context",
  "focus_list",
  "focus_inspect",
  "job_status",
  "role_list",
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

interface CtrlRegistryOptions {
  tools: readonly ToolSpec[]
  sections?: CtrlSectionText
  toolContext?: Partial<ToolContext>
  onTool?: (name: string) => void
}

export function createCtrlRegistry(options: CtrlRegistryOptions): Registry {
  const registry = createRegistry()
  const injected = options.toolContext ?? {}
  const slots = createToolSlots()
  registry.install(
    defineExtension({
      name: CTRL_EXTENSION_NAME,
      tools: options.tools.filter(isDeclaredToModel).map((spec) => durableTool(spec, injected, options.onTool, slots)),
      sections: ctrlSections(options.sections ?? {}),
    }),
  )
  return registry
}

function isSafeReplayTool(name: string): boolean {
  return SAFE_REPLAY_TOOLS.includes(name)
}

function durableTool(
  spec: ToolSpec,
  injected: Partial<ToolContext>,
  onTool: ((name: string) => void) | undefined,
  slots: ReturnType<typeof createToolSlots>,
): ToolRegistration {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    replay: isSafeReplayTool(spec.name) ? "safe" : "unsafe",
    executionMode: spec.parallel === true ? "parallel" : "sequential",
    ...(MODEL_ONLY_TOOLS.includes(spec.name) ? { callers: ["model"] as const } : {}),
    async execute(args: unknown, api, context: Context) {
      const span = beginSlow("turn.tool")
      onTool?.(spec.name)
      try {
        const ctx = await toolContext(api, context, injected)
        const result: ToolResult =
          spec.parallel === true
            ? ((await slots.run(() => executeTool(spec, argumentsOf(args), ctx), ctx.signal)) ?? {
                ok: false,
                output: STOPPED_TOOL_OUTPUT,
              })
            : await executeTool(spec, argumentsOf(args), ctx)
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
      } finally {
        span.end({ tool: spec.name })
      }
    },
  })
}

async function toolContext(
  api: ToolExecutionApi,
  context: Context,
  injected: Partial<ToolContext>,
): Promise<ToolContext> {
  const extra = injectableContext(injected)
  const cwd = extra.cwd ?? api.env?.cwd ?? (await api.agent(context)).cwd ?? process.cwd()
  const signal = combinedSignal(extra.signal, context.abortSignal)
  return {
    ...extra,
    cwd,
    allowBash: false,
    timeoutMs: extra.timeoutMs ?? TOOL_TIMEOUT_MS,
    maxOutputChars: extra.maxOutputChars ?? TOOL_OUTPUT_CHARS,
    ...(signal === undefined ? {} : { signal }),
  }
}

function combinedSignal(first: AbortSignal | undefined, second: AbortSignal | undefined): AbortSignal | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  return AbortSignal.any([first, second])
}

function injectableContext(injected: Partial<ToolContext>): Partial<ToolContext> {
  const copy: Partial<ToolContext> = { ...injected }
  delete copy.allowBash
  return Object.fromEntries(Object.entries(copy).filter(([, value]) => value !== undefined))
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
