export interface TextDiff {
  added: string[]
  removed: string[]
}

export interface LineHunk {
  before: string[]
  after: string[]
}

const MAX_LCS_CELLS = 4_000_000

function diffLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

function pooled(lines: readonly string[]): Map<string, number> {
  const pool = new Map<string, number>()
  for (const line of lines) pool.set(line, (pool.get(line) ?? 0) + 1)
  return pool
}

function onlyIn(source: readonly string[], pool: Map<string, number>): string[] {
  const out: string[] = []
  for (const line of source) {
    const left = pool.get(line) ?? 0
    if (left > 0) {
      pool.set(line, left - 1)
      continue
    }
    out.push(line)
  }
  return out
}

export function textDiff(before: string, after: string): TextDiff {
  const beforeLines = diffLines(before)
  const afterLines = diffLines(after)
  return {
    added: onlyIn(afterLines, pooled(beforeLines)),
    removed: onlyIn(beforeLines, pooled(afterLines)),
  }
}

function sameLine(a: string, b: string): boolean {
  return a.trim() === b.trim()
}

function diffMatrix(a: readonly string[], b: readonly string[]): Uint32Array[] {
  const rows: Uint32Array[] = []
  for (let i = 0; i <= a.length; i += 1) rows.push(new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    const row = rows[i]
    const next = rows[i + 1]
    if (row === undefined || next === undefined) continue
    for (let j = b.length - 1; j >= 0; j -= 1) {
      row[j] = sameLine(a[i] ?? "", b[j] ?? "") ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0)
    }
  }
  return rows
}

export function diffHunks(before: string, after: string): LineHunk[] {
  const a = before.split("\n")
  const b = after.split("\n")
  if (a.length * b.length > MAX_LCS_CELLS) {
    return before === after ? [] : [{ before: a, after: b }]
  }
  const rows = diffMatrix(a, b)
  const hunks: LineHunk[] = []
  let i = 0
  let j = 0
  let current: LineHunk | undefined
  const flush = (): void => {
    if (current !== undefined && (current.before.length > 0 || current.after.length > 0)) hunks.push(current)
    current = undefined
  }
  while (i < a.length || j < b.length) {
    const aLine = a[i]
    const bLine = b[j]
    if (aLine !== undefined && bLine !== undefined && sameLine(aLine, bLine)) {
      flush()
      i += 1
      j += 1
      continue
    }
    current ??= { before: [], after: [] }
    const down = i < a.length ? (rows[i + 1]?.[j] ?? 0) : -1
    const right = j < b.length ? (rows[i]?.[j + 1] ?? 0) : -1
    if (j < b.length && (i >= a.length || right >= down)) {
      current.after.push(bLine ?? "")
      j += 1
      continue
    }
    if (i < a.length) {
      current.before.push(aLine ?? "")
      i += 1
      continue
    }
    break
  }
  flush()
  return hunks
}

function findBlock(lines: readonly string[], block: readonly string[]): number[] {
  const hits: number[] = []
  for (let start = 0; start + block.length <= lines.length; start += 1) {
    let matched = true
    for (let k = 0; k < block.length; k += 1) {
      if (!sameLine(lines[start + k] ?? "", block[k] ?? "")) {
        matched = false
        break
      }
    }
    if (matched) hits.push(start)
  }
  return hits
}

export interface ReverseApplyResult {
  ok: boolean
  text: string
  reason?: string
}

export function reverseApplyHunks(current: string, hunks: readonly LineHunk[]): ReverseApplyResult {
  const lines = current.split("\n")
  for (let index = hunks.length - 1; index >= 0; index -= 1) {
    const hunk = hunks[index]
    if (hunk === undefined) continue
    if (hunk.after.length === 0) {
      return {
        ok: false,
        text: current,
        reason: "the write only removed lines, so there is no block to locate: pick a version from the history instead",
      }
    }
    const hits = findBlock(lines, hunk.after)
    if (hits.length === 0) {
      return {
        ok: false,
        text: current,
        reason: `the lines this write added are no longer in the file (edited since): ${hunk.after[0] ?? ""}`,
      }
    }
    if (hits.length > 1) {
      return {
        ok: false,
        text: current,
        reason: `the lines this write added now appear ${hits.length} times, so the undo would not know which one: ${hunk.after[0] ?? ""}`,
      }
    }
    const at = hits[0] ?? 0
    lines.splice(at, hunk.after.length, ...hunk.before)
  }
  return { ok: true, text: lines.join("\n") }
}
