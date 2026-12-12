import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const FILE_HISTORY_SUFFIX = ".md"

export function nextHistoryPath(dir: string, now: Date, suffix: string = FILE_HISTORY_SUFFIX): string {
  const stamp = now.toISOString().replace(/[:.]/g, "")
  let candidate = join(dir, `${stamp}${suffix}`)
  for (let attempt = 1; existsSync(candidate) && attempt <= 1_000; attempt += 1) {
    candidate = join(dir, `${stamp}_${String(attempt).padStart(4, "0")}${suffix}`)
  }
  return candidate
}

export function stashHistory(
  dir: string,
  current: string | undefined,
  now: Date,
  suffix: string = FILE_HISTORY_SUFFIX,
): string | undefined {
  if (current === undefined) return undefined
  try {
    mkdirSync(dir, { recursive: true })
    const history = nextHistoryPath(dir, now, suffix)
    writeFileSync(history, current)
    return history
  } catch {
    return undefined
  }
}

export function trimHistory(dir: string, keep: number, suffix: string = FILE_HISTORY_SUFFIX): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(suffix))
      .sort()
  } catch {
    return []
  }
  const limit = Math.max(1, Math.floor(keep))
  if (names.length <= limit) return []
  const newest = names[names.length - 1]
  const removed: string[] = []
  for (const name of names.slice(0, names.length - limit)) {
    if (name === newest) continue
    try {
      rmSync(join(dir, name), { force: true })
      removed.push(name)
    } catch {
      continue
    }
  }
  return removed
}
