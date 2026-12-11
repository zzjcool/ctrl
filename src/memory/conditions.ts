import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import {
  DEFAULT_CONDITION_COMMANDS,
  DEFAULT_CONDITION_COMMAND_TIMEOUT_MS,
  DEFAULT_CONDITION_HTTP_TIMEOUT_MS,
  FOCUS_CONDITIONS_DDL,
  commandPlan,
  commandVerdict,
  conditionFromRow,
  conditionRefsIn,
  conditionTally,
  httpVerdict,
  patternVerdict,
  probeCondition as probeConditionIn,
  probeTargets,
  probeTimeout,
} from "../kernel/ask/conditions.ts"
import type {
  ConditionOutcome,
  ConditionProbeResult,
  ConditionProbes,
  ConditionRef,
  ConditionState,
} from "../kernel/ask/conditions.ts"
import { errorMessage } from "../shared/strings.ts"

export {
  CONDITION_CHECKS,
  CONDITION_MAX_TARGET_CHARS,
  CONDITION_UNCHECKED,
  DEFAULT_CONDITION_COMMANDS,
  DEFAULT_CONDITION_COMMAND_TIMEOUT_MS,
  DEFAULT_CONDITION_HTTP_TIMEOUT_MS,
  FOCUS_CONDITIONS_TABLE,
  commandAllowed,
  conditionKey,
  isConditionCheck,
  isConditionRef,
  parseConditionCommand,
} from "../kernel/ask/conditions.ts"
export type {
  ConditionCheck,
  ConditionOutcome,
  ConditionProbeResult,
  ConditionRef,
  ConditionState,
} from "../kernel/ask/conditions.ts"

export interface ConditionProbeOptions {
  now?: Date
  fetch?: typeof fetch
  runCommand?: (argv: string[]) => Promise<number>
  commandAllowlist?: readonly string[]
  httpTimeoutMs?: number
  commandTimeoutMs?: number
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
    return row === undefined ? undefined : conditionFromRow(row)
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
    return rows.map(conditionFromRow)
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

export function pendingConditionRefs(db: DatabaseSync): ConditionRef[] {
  let rows: unknown[]
  try {
    rows = db
      .prepare("SELECT blocked_by FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')")
      .all() as unknown[]
  } catch {
    return []
  }
  return conditionRefsIn(rows)
}

export async function evaluatePendingConditions(
  db: DatabaseSync,
  opts: ConditionProbeOptions = {},
): Promise<ConditionProbeResult> {
  const now = opts.now ?? new Date()
  const probes = probesFor(opts)
  const states: ConditionState[] = []
  for (const ref of probeTargets(pendingConditionRefs(db))) {
    const state = await probeConditionIn(ref, now, probes)
    writeConditionState(db, state)
    states.push(state)
  }
  return conditionTally(states)
}

export function probeCondition(
  ref: ConditionRef,
  now: Date = new Date(),
  opts: ConditionProbeOptions = {},
): Promise<ConditionState> {
  return probeConditionIn(ref, now, probesFor(opts))
}

function probesFor(opts: ConditionProbeOptions): ConditionProbes {
  return {
    file: (ref) => probeFile(ref),
    http: (ref) => probeHttp(ref, opts),
    command: (ref) => probeCommand(ref, opts),
  }
}

export function probeFile(ref: ConditionRef): ConditionOutcome {
  if (!existsSync(ref.target)) return { met: false, detail: "missing" }
  return patternVerdict(() => readText(ref.target), ref.expect)
}

function readText(target: string): string | undefined {
  try {
    return readFileSync(target, "utf8")
  } catch {
    return undefined
  }
}

export async function probeHttp(ref: ConditionRef, opts: ConditionProbeOptions = {}): Promise<ConditionOutcome> {
  const fetchImpl = opts.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== "function") return { met: false, detail: "no-fetch" }
  const timeout = probeTimeout(opts.httpTimeoutMs, DEFAULT_CONDITION_HTTP_TIMEOUT_MS)
  try {
    const response = await fetchImpl(ref.target, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    })
    const status = response.status
    const body = await response.text()
    return httpVerdict(status, body, ref.expect)
  } catch (error) {
    return { met: false, detail: errorMessage(error) }
  }
}

export async function probeCommand(ref: ConditionRef, opts: ConditionProbeOptions = {}): Promise<ConditionOutcome> {
  const allowlist = opts.commandAllowlist ?? DEFAULT_CONDITION_COMMANDS
  const plan = commandPlan(ref, allowlist)
  if (plan.refusal !== undefined) return plan.refusal
  const timeout = probeTimeout(opts.commandTimeoutMs, DEFAULT_CONDITION_COMMAND_TIMEOUT_MS)
  const runner = opts.runCommand ?? ((command: string[]) => runProcess(command, timeout))
  let code = -1
  try {
    code = await runner(plan.argv)
  } catch (error) {
    return { met: false, detail: errorMessage(error) }
  }
  return commandVerdict(code)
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
