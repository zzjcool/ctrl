import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AGENTS_MD_FILE, agentsMdPath } from "./agents-md.ts"
import { PROMPT_TAIL_AGENTS_MD_MAX_CHARS } from "./prompt-tail.ts"
import { charLength, errorMessage } from "./events.ts"
import { MAX_PROFILE_HISTORY } from "./profile.ts"
import { stashHistory, trimHistory } from "./file-history.ts"
import { textDiff, type TextDiff } from "./text-diff.ts"

export const AGENTS_MD_HISTORY_DIR = "agents-md.history"

export const MAX_AGENTS_MD_HISTORY = MAX_PROFILE_HISTORY

const AGENTS_MD_HEADING = /^##\s+(.+?)\s*$/u

export interface AgentsMdOpSnapshot {
  snapshot: "agents_md"
  path: string
  chars: number
  section: string | null
  text: string
  created?: boolean
  diff?: TextDiff
}

export interface AgentsMdPromotionInput {
  agentHome: string
  section?: string
  text: string
  now: Date
  stagingId?: () => string
  read?: (agentHome: string) => string | undefined
}

export interface AgentsMdWriteResult {
  path: string
  history?: string
  unchanged?: boolean
}

interface AgentsMdPromotionFields {
  path: string
  chars: number
  overBudget: boolean
}

export type AgentsMdPromotion =
  | ({ ok: true; unchanged: true } & AgentsMdPromotionFields)
  | ({
      ok: true
      unchanged: false
      diff: TextDiff
      before: AgentsMdOpSnapshot
      after: AgentsMdOpSnapshot
    } & AgentsMdPromotionFields)
  | { ok: false; reason: string }

export function agentsMdHistoryDir(agentHome: string): string {
  return join(agentHome, AGENTS_MD_HISTORY_DIR)
}

export function readAgentsMdRaw(agentHome: string): string | undefined {
  try {
    return readFileSync(agentsMdPath(agentHome), "utf8")
  } catch {
    return undefined
  }
}

export function agentsMdBudget(): number {
  return PROMPT_TAIL_AGENTS_MD_MAX_CHARS
}

export function agentsMdOverBudgetReason(chars: number): string {
  return (
    `AGENTS.md would be ${chars} characters and the prompt tail injects at most ` +
    `${PROMPT_TAIL_AGENTS_MD_MAX_CHARS}: merge the section down and promote again (nothing was written)`
  )
}

function normalizeBlocks(text: string): string {
  return text.replace(/\n{3,}/gu, "\n\n").trim()
}

function headingOf(line: string): string | undefined {
  const match = AGENTS_MD_HEADING.exec(line)
  return match === null ? undefined : (match[1] ?? "").trim()
}

export interface AgentsMdMerge {
  text: string
  applied: boolean
  rejected?: string
}

export function mergeAgentsMd(current: string, section: string | undefined, text: string): AgentsMdMerge {
  const body = text.trim()
  if (body === "") return { text: current, applied: false, rejected: "the promoted text is empty" }
  if (/^##\s+/mu.test(body)) {
    return { text: current, applied: false, rejected: "the promoted text carries a `## ` heading: pass it as section instead" }
  }
  const name = (section ?? "").trim()
  if (name === "") {
    const joined = normalizeBlocks(current.trim() === "" ? body : `${current.trimEnd()}\n\n${body}`)
    return joined === current.split("\n").join("\n").trim() ? { text: current, applied: false } : { text: joined, applied: true }
  }
  const lines = current.split("\n")
  const at = lines.findIndex((line) => headingOf(line) === name)
  if (at < 0) {
    const block = `## ${name}\n\n${body}`
    const joined = normalizeBlocks(current.trim() === "" ? block : `${current.trimEnd()}\n\n${block}`)
    return { text: joined, applied: true }
  }
  let end = at + 1
  while (end < lines.length && headingOf(lines[end] ?? "") === undefined) end += 1
  const head = lines.slice(0, at + 1)
  const tail = lines.slice(end)
  const next = [...head, "", ...body.split("\n")]
  if (tail.length > 0) next.push("", ...tail)
  const joined = normalizeBlocks(next.join("\n"))
  return { text: joined, applied: true }
}

function stagedAgentsMdPath(agentHome: string, stagingId: (() => string) | undefined): string {
  const id = stagingId === undefined ? String(Math.floor(Math.random() * 1_000_000)) : stagingId()
  return join(agentHome, `.${AGENTS_MD_FILE}.${process.pid}.${id}.tmp`)
}

function discard(target: string): void {
  try {
    rmSync(target, { force: true })
  } catch (error) {
    process.stderr.write(`ctrl: could not clean up ${target}: ${errorMessage(error)}\n`)
  }
}

export function writeAgentsMd(
  agentHome: string,
  text: string,
  now: Date = new Date(),
  opts: { stagingId?: () => string } = {},
): AgentsMdWriteResult {
  const body = text.trim()
  if (body === "") throw new Error("AGENTS.md text must be a non-empty string")
  const file = agentsMdPath(agentHome)
  const current = readAgentsMdRaw(agentHome)
  if (current !== undefined && current.trim() === body) return { path: file, unchanged: true }
  const history = stashHistory(agentsMdHistoryDir(agentHome), current, now)
  mkdirSync(agentHome, { recursive: true })
  const staged = stagedAgentsMdPath(agentHome, opts.stagingId)
  try {
    writeFileSync(staged, `${body}\n`)
    renameSync(staged, file)
  } catch (error) {
    discard(staged)
    if (history !== undefined) discard(history)
    throw error
  }
  trimHistory(agentsMdHistoryDir(agentHome), MAX_AGENTS_MD_HISTORY)
  return history === undefined ? { path: file } : { path: file, history }
}

export function restoreAgentsMdSnapshot(agentHome: string, snapshot: AgentsMdOpSnapshot, now: Date): void {
  if (snapshot.created === true || snapshot.text.trim() === "") {
    rmSync(agentsMdPath(agentHome), { force: true })
    return
  }
  writeAgentsMd(agentHome, snapshot.text, now)
}

export function promoteToAgentsMd(input: AgentsMdPromotionInput): AgentsMdPromotion {
  const read = input.read ?? readAgentsMdRaw
  const beforeText = (read(input.agentHome) ?? "").trim()
  const merged = mergeAgentsMd(beforeText, input.section, input.text)
  if (merged.rejected !== undefined) return { ok: false, reason: `AGENTS.md promote refused: ${merged.rejected}` }
  const next = merged.text.trim()
  if (next === beforeText) {
    const path = agentsMdPath(input.agentHome)
    const chars = charLength(beforeText)
    return { ok: true, unchanged: true, path, chars, overBudget: chars > PROMPT_TAIL_AGENTS_MD_MAX_CHARS }
  }
  const chars = charLength(next)
  if (chars > PROMPT_TAIL_AGENTS_MD_MAX_CHARS) {
    return { ok: false, reason: agentsMdOverBudgetReason(chars) }
  }
  const path = agentsMdPath(input.agentHome)
  const settled = (read(input.agentHome) ?? "").trim()
  if (settled !== beforeText) {
    return {
      ok: false,
      reason:
        `AGENTS.md changed underneath this promotion: this step was computed on ${charLength(beforeText)} characters and ` +
        `the file holds ${charLength(settled)} now, so writing it would drop that text: read the file again and retry`,
    }
  }
  const diff = textDiff(beforeText, next)
  try {
    const written = writeAgentsMd(
      input.agentHome,
      next,
      input.now,
      input.stagingId === undefined ? {} : { stagingId: input.stagingId },
    )
    if (written.unchanged === true) {
      return { ok: true, unchanged: true, path, chars: charLength(beforeText), overBudget: charLength(beforeText) > PROMPT_TAIL_AGENTS_MD_MAX_CHARS }
    }
  } catch (error) {
    return { ok: false, reason: `AGENTS.md write failed: ${errorMessage(error)}` }
  }
  const section = (input.section ?? "").trim()
  return {
    ok: true,
    unchanged: false,
    path,
    chars,
    overBudget: false,
    diff,
    before: {
      snapshot: "agents_md",
      path,
      chars: charLength(beforeText),
      section: section === "" ? null : section,
      text: beforeText,
      ...(beforeText === "" ? { created: true } : {}),
    },
    after: {
      snapshot: "agents_md",
      path,
      chars,
      section: section === "" ? null : section,
      text: next,
      diff,
    },
  }
}
