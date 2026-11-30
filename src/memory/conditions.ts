import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { isRecord } from "./events.ts"

export const CONDITION_CHECKS = ["signal", "file", "http", "command"] as const
export type ConditionCheck = (typeof CONDITION_CHECKS)[number]

export interface ConditionRef {
  kind: "condition"
  check: ConditionCheck
  target: string
  expect?: string
}

export const FOCUS_CONDITIONS_TABLE = "focus_conditions"

const FOCUS_CONDITIONS_DDL = `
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

export const CONDITION_SIGNAL_DETAIL = "signal received"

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

export interface ConditionProbeOptions {
  now?: Date
  fetch?: typeof fetch
  runCommand?: (argv: string[]) => Promise<number>
  commandAllowlist?: readonly string[]
  httpTimeoutMs?: number
  commandTimeoutMs?: number
}

export interface ConditionProbeResult {
  checked: number
  met: number
  states: ConditionState[]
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

export function ensureFocusConditionsTable(db: DatabaseSync): void {
  db.exec(FOCUS_CONDITIONS_DDL)
}

export function readConditionState(db: DatabaseSync, key: string): ConditionState | undefined {
  try {
    const row = db
      .prepare(
        "SELECT condition_key, check_kind, target, expect, met, detail, checked_at FROM focus_conditions WHERE condition_key = ?",
      )
      .get(key)
    return row === undefined ? undefined : mapConditionRow(row)
  } catch {
    return undefined
  }
}

export function listConditionStates(db: DatabaseSync): ConditionState[] {
  try {
    const rows = db
      .prepare(
        "SELECT condition_key, check_kind, target, expect, met, detail, checked_at FROM focus_conditions ORDER BY condition_key",
      )
      .all() as unknown[]
    return rows.map(mapConditionRow)
  } catch {
    return []
  }
}

export function writeConditionState(db: DatabaseSync, state: ConditionState): ConditionState {
  ensureFocusConditionsTable(db)
  db.prepare(
    "INSERT INTO focus_conditions(condition_key, check_kind, target, expect, met, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(condition_key) DO UPDATE SET met = excluded.met, detail = excluded.detail, checked_at = excluded.checked_at",
  ).run(
    state.key,
    state.check,
    state.target,
    state.expect ?? null,
    state.met ? 1 : 0,
    state.detail,
    state.checkedAt,
  )
  return state
}

export function markConditionSignal(db: DatabaseSync, name: string, now: Date = new Date()): ConditionState[] {
  const target = name.trim()
  if (target === "") return []
  ensureFocusConditionsTable(db)
  const stamp = now.toISOString()
  const bareKey = conditionKey({ check: "signal", target })
  const rows = db
    .prepare("SELECT condition_key, check_kind, target, expect FROM focus_conditions WHERE check_kind = 'signal' AND target = ?")
    .all(target) as Array<Record<string, unknown>>
  const states: ConditionState[] = [
    writeConditionState(db, {
      key: bareKey,
      check: "signal",
      target,
      met: true,
      detail: CONDITION_SIGNAL_DETAIL,
      checkedAt: stamp,
    }),
  ]
  for (const row of rows) {
    const key = String(row.condition_key ?? "")
    if (key === bareKey) continue
    const expect = typeof row.expect === "string" && row.expect !== "" ? row.expect : undefined
    states.push(
      writeConditionState(db, {
        key,
        check: "signal",
        target,
        ...(expect === undefined ? {} : { expect }),
        met: true,
        detail: CONDITION_SIGNAL_DETAIL,
        checkedAt: stamp,
      }),
    )
  }
  return states
}

export function pendingConditionRefs(db: DatabaseSync): ConditionRef[] {
  let rows: unknown[]
  try {
    rows = db
      .prepare("SELECT blocked_by FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')")
      .all() as unknown[]
  } catch {
    return []
  }
  const out: ConditionRef[] = []
  const seen = new Set<string>()
  for (const raw of rows) {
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

function parseConditionRefs(raw: unknown): ConditionRef[] {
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

export async function evaluatePendingConditions(
  db: DatabaseSync,
  opts: ConditionProbeOptions = {},
): Promise<ConditionProbeResult> {
  const now = opts.now ?? new Date()
  const refs = pendingConditionRefs(db).filter((ref) => ref.check !== "signal")
  const states: ConditionState[] = []
  for (const ref of refs) {
    const state = await probeCondition(ref, now, opts)
    writeConditionState(db, state)
    states.push(state)
  }
  return { checked: states.length, met: states.filter((state) => state.met).length, states }
}

export async function probeCondition(
  ref: ConditionRef,
  now: Date = new Date(),
  opts: ConditionProbeOptions = {},
): Promise<ConditionState> {
  const key = conditionKey(ref)
  const stamp = now.toISOString()
  const base = { key, check: ref.check, target: ref.target, ...(ref.expect === undefined ? {} : { expect: ref.expect }) }
  if (ref.check === "signal") {
    return { ...base, met: false, detail: CONDITION_UNCHECKED, checkedAt: stamp }
  }
  if (ref.check === "file") {
    const { met, detail } = probeFile(ref)
    return { ...base, met, detail, checkedAt: stamp }
  }
  if (ref.check === "http") {
    const { met, detail } = await probeHttp(ref, opts)
    return { ...base, met, detail, checkedAt: stamp }
  }
  const { met, detail } = await probeCommand(ref, opts)
  return { ...base, met, detail, checkedAt: stamp }
}

export function probeFile(ref: ConditionRef): { met: boolean; detail: string } {
  if (!existsSync(ref.target)) return { met: false, detail: "missing" }
  if (ref.expect === undefined || ref.expect === "") return { met: true, detail: "found" }
  let text = ""
  try {
    text = readFileSync(ref.target, "utf8")
  } catch {
    return { met: false, detail: "unreadable" }
  }
  let pattern: RegExp
  try {
    pattern = new RegExp(ref.expect)
  } catch {
    return { met: false, detail: "invalid-expect" }
  }
  return pattern.test(text) ? { met: true, detail: "matched" } : { met: false, detail: "no match" }
}

export async function probeHttp(
  ref: ConditionRef,
  opts: ConditionProbeOptions = {},
): Promise<{ met: boolean; detail: string }> {
  const fetchImpl = opts.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== "function") return { met: false, detail: "no-fetch" }
  const timeout = Math.max(1, Math.trunc(opts.httpTimeoutMs ?? DEFAULT_CONDITION_HTTP_TIMEOUT_MS))
  let status = 0
  let body = ""
  try {
    const response = await fetchImpl(ref.target, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    })
    status = response.status
    body = await response.text()
  } catch (error) {
    return { met: false, detail: errorMessage(error) }
  }
  const expect = (ref.expect ?? "").trim()
  if (expect === "") return { met: status >= 200 && status < 300, detail: `HTTP ${status}` }
  const exact = /^(?:status:)?(\d{3})$/i.exec(expect)
  if (exact !== null) return { met: status === Number(exact[1]), detail: `HTTP ${status}` }
  if (expect.toLowerCase().startsWith("json:")) {
    const path = expect.slice("json:".length).trim()
    const found = jsonPath(body, path)
    return { met: found !== undefined && found !== false && found !== null && found !== "", detail: `HTTP ${status}` }
  }
  let pattern: RegExp
  try {
    pattern = new RegExp(expect)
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

export async function probeCommand(
  ref: ConditionRef,
  opts: ConditionProbeOptions = {},
): Promise<{ met: boolean; detail: string }> {
  const argv = parseConditionCommand(ref.target)
  if (argv === undefined) return { met: false, detail: "refused-target" }
  const allowlist = opts.commandAllowlist ?? DEFAULT_CONDITION_COMMANDS
  if (!commandAllowed(argv, allowlist)) return { met: false, detail: `command not allowed: ${argv[0] ?? ""}` }
  const timeout = Math.max(1, Math.trunc(opts.commandTimeoutMs ?? DEFAULT_CONDITION_COMMAND_TIMEOUT_MS))
  const runner = opts.runCommand ?? ((command: string[]) => runProcess(command, timeout))
  let code = -1
  try {
    code = await runner(argv)
  } catch (error) {
    return { met: false, detail: errorMessage(error) }
  }
  return code === 0 ? { met: true, detail: "exit=0" } : { met: false, detail: `exit=${code}` }
}

function runProcess(argv: string[], timeoutMs: number): Promise<number> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (code: number): void => {
      if (settled) return
      settled = true
      resolve(code)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(argv[0] as string, argv.slice(1), { shell: false, stdio: "ignore", timeout: timeoutMs })
    } catch {
      finish(-1)
      return
    }
    child.on("error", () => finish(-1))
    child.on("exit", (code, signal) => finish(signal === null && typeof code === "number" ? code : -1))
  })
}

function mapConditionRow(raw: unknown): ConditionState {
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
