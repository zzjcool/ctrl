import { isRecord } from "../shared/strings.ts"
import type { LlmToolCall, ToolArgumentError, ToolArgumentsParseResult } from "./types.ts"

const TOOL_ARGUMENT_PREVIEW_CHARS = 160

function toolArgumentPreview(raw: string): string {
  const characters = Array.from(raw)
  if (characters.length <= TOOL_ARGUMENT_PREVIEW_CHARS) return raw
  return `...${characters.slice(-TOOL_ARGUMENT_PREVIEW_CHARS).join("")}`
}

export function parseToolArguments(value: unknown, finishReason?: string): ToolArgumentsParseResult {
  const raw = typeof value === "string" ? value : ""
  const rawLength = raw.length
  const rawPreview = toolArgumentPreview(raw)
  const finish = finishReason === undefined || finishReason === "" ? undefined : finishReason
  const errorOf = (kind: ToolArgumentError["kind"], message: string): ToolArgumentError => ({
    kind,
    message,
    rawLength,
    rawPreview,
    ...(finish === undefined ? {} : { finishReason: finish }),
  })
  if (typeof value !== "string" || raw.trim() === "") {
    const received = typeof value === "string" ? "empty string" : value === null ? "null" : typeof value
    return {
      ok: false,
      args: {},
      error: errorOf(
        "empty",
        `tool arguments 为空或不是字符串 (empty: received ${received}); 收到 ${rawLength} 字符; tool was not executed`,
      ),
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    if (finish === "length") {
      return {
        ok: false,
        args: {},
        error: errorOf(
          "truncated",
          `tool arguments 被输出长度截断 (truncated by output token limit, finish_reason=length): 收到 ${rawLength} 字符 (received ${rawLength} chars); 尾部片段 (tail): ${rawPreview}; tool was not executed — do not execute empty arguments; shorten thinking/arguments, split items, or increase max_tokens and retry (请缩短思考/参数、拆分 items 或增大 max_tokens 后重试，不要执行空参)`,
        ),
      }
    }
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      args: {},
      error: errorOf(
        "invalid_json",
        `tool arguments 不是合法 JSON (invalid_json: ${detail}); finish_reason=${finish ?? "unknown"}; 收到 ${rawLength} 字符; 尾部片段 (tail): ${rawPreview}; tool was not executed — fix the JSON arguments and retry`,
      ),
    }
  }
  if (!isRecord(parsed)) {
    const received = Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed
    return {
      ok: false,
      args: {},
      error: errorOf(
        "non_object",
        `tool arguments 必须是 JSON object (non_object: received ${received}); 收到 ${rawLength} 字符; 尾部片段 (tail): ${rawPreview}; tool was not executed`,
      ),
    }
  }
  return { ok: true, args: parsed }
}

export function parseStreamedToolCall(
  call: { id: string; name: string; arguments: string },
  finishReason: string,
): LlmToolCall {
  const parsed = parseToolArguments(call.arguments, finishReason)
  return {
    callId: call.id,
    name: call.name,
    args: parsed.args,
    ...(parsed.error === undefined ? {} : { argError: parsed.error }),
  }
}
