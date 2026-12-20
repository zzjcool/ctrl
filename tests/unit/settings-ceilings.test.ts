import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import {
  MAX_TIMER_MS,
  SDK_MAX_TOKENS_CEILING,
  SETTING_AMOUNT_CEILING,
  SETTING_COUNT_CEILING,
  SETTING_PERCENT_CEILING,
  SETTING_ROW_CEILING,
  SETTING_TOKEN_CEILING,
} from "../../src/settings/limits.ts"
import { SETTING_SPECS, settingSpec } from "../../src/settings/registry.ts"
import { getIntSetting } from "../../src/settings/settings.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

const GUARDS: ReadonlyArray<[string, number]> = [
  ["MAX_TIMER_MS", MAX_TIMER_MS],
  ["SDK_MAX_TOKENS_CEILING", SDK_MAX_TOKENS_CEILING],
  ["SETTING_AMOUNT_CEILING", SETTING_AMOUNT_CEILING],
  ["SETTING_COUNT_CEILING", SETTING_COUNT_CEILING],
  ["SETTING_PERCENT_CEILING", SETTING_PERCENT_CEILING],
  ["SETTING_ROW_CEILING", SETTING_ROW_CEILING],
  ["SETTING_TOKEN_CEILING", SETTING_TOKEN_CEILING],
]

const INT_SPECS = SETTING_SPECS.filter((spec) => spec.kind === "int")

const RELEASED: ReadonlyArray<[string, number]> = [
  ["maxQueuedJobs", 50],
  ["jobTimeoutMinutes", 240],
  ["stallMinutes", 120],
  ["stallGraceMs", 600_000],
  ["durableResumeTimeoutMs", 600_000],
  ["heartbeatIdleMinutes", 1_440],
  ["heartbeatMaxPerDay", 48],
  ["heartbeatTokenBudget", 5_000_000],
  ["schedulerTokenBudget", 20_000_000],
  ["heartbeatTickMs", 3_600_000],
  ["heartbeatSafetyMs", 3_600_000],
  ["dreamIdleMinutes", 1_440],
  ["dreamTickMs", 3_600_000],
  ["schedulerCooldownMs", 3_600_000],
  ["schedulerDebounceMs", 600_000],
  ["schedulerMaxAttemptsPerDay", 200],
  ["maxRelaysPerFocus", 100],
  ["maxSplitFanOut", 50],
  ["maxGoalChildren", 200],
  ["focusResumeMinutes", 1_440],
  ["schedulerTickMs", 3_600_000],
  ["maxSearchChars", 20_000],
  ["maxSearchQueries", 10],
  ["maxPendingAttempts", 10],
  ["maxInboxPending", 256],
  ["noticeReportDebounceMs", 60_000],
  ["pendingRetryMs", 300_000],
  ["jobsListLimit", 200],
  ["jobsListLimitMax", 1_000],
]

afterEach(() => {
  resetSettings()
})

test("every int ceiling is one of the six named guards, so a fresh magic number cannot slip in", () => {
  const values = new Set(GUARDS.map(([, value]) => value))
  for (const spec of INT_SPECS) {
    assert.ok(spec.max !== undefined, `${spec.key} has no ceiling at all`)
    assert.ok(
      values.has(spec.max),
      `${spec.key} uses ${spec.max} as its ceiling, which is not one of [${GUARDS.map(([name]) => name).join(", ")}]; a new hand-picked number belongs in src/settings/limits.ts with a reason, not inline`,
    )
  }
})

test("the default of every int setting sits inside its own range", () => {
  for (const spec of INT_SPECS) {
    const fallback = Number(spec.fallback())
    assert.ok(Number.isInteger(fallback), `${spec.key} has a non-integer default ${fallback}`)
    assert.ok(spec.min !== undefined && spec.max !== undefined, `${spec.key} needs a range`)
    assert.ok(fallback >= (spec.min as number), `${spec.key} default ${fallback} sits below its min ${spec.min}`)
    assert.ok(fallback <= (spec.max as number), `${spec.key} default ${fallback} sits above its max ${spec.max}`)
  }
})

test("the hand-picked ceilings the audit released stay released", () => {
  for (const [key, oldMax] of RELEASED) {
    const spec = settingSpec(key)
    assert.ok(spec?.max !== undefined, `${key} lost its range`)
    assert.ok(
      (spec.max as number) > oldMax,
      `${key} is capped at ${spec.max} again; it was ${oldMax} before the release and that number had no measurement behind it`,
    )
  }
})

test("the API stores the guard itself and clamps one past it, never silently below", () => {
  for (const spec of INT_SPECS) {
    const key = spec.key
    if (key === "jobsListLimit") continue
    const max = spec.max as number
    seedSettings({ [key]: max })
    assert.equal(getIntSetting(key), max, `${key} must store its own ceiling ${max} as passed`)
    seedSettings({ [key]: max + 1 })
    assert.equal(getIntSetting(key), max, `${key} must clamp ${max + 1} to ${max}, not to some smaller number`)
    seedSettings({ [key]: spec.min as number })
    assert.equal(getIntSetting(key), spec.min, `${key} must store its own floor ${spec.min} as passed`)
  }
  seedSettings({ jobsListLimitMax: SETTING_ROW_CEILING, jobsListLimit: SETTING_ROW_CEILING })
  assert.equal(getIntSetting("jobsListLimit"), SETTING_ROW_CEILING, "the row ceiling is reachable through both limits")
})
