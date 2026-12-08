import { realpathSync } from "node:fs"
import { realpath } from "node:fs/promises"
import path from "node:path"

function insideByRelativeSegments(root: string, candidate: string, allowRoot: boolean): boolean {
  const base = path.resolve(root)
  const target = path.resolve(candidate)
  const relative = path.relative(base, target)
  if (relative === "") return allowRoot
  return !relative.startsWith("..") && !path.isAbsolute(relative)
}

export function containedStrict(root: string, candidate: string): boolean {
  if (!candidate.startsWith("/")) return false
  return insideByRelativeSegments(root, candidate, false)
}

export function containedInclusive(root: string, candidate: string): boolean {
  if (!path.isAbsolute(candidate)) return false
  return insideByRelativeSegments(root, candidate, true)
}

export function realOrResolvedSync(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

export async function realOrResolved(target: string): Promise<string> {
  try {
    return await realpath(target)
  } catch {
    return path.resolve(target)
  }
}

export function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return a === b
  }
}
