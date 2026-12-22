export function integerArg(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return undefined
}

export function searchLimitProblem(raw: unknown, max: number, defaultLimit: number): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === "number" && !Number.isInteger(raw)) {
    return `search_context: limit 当前 ${JSON.stringify(raw)}，必须是 1–${max} 之间的整数（got ${JSON.stringify(raw)}, range 1–${max}）；默认 ${defaultLimit}`
  }
  const parsed = integerArg(raw)
  if (parsed === undefined || !Number.isInteger(parsed)) {
    return `search_context: limit 当前 ${JSON.stringify(raw)}，必须是 1–${max} 之间的整数（got ${JSON.stringify(raw)}, range 1–${max}）；默认 ${defaultLimit}`
  }
  if (parsed < 1 || parsed > max) {
    return `search_context: limit 当前 ${parsed}，超出范围 1–${max}（got ${parsed}, range 1–${max}）；请改成 1–${max} 之间的整数（默认 ${defaultLimit}）`
  }
  return undefined
}

export function searchBeforeProblem(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === "number" && !Number.isInteger(raw)) {
    return `search_context: before 当前 ${JSON.stringify(raw)}，必须是非负整数 seq（got ${JSON.stringify(raw)}, min 0）；请传之前结果里最小的 seq`
  }
  const parsed = integerArg(raw)
  if (parsed === undefined || !Number.isInteger(parsed) || parsed < 0) {
    return `search_context: before 当前 ${JSON.stringify(raw)}，必须是非负整数 seq（got ${JSON.stringify(raw)}, min 0）；请传之前结果里最小的 seq`
  }
  return undefined
}

export function searchSeqProblem(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === "number" && !Number.isInteger(raw)) {
    return `search_context: seq 当前 ${JSON.stringify(raw)}，必须是非负整数（got ${JSON.stringify(raw)}, min 0）；请传事件 seq`
  }
  const parsed = integerArg(raw)
  if (parsed === undefined || !Number.isInteger(parsed) || parsed < 0) {
    return `search_context: seq 当前 ${JSON.stringify(raw)}，必须是非负整数（got ${JSON.stringify(raw)}, min 0）；请传事件 seq`
  }
  return undefined
}

export function searchOffsetProblem(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  const parsed =
    typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : undefined
  if (parsed !== undefined && Number.isInteger(parsed) && parsed >= 0) return undefined
  return `search_context: offset must be a non-negative integer（当前 ${JSON.stringify(raw)}，必须是非负整数，got ${JSON.stringify(raw)}, min 0）；请传 0 或更大的整数`
}
