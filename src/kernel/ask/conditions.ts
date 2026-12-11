import { CONDITION_CHECKS } from "../focus/types.ts"
import type { ConditionCheck } from "../focus/types.ts"

export { CONDITION_CHECKS } from "../focus/types.ts"
export type { ConditionCheck } from "../focus/types.ts"

export interface ConditionRef {
  kind: "condition"
  check: ConditionCheck
  target: string
  expect?: string
}

export const FOCUS_CONDITIONS_TABLE = "focus_conditions"

export const FOCUS_CONDITIONS_DDL = `
CREATE TABLE IF NOT EXISTS focus_conditions (
  condition_key TEXT PRIMARY KEY,
  check_kind TEXT NOT NULL,
  target TEXT NOT NULL,
  expect TEXT,
  met INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  checked_at TEXT
);
`

export const CONDITION_UNCHECKED = "unchecked"

export const DEFAULT_CONDITION_HTTP_TIMEOUT_MS = 5_000

export const DEFAULT_CONDITION_COMMAND_TIMEOUT_MS = 5_000

export const CONDITION_MAX_TARGET_CHARS = 500

export const DEFAULT_CONDITION_COMMANDS = ["true", "test", "git", "npm", "node", "pnpm", "tsc"] as const

const SHELL_META = /[;&|<>$(){}\\\n\r]/

export interface ConditionState {
  key: string
  check: ConditionCheck
  target: string
  expect?: string
  met: boolean
  detail: string
  checkedAt: string
}

export interface ConditionOutcome {
  met: boolean
  detail: string
}

export interface ConditionProbes {
  file: (ref: ConditionRef) => ConditionOutcome
  http: (ref: ConditionRef) => Promise<ConditionOutcome>
  command: (ref: ConditionRef) => Promise<ConditionOutcome>
}

export interface ConditionProbeResult {
  checked: number
  met: number
  states: ConditionState[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isConditionCheck(value: unknown): value is ConditionCheck {
  return typeof value === "string" && (CONDITION_CHECKS as readonly string[]).includes(value)
}

export function conditionKey(input: { check: ConditionCheck; target: string; expect?: string }): string {
  return `${input.check}|${input.target}|${input.expect ?? ""}`
}

export function isConditionRef(value: unknown): value is ConditionRef {
  if (!isRecord(value)) return false
  if (value.kind !== "condition") return false
  return isConditionCheck(value.check) && typeof value.target === "string" && value.target.trim() !== ""
}

export function conditionFromRow(raw: unknown): ConditionState {
  const row = isRecord(raw) ? raw : {}
  const check = isConditionCheck(row.check_kind) ? row.check_kind : "signal"
  const expect = typeof row.expect === "string" && row.expect !== "" ? row.expect : undefined
  return {
    key: typeof row.condition_key === "string" ? row.condition_key : "",
    check,
    target: typeof row.target === "string" ? row.target : "",
    ...(expect === undefined ? {} : { expect }),
    met: Number(row.met ?? 0) === 1,
    detail: typeof row.detail === "string" ? row.detail : CONDITION_UNCHECKED,
    checkedAt: typeof row.checked_at === "string" ? row.checked_at : "",
  }
}

export function parseConditionRefs(raw: unknown): ConditionRef[] {
  if (typeof raw !== "string") return []
  const text = raw.trim()
  if (text === "") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: ConditionRef[] = []
  for (const entry of parsed) {
    if (!isConditionRef(entry)) continue
    const target = entry.target.trim()
    if (target === "" || target.length > CONDITION_MAX_TARGET_CHARS) continue
    const expect = typeof entry.expect === "string" ? entry.expect.trim() : ""
    out.push({ kind: "condition", check: entry.check, target, ...(expect === "" ? {} : { expect }) })
  }
  return out
}

export function conditionRefsIn(raws: readonly unknown[]): ConditionRef[] {
  const out: ConditionRef[] = []
  const seen = new Set<string>()
  for (const raw of raws) {
    const row = isRecord(raw) ? raw : {}
    for (const ref of parseConditionRefs(row.blocked_by)) {
      const key = conditionKey(ref)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(ref)
    }
  }
  return out.sort((left, right) => conditionKey(left).localeCompare(conditionKey(right)))
}

export function conditionState(ref: ConditionRef, outcome: ConditionOutcome, now: Date): ConditionState {
  return {
    key: conditionKey(ref),
    check: ref.check,
    target: ref.target,
    ...(ref.expect === undefined ? {} : { expect: ref.expect }),
    met: outcome.met,
    detail: outcome.detail,
    checkedAt: now.toISOString(),
  }
}

export async function probeCondition(
  ref: ConditionRef,
  now: Date,
  probes: ConditionProbes,
): Promise<ConditionState> {
  const outcome =
    ref.check === "signal"
      ? { met: false, detail: CONDITION_UNCHECKED }
      : ref.check === "file"
        ? probes.file(ref)
        : ref.check === "http"
          ? await probes.http(ref)
          : await probes.command(ref)
  return conditionState(ref, outcome, now)
}

export function probeTargets(refs: readonly ConditionRef[]): ConditionRef[] {
  return refs.filter((ref) => ref.check !== "signal")
}

export function conditionTally(states: readonly ConditionState[]): ConditionProbeResult {
  return { checked: states.length, met: states.filter((state) => state.met).length, states: [...states] }
}

export function probeTimeout(ms: number | undefined, fallback: number): number {
  return Math.max(1, Math.trunc(ms ?? fallback))
}

export function patternVerdict(read: () => string | undefined, expect: string | undefined): ConditionOutcome {
  if (expect === undefined || expect === "") return { met: true, detail: "found" }
  const text = read()
  if (text === undefined) return { met: false, detail: "unreadable" }
  let pattern: RegExp
  try {
    pattern = new RegExp(expect)
  } catch {
    return { met: false, detail: "invalid-expect" }
  }
  return pattern.test(text) ? { met: true, detail: "matched" } : { met: false, detail: "no match" }
}

export function httpVerdict(status: number, body: string, expect: string | undefined): ConditionOutcome {
  const wanted = (expect ?? "").trim()
  if (wanted === "") return { met: status >= 200 && status < 300, detail: `HTTP ${status}` }
  const exact = /^(?:status:)?(\d{3})$/i.exec(wanted)
  if (exact !== null) return { met: status === Number(exact[1]), detail: `HTTP ${status}` }
  if (wanted.toLowerCase().startsWith("json:")) {
    const path = wanted.slice("json:".length).trim()
    const found = jsonPath(body, path)
    return { met: found !== undefined && found !== false && found !== null && found !== "", detail: `HTTP ${status}` }
  }
  let pattern: RegExp
  try {
    pattern = new RegExp(wanted)
  } catch {
    return { met: false, detail: "invalid-expect" }
  }
  return pattern.test(body) ? { met: true, detail: `HTTP ${status}` } : { met: false, detail: `HTTP ${status}` }
}

function jsonPath(body: string, path: string): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (path === "") return parsed
  let cursor: unknown = parsed
  for (const part of path.split(".").filter((entry) => entry !== "")) {
    if (Array.isArray(cursor)) {
      cursor = cursor[Number(part)]
      continue
    }
    if (!isRecord(cursor)) return undefined
    cursor = cursor[part]
  }
  return cursor
}

export function parseConditionCommand(target: string): string[] | undefined {
  if (SHELL_META.test(target)) return undefined
  const argv = target.split(/\s+/).filter((part) => part !== "")
  if (argv.length === 0) return undefined
  return argv
}

export function commandAllowed(argv: string[], allowlist: readonly string[]): boolean {
  const head = argv[0] ?? ""
  const name = head.split("/").pop() ?? ""
  if (name === "") return false
  return allowlist.includes(name)
}

export function commandPlan(
  ref: ConditionRef,
  allowlist: readonly string[],
): { argv: string[]; refusal: ConditionOutcome | undefined } {
  const argv = parseConditionCommand(ref.target)
  if (argv === undefined) return { argv: [], refusal: { met: false, detail: "refused-target" } }
  if (!commandAllowed(argv, allowlist)) return { argv, refusal: { met: false, detail: `command not allowed: ${argv[0] ?? ""}` } }
  return { argv, refusal: undefined }
}

export function commandVerdict(code: number): ConditionOutcome {
  return code === 0 ? { met: true, detail: "exit=0" } : { met: false, detail: `exit=${code}` }
}
