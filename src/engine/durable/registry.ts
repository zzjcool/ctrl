import type { Context } from "@earendil-works/chord/context"
import { copyJson } from "@earendil-works/chord/json"
import type { JsonValue } from "@earendil-works/chord/json"
import { GenerationTask, createRegistry, defineExtension, defineTool, hook, section } from "@earendil-works/pi-durable"
import type {
  HookRegistration,
  PromptSection,
  Registry,
  ToolExecutionApi,
  ToolRegistration,
} from "@earendil-works/pi-durable"
import {
  ACTION_PROMISE_CONTINUATION_PROMPT,
  MAX_ACTION_PROMISE_CONTINUATIONS,
  detectUnfulfilledFocusPromise,
  isMainActionTool,
} from "../../kernel/focus/action-promise.ts"
import { beginSlow, recordSlow } from "../../shared/slow-op.ts"
import { STOPPED_TOOL_OUTPUT, executeTool, isDeclaredToModel } from "../tools.ts"
import { createToolSlots } from "../tool-slots.ts"
import type { ToolContext, ToolResult, ToolSpec } from "../types.ts"
import { createEagerToolRuntime } from "./eager-tools.ts"
import type { EagerTiming, EagerToolRuntime } from "./eager-tools.ts"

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

export interface ToolExecutionTiming {
  phase: "start" | "end"
  callId: string
  name: string
  startedAt: string
  endedAt?: string
  durationMs?: number
}

interface CtrlRegistryOptions {
  tools: readonly ToolSpec[]
  sections?: CtrlSectionText
  toolContext?: Partial<ToolContext>
  onTool?: (name: string) => void
  onToolExecution?: (event: ToolExecutionTiming) => void
  onRuntime?: (runtime: EagerToolRuntime) => void
}

interface ActionPromiseState {
  actionExecuted: boolean
  promiseContinuations: number
}

export function createCtrlRegistry(options: CtrlRegistryOptions): Registry {
  const registry = createRegistry()
  const injected = options.toolContext ?? {}
  const slots = createToolSlots()
  const state: ActionPromiseState = { actionExecuted: false, promiseContinuations: 0 }
  const runtime = createEagerToolRuntime({
    tools: options.tools,
    injected,
    slots,
    ...(options.onTool === undefined ? {} : { onTool: options.onTool }),
    ...(options.onToolExecution === undefined ? {} : { onToolExecution: options.onToolExecution }),
    onAction: (name) => {
      if (isMainActionTool(name)) state.actionExecuted = true
    },
  })
  options.onRuntime?.(runtime)
  const hasMainFocusRouter = options.tools.some((spec) => isDeclaredToModel(spec) && spec.name === "focus_open")
  const hooks = hasMainFocusRouter ? [actionPromiseHook(state)] : undefined
  registry.install(
    defineExtension({
      name: CTRL_EXTENSION_NAME,
      tools: options.tools
        .filter(isDeclaredToModel)
        .map((spec) => durableTool(spec, injected, options.onTool, options.onToolExecution, slots, state, runtime)),
      sections: ctrlSections(options.sections ?? {}),
      ...(hooks === undefined ? {} : { hooks }),
    }),
  )
  return registry
}

function actionPromiseHook(state: ActionPromiseState): HookRegistration {
  return hook(GenerationTask, {
    onYield(answer) {
      if (answer.stopReason !== "stop" || answerHasToolCall(answer)) return undefined
      if (state.actionExecuted) return stopActionPromiseTurn(state)
      const text = assistantAnswerText(answer)
      if (text === "" || detectUnfulfilledFocusPromise(text) === undefined) return stopActionPromiseTurn(state)
      if (state.promiseContinuations >= MAX_ACTION_PROMISE_CONTINUATIONS) return stopActionPromiseTurn(state)
      state.promiseContinuations += 1
      return { kind: "continue", continue: ACTION_PROMISE_CONTINUATION_PROMPT }
    },
  })
}

function stopActionPromiseTurn(state: ActionPromiseState): undefined {
  state.actionExecuted = false
  state.promiseContinuations = 0
  return undefined
}

function answerHasToolCall(answer: { readonly content: readonly unknown[] }): boolean {
  for (const block of answer.content) {
    if (typeof block !== "object" || block === null) continue
    if ((block as { type?: unknown }).type === "toolCall") return true
  }
  return false
}

function assistantAnswerText(answer: { readonly content: readonly unknown[] }): string {
  const parts: string[] = []
  for (const block of answer.content) {
    if (typeof block !== "object" || block === null) continue
    const record = block as { type?: unknown; text?: unknown }
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text)
  }
  return parts.join("\n")
}

function isSafeReplayTool(name: string): boolean {
  return SAFE_REPLAY_TOOLS.includes(name)
}

function durableTool(
  spec: ToolSpec,
  injected: Partial<ToolContext>,
  onTool: ((name: string) => void) | undefined,
  onToolExecution: ((event: ToolExecutionTiming) => void) | undefined,
  slots: ReturnType<typeof createToolSlots>,
  state: ActionPromiseState,
  runtime: EagerToolRuntime,
): ToolRegistration {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    replay: isSafeReplayTool(spec.name) ? "safe" : "unsafe",
    executionMode: spec.parallel === true ? "parallel" : "sequential",
    ...(MODEL_ONLY_TOOLS.includes(spec.name) ? { callers: ["model"] as const } : {}),
    async execute(args: unknown, api, context: Context) {
      if (isMainActionTool(spec.name)) state.actionExecuted = true
      const callId = typeof api.callId === "string" ? api.callId : ""
      const parsedArgs = argumentsOf(args)
      const claim = runtime.claim(callId, spec.name, parsedArgs, context.abortSignal)
      if (claim !== undefined) {
        const result = await claim.result
        emitDiagnostics(api, result)
        const timing = claim.timing()
        recordSlow("turn.tool", timing?.durationMs ?? 0, { tool: spec.name })
        return toolResultPayload(result, timing)
      }
      const span = beginSlow("turn.tool")
      onTool?.(spec.name)
      const startedMs = Date.now()
      const startedAt = new Date(startedMs).toISOString()
      onToolExecution?.({ phase: "start", callId, name: spec.name, startedAt })
      try {
        const ctx = await toolContext(api, context, injected)
        const result: ToolResult =
          spec.parallel === true
            ? ((await slots.run(() => executeTool(spec, parsedArgs, ctx), ctx.signal)) ?? {
                ok: false,
                output: STOPPED_TOOL_OUTPUT,
              })
            : await executeTool(spec, parsedArgs, ctx)
        emitDiagnostics(api, result)
        return toolResultPayload(result)
      } finally {
        const endedMs = Date.now()
        onToolExecution?.({
          phase: "end",
          callId,
          name: spec.name,
          startedAt,
          endedAt: new Date(endedMs).toISOString(),
          durationMs: Math.max(0, endedMs - startedMs),
        })
        span.end({ tool: spec.name })
      }
    },
  })
}

function emitDiagnostics(api: ToolExecutionApi, result: ToolResult): void {
  for (const warning of result.warnings ?? []) {
    api.diagnostic({ severity: "warn", message: warning })
  }
}

function toolResultPayload(result: ToolResult, timing?: EagerTiming): {
  output: { type: "text"; text: string }[]
  isError: boolean
  details: JsonValue
} {
  const details: JsonValue = {
    ok: result.ok,
    ...(result.nested === undefined ? {} : { nested: copyJson(result.nested) }),
    ...(timing === undefined ? {} : { ctrlTiming: { ...timing } }),
  }
  return {
    output: [{ type: "text", text: result.output }],
    isError: !result.ok,
    details,
  }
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
