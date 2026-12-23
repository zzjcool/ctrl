import { limitExceededMessage } from "./limits.ts"

export interface StringBatchOptions {
  singleKey: string
  batchKey: string
  maxItems: number
  hardMaxItems?: number
  prefix?: string
  dedupe?: boolean
  rejectOverflow?: boolean
  allowEmpty?: boolean
  emptyError?: string
}

export type StringBatchResult =
  | { ok: true; values: string[]; truncated: number; totalRequested: number; usedBatch: boolean }
  | { ok: false; error: string }

function parseSingleArg(args: Record<string, unknown>, opts: StringBatchOptions): { ok: true; value?: string } | { ok: false; error: string } {
  const raw = args[opts.singleKey]
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== "string") return { ok: false, error: `${opts.singleKey} must be a string` }
  const trimmed = raw.trim()
  if (trimmed === "") return { ok: true }
  return { ok: true, value: trimmed }
}

function parseBatchArg(args: Record<string, unknown>, opts: StringBatchOptions): { ok: true; values: string[] } | { ok: false; error: string } {
  const raw = args[opts.batchKey]
  if (raw === undefined || raw === null) return { ok: true, values: [] }
  if (!Array.isArray(raw)) return { ok: false, error: `${opts.batchKey} must be an array of strings` }
  const values: string[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index]
    if (typeof entry !== "string") return { ok: false, error: `${opts.batchKey}[${index}] must be a string` }
    const trimmed = entry.trim()
    if (trimmed === "") return { ok: false, error: `${opts.batchKey}[${index}] must be a non-empty string` }
    values.push(trimmed)
  }
  return { ok: true, values }
}

function dedupeValues(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    unique.push(value)
  }
  return unique
}

export function parseStringBatch(args: Record<string, unknown>, opts: StringBatchOptions): StringBatchResult {
  const batchProvided = args[opts.batchKey] !== undefined && args[opts.batchKey] !== null
  const single = parseSingleArg(args, opts)
  if (!single.ok) return single
  const batch = parseBatchArg(args, opts)
  if (!batch.ok) return batch
  const merged = [...(single.value === undefined ? [] : [single.value]), ...batch.values]
  const values = opts.dedupe === false ? merged : dedupeValues(merged)
  const usedBatch = batchProvided
  if (values.length === 0) {
    if (opts.allowEmpty === true) return { ok: true, values: [], truncated: 0, totalRequested: 0, usedBatch }
    return { ok: false, error: opts.emptyError ?? `${opts.singleKey} or ${opts.batchKey} is required` }
  }
  const maxItems = Math.max(1, Math.floor(opts.maxItems))
  const totalRequested = values.length
  if (opts.hardMaxItems === undefined) {
    if (values.length > maxItems) {
      if (opts.rejectOverflow === true) {
        return {
          ok: false,
          error:
            `${opts.batchKey} accepts at most ${maxItems} items (got ${values.length}); ` +
            `当前 ${values.length} 项，上限 ${maxItems} 项；请减少到 ≤${maxItems} 项或拆成多次调用`,
        }
      }
      return { ok: true, values: values.slice(0, maxItems), truncated: values.length - maxItems, totalRequested, usedBatch }
    }
    return { ok: true, values, truncated: 0, totalRequested, usedBatch }
  }
  const hardFloor = Math.floor(opts.hardMaxItems)
  const hardMaxItems = Number.isFinite(hardFloor) ? Math.max(maxItems, hardFloor) : maxItems
  if (values.length > hardMaxItems) {
    if (opts.rejectOverflow === true) {
      return {
        ok: false,
        error: limitExceededMessage({
          prefix: opts.prefix ?? "",
          label: opts.batchKey,
          current: values.length,
          spec: { nominal: maxItems, hard: hardMaxItems },
          kind: "count",
          fix: `请保留最重要的 ≤${maxItems} 项（容错上限 ${hardMaxItems} 项；示例 ${opts.batchKey}: ["..."]），或拆成多次调用`,
        }),
      }
    }
    return { ok: true, values: values.slice(0, hardMaxItems), truncated: values.length - hardMaxItems, totalRequested, usedBatch }
  }
  return { ok: true, values, truncated: 0, totalRequested, usedBatch }
}

export type BatchItemOutcome<R> =
  | { ok: true; value: R }
  | { ok: false; error: unknown }

export async function runBoundedBatch<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<BatchItemOutcome<R>[]> {
  const results = new Array<BatchItemOutcome<R>>(items.length)
  const size = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 1))
  let next = 0
  async function drain(): Promise<void> {
    while (next < items.length) {
      const index = next
      next += 1
      try {
        const value = await worker(items[index], index)
        results[index] = { ok: true, value }
      } catch (error) {
        results[index] = { ok: false, error }
      }
    }
  }
  const workers = Array.from({ length: Math.min(size, items.length) }, () => drain())
  await Promise.all(workers)
  return results
}

export function formatBatchSummary(
  noun: string,
  total: number,
  succeeded: number,
  lines: readonly string[],
  note?: string,
): string {
  const failed = Math.max(0, total - succeeded)
  const suffix = note !== undefined && note !== "" ? `; ${note}` : ""
  const header = `batch ${total} ${noun}: ${succeeded} ok, ${failed} failed${suffix}`
  return [header, ...lines].join("\n")
}
