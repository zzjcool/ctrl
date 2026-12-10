import { createAssistantMessageEventStream, createModels, createProvider } from "@earendil-works/pi-ai"
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  Models,
  Model,
  TranscriptContext,
} from "@earendil-works/pi-ai"
import type { ModelRef } from "@earendil-works/pi-durable"
import {
  closeStream,
  openStream,
  pushStreamText,
  pushStreamTextEnd,
  pushStreamThinking,
  resetStream,
  sdkModel,
  sdkUsage,
  toAssistantMessage,
  toWire,
} from "../sdk-agent.ts"
import type { LiveAnswer } from "../sdk-agent.ts"
import type { LlmClient, LlmCompleteRequest, LlmDelta, LlmResponse } from "../types.ts"

export const CTRL_MODEL_REF: ModelRef = { provider: "ctrl", modelId: "ctrl" }

export interface CtrlModelOptions {
  model: string
  contextWindow: number
  maxTokens: number
  hooks?: CtrlModelHooks
}

export interface CtrlModelHooks {
  onDelta?: LlmDelta
  onRequestStart?: () => void
  onResponse?: (response: LlmResponse) => void
}

export function createCtrlModels(llm: LlmClient, options: CtrlModelOptions): Models {
  const model: Model<string> = {
    ...sdkModel(options.model),
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
  }
  const models = createModels()
  models.setProvider(
    createProvider({
      id: model.provider,
      name: model.provider,
      auth: { apiKey: { name: model.provider, resolve: async () => ({ auth: {} }) } },
      models: [model],
      api: {
        stream: (requestModel, context, streamOptions) =>
          answer(llm, requestModel, context, streamOptions?.signal, options.hooks),
        streamSimple: (requestModel, context, streamOptions) =>
          answer(llm, requestModel, context, streamOptions?.signal, options.hooks),
      },
    }),
  )
  return models
}

function answer(
  llm: LlmClient,
  model: Model<string>,
  context: TranscriptContext,
  signal: AbortSignal | undefined,
  hooks: CtrlModelHooks | undefined,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  void (async () => {
    hooks?.onRequestStart?.()
    const live = openStream(stream)
    const delta: LlmDelta = (text, info) => {
      if (info?.reset === true) resetStream(live)
      else if (info?.kind === "thinking") pushStreamThinking(stream, live, text)
      else pushStreamText(stream, live, text)
      hooks?.onDelta?.(text, info)
    }
    let response: LlmResponse
    try {
      response = await complete(llm, context, signal, delta)
    } catch (error) {
      const failed = failureMessage(model, error)
      stream.push({ type: "error", reason: "error", error: failed })
      stream.end(failed)
      return
    }
    hooks?.onResponse?.(response)
    finish(stream, live, toAssistantMessage(response).message)
  })()
  return stream
}

async function complete(
  llm: LlmClient,
  context: TranscriptContext,
  signal: AbortSignal | undefined,
  delta: LlmDelta,
): Promise<LlmResponse> {
  const request: LlmCompleteRequest = {
    messages: toWire(context.messages),
    ...(signal === undefined ? {} : { signal }),
  }
  const streamed = llm.completeStream
  if (streamed === undefined) {
    const response = await llm.complete(request)
    if (response.thinking !== undefined && response.thinking !== "") {
      delta(response.thinking, { kind: "thinking" })
    }
    delta(response.text)
    return response
  }
  return streamed.call(llm, request, delta)
}

function finish(stream: AssistantMessageEventStream, live: LiveAnswer, message: AssistantMessage): void {
  pushStreamTextEnd(stream, live)
  closeStream(stream, live, message)
  stream.push({
    type: "done",
    reason: message.stopReason as "stop" | "toolUse" | "length",
    message,
  })
  stream.end(message)
}

function failureMessage(model: Model<string>, error: unknown): AssistantMessage {
  const message = error instanceof Error ? error.message : String(error)
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: sdkUsage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  }
}
