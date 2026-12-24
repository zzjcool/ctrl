export const RECALL_MODES = ["ls", "grep", "read"] as const

export type RecallMode = (typeof RECALL_MODES)[number]

const MODE_ERROR_HINT =
  "可省略 mode 按参数自动推断（ids→read、pattern/patterns→grep、否则 ls），或传 mode:\"grep\" 等"

export function recallModeArg(args: Record<string, unknown>): { ok: true; mode: RecallMode } | { ok: false; error: string } {
  const raw = args.mode
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== "string" || raw.trim() === "") {
      return { ok: false, error: `recall: mode 必须是非空字符串，取值 ls、grep、read 之一（got ${JSON.stringify(raw)}）；${MODE_ERROR_HINT}` }
    }
    const mode = raw.trim().toLowerCase()
    if (!(RECALL_MODES as readonly string[]).includes(mode)) {
      return { ok: false, error: `recall: mode 必须是 ls、grep、read 之一（got ${JSON.stringify(raw)}）；${MODE_ERROR_HINT}` }
    }
    return { ok: true, mode: mode as RecallMode }
  }
  const hasIds = args.ids !== undefined && args.ids !== null
  const hasPattern = (args.pattern !== undefined && args.pattern !== null) || (args.patterns !== undefined && args.patterns !== null)
  if (hasIds && hasPattern) {
    return {
      ok: false,
      error:
        "recall: ids 与 pattern/patterns 不能同时使用（ids→read、pattern/patterns→grep）；" +
        '请二选一，或显式传 mode 明确意图（如 recall({mode:"grep", pattern:"部署"}) / recall({mode:"read", ids:["mem-xxx"]})）',
    }
  }
  if (hasIds) return { ok: true, mode: "read" }
  if (hasPattern) return { ok: true, mode: "grep" }
  return { ok: true, mode: "ls" }
}
