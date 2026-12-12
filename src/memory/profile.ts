import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { profileShrinkProblem } from "./domain-profile.ts"
import { errorMessage } from "./events.ts"
import { FILE_HISTORY_SUFFIX, stashHistory, trimHistory } from "./file-history.ts"

export * from "./domain-profile.ts"

export const PROFILE_FILENAME = "profile.md"

export const MAX_PROFILE_HISTORY = 30

export const PROFILE_HISTORY_SUFFIX = FILE_HISTORY_SUFFIX

export const PROFILE_HISTORY_DIR = "profile.history"

export interface WriteProfileResult {
  path: string
  history?: string
  unchanged?: boolean
}

export interface WriteProfileOptions {
  allowShrink?: boolean
  stagingId?: () => string
}

export function profilePath(agentHome: string): string {
  return join(agentHome, PROFILE_FILENAME)
}

export function readProfile(agentHome: string): string | undefined {
  try {
    return readFileSync(profilePath(agentHome), "utf8")
  } catch {
    return undefined
  }
}

function stagedProfilePath(agentHome: string, stagingId: (() => string) | undefined): string {
  const id = stagingId === undefined ? String(Math.floor(Math.random() * 1_000_000)) : stagingId()
  return join(agentHome, `.${PROFILE_FILENAME}.${process.pid}.${id}.tmp`)
}

export function writeProfile(
  agentHome: string,
  text: string,
  now: Date = new Date(),
  opts: WriteProfileOptions = {},
): WriteProfileResult {
  const body = text.trim()
  if (body === "") throw new Error("profile text must be a non-empty string")
  const file = profilePath(agentHome)
  const current = readProfile(agentHome)
  if (current !== undefined && current.trim() === body) return { path: file, unchanged: true }
  if (current !== undefined && opts.allowShrink !== true) {
    const problem = profileShrinkProblem({ current, next: body })
    if (problem !== undefined) throw new Error(`profile rewrite refused: ${problem}`)
  }
  const history = stashProfileHistory(agentHome, current, now)
  mkdirSync(agentHome, { recursive: true })
  const staged = stagedProfilePath(agentHome, opts.stagingId)
  try {
    writeFileSync(staged, `${body}\n`)
    renameSync(staged, file)
  } catch (error) {
    discard(staged)
    if (history !== undefined) discard(history)
    throw error
  }
  trimProfileHistory(agentHome, MAX_PROFILE_HISTORY)
  return history === undefined ? { path: file } : { path: file, history }
}

function discard(target: string): void {
  try {
    rmSync(target, { force: true })
  } catch (error) {
    process.stderr.write(`ctrl: could not clean up ${target}: ${errorMessage(error)}\n`)
  }
}

function stashProfileHistory(agentHome: string, current: string | undefined, now: Date): string | undefined {
  return stashHistory(join(agentHome, PROFILE_HISTORY_DIR), current, now)
}

export function trimProfileHistory(agentHome: string, keep: number = MAX_PROFILE_HISTORY): string[] {
  return trimHistory(join(agentHome, PROFILE_HISTORY_DIR), keep)
}
