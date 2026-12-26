import assert from "node:assert/strict"
import { statSync } from "node:fs"
import { mkdtemp, utimes, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from "../../src/jobs/store.ts"
import {
  DEFAULT_LLM_MODEL,
  DEFAULT_TURN_MODEL,
  MODEL_CHOICES,
  MODEL_INHERIT,
  REASONING_EFFORT_VALUES,
} from "../../src/engine/llm.ts"
import { MAX_SEARCH_CHARS, MAX_SEARCH_QUERIES } from "../../src/settings/defaults.ts"
import { DEFAULT_JOB_TIMEOUT_MINUTES } from "../../src/jobs/limits.ts"
import { DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS, DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS, DEFAULT_WORK_QUEUE_LIMIT } from "../../src/settings/defaults.ts"
import { MAX_TIMER_MS, SETTING_AMOUNT_CEILING, SETTING_COUNT_CEILING } from "../../src/settings/limits.ts"
import { settingSpec } from "../../src/settings/registry.ts"
import { BUILTIN_MODELS, knownModels } from "../../src/settings/models.ts"
import { openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import { clampListLimit } from "../../src/server/job-routes.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import {
  SettingsError,
  clearSettingsCache,
  deleteSetting,
  getIntSetting,
  getSetting,
  isOverridden,
  loadSettings,
  onSettingsChange,
  setSettings,
  settingDbKey,
} from "../../src/settings/settings.ts"
import { rmTree } from "../support/scratch.ts"

const EXPECTED_KEYS = [
  "focusMaxConcurrent",
  "focusMaxPerFocus",
  "workQueueLimit",
  "maxQueuedJobs",
  "jobTimeoutMinutes",
  "stallMinutes",
  "stallGraceMs",
  "durableResumeTimeoutMs",
  "modelsUri",
  "turnModel",
  "dreamModel",
  "schedulerModel",
  "turnEffort",
  "dreamEffort",
  "schedulerEffort",
  "heartbeatIdleMinutes",
  "heartbeatMaxPerDay",
  "heartbeatTokenBudget",
  "heartbeatTickMs",
  "heartbeatSafetyMs",
  "triggersEnabled",
  "triggersTickMs",
  "dreamIdleMinutes",
  "dreamTickMs",
  "focusStallMinutes",
  "maxSearchChars",
  "maxSearchQueries",
  "maxPendingAttempts",
  "maxInboxPending",
  "noticeReportDebounceMs",
  "pendingRetryMs",
  "jobsListLimit",
  "jobsListLimitMax",
  "sdkMaxTokens",
  "codemodeMode",
  "theme",
  "palette",
  "language",
  "timezone",
  "observeMaxWorktrees",
  "observeMaxWorkerTimeoutRatePct",
  "observeMaxLoopLagP99Ms",
  "observeMinCacheHitRatePct",
  "observeMinPromptTokens",
]

const ENUM_KEYS = new Set(["turnModel", "dreamModel", "schedulerModel", "turnEffort", "dreamEffort", "schedulerEffort", "codemodeMode", "theme", "palette", "language"])

const STRING_KEYS = new Set(["modelsUri", "timezone"])

function assertStringSetting(entry: Record<string, unknown>, key: string): void {
  assert.equal(entry.kind, "string", `${key} must stay a string setting`)
  assert.equal(typeof entry.fallback, "string")
  assert.equal(entry.options, undefined)
  assert.equal(entry.min, undefined)
  assert.equal(entry.max, undefined)
  assert.equal(entry.unit, undefined)
}

const SETTING_BLOCK_IDS = ["model", "memory", "jobs", "automation", "observe", "appearance"]

const SETTING_TIERS = ["basic", "advanced"]

const BASIC_SETTING_KEYS = ["focusMaxConcurrent", "focusMaxPerFocus", "workQueueLimit", "turnModel", "turnEffort", "maxSearchChars", "theme", "palette", "language", "observeMaxWorktrees", "observeMaxWorkerTimeoutRatePct", "observeMaxLoopLagP99Ms", "observeMinCacheHitRatePct", "observeMinPromptTokens"]

const OBSERVE_THRESHOLD_SPECS = [
  { key: "observeMaxWorktrees", label: "滞留 worktree 上限", unit: "个", fallback: 10, min: 0, max: 999 },
  { key: "observeMaxWorkerTimeoutRatePct", label: "worker 超时率上限", unit: "%", fallback: 25, min: 0, max: 100 },
  { key: "observeMaxLoopLagP99Ms", label: "event loop P99 卡顿阈值", unit: "毫秒", fallback: 500, min: 0, max: 2_147_483_647 },
  { key: "observeMinCacheHitRatePct", label: "提示缓存命中率下限", unit: "%", fallback: 20, min: 0, max: 100 },
  { key: "observeMinPromptTokens", label: "缓存命中率判定最小 prompt", unit: "token", fallback: 20_000, min: 0, max: 1_000_000 },
] as const

function scratchDb(): DatabaseSync {
  clearSettingsCache()
  return openMemoryDb(":memory:")
}

function storedRows(db: DatabaseSync): Array<[unknown, unknown]> {
  const rows = db.prepare("SELECT key, value FROM meta WHERE substr(key, 1, 8) = 'setting.'").all() as Array<
    Record<string, unknown>
  >
  return rows.map((row) => [row.key, row.value])
}

function settingsEntry(reply: Reply, key: string): Record<string, unknown> {
  const settings = reply.json.settings as Array<Record<string, unknown>>
  const found = settings.find((entry) => entry.key === key)
  if (found === undefined) throw new Error(`/api/settings has no ${key}`)
  return found
}

const MISSING_ROOT = path.join(tmpdir(), "ctrl-settings-models-that-do-not-exist")

function modelUnion(...groups: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(groups.flat().filter((name) => name !== ""))].sort()
}

function rejected(status: number): (error: unknown) => boolean {
  return (error: unknown) => error instanceof SettingsError && error.status === status
}

function fakeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

interface Reply {
  status: number
  json: Record<string, unknown>
}

async function callSettingsUrl(
  db: DatabaseSync | undefined,
  method: string,
  url: string,
  body?: unknown,
): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const ctx = { memory: { handle: () => db } } as unknown as AppContext
  await handleApiRequest(fakeRequest(method, url, body), raw as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
}

async function callSettings(db: DatabaseSync | undefined, method: string, body?: unknown): Promise<Reply> {
  return callSettingsUrl(db, method, "/api/settings", body)
}

test("every setting belongs to exactly one block and one tier", async () => {
  const db = scratchDb()
  try {
    const reply = await callSettings(db, "GET")
    assert.equal(reply.status, 200)
    const settings = reply.json.settings as Array<Record<string, unknown>>
    assert.deepEqual(settings.map((entry) => entry.key), EXPECTED_KEYS)

    const blocks = new Map<string, string[]>()
    for (const entry of settings) {
      const block = String(entry.block)
      assert.equal(SETTING_BLOCK_IDS.includes(block), true, `${String(entry.key)} has an unknown block ${block}`)
      assert.equal(SETTING_TIERS.includes(String(entry.tier)), true, `${String(entry.key)} has an unknown tier`)
      const seen = blocks.get(block) ?? []
      seen.push(String(entry.key))
      blocks.set(block, seen)
    }
    assert.deepEqual([...blocks.keys()].sort(), [...SETTING_BLOCK_IDS].sort(), "every block must own at least one setting")
    const assigned = [...blocks.values()].flat()
    assert.equal(assigned.length, EXPECTED_KEYS.length)
    assert.equal(new Set(assigned).size, EXPECTED_KEYS.length, "a setting may live in one block only")

    const basic = settings.filter((entry) => entry.tier === "basic").map((entry) => String(entry.key))
    assert.deepEqual(basic, BASIC_SETTING_KEYS, "the basic tier must stay exactly these keys")
    assert.deepEqual(
      settings.filter((entry) => entry.block === "appearance").map((entry) => String(entry.tier)),
      ["basic", "basic", "basic"],
      "外观 must never be an empty panel behind 显示高级配置",
    )
    for (const entry of settings) {
      if (entry.tier === "basic") continue
      assert.equal(entry.tier, "advanced", `${String(entry.key)} must be either basic or advanced`)
    }
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a written setting takes effect in the same process without rebuilding anything", () => {
  const db = scratchDb()
  try {
    assert.equal(getSetting("maxSearchChars"), MAX_SEARCH_CHARS)
    setSettings(db, { maxSearchChars: 3_000 })
    assert.equal(getSetting("maxSearchChars"), 3_000)
    assert.equal(getIntSetting("maxSearchChars"), 3_000)
    assert.equal(readMeta(db, settingDbKey("maxSearchChars")), "3000")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("an out of range value is clamped, stored clamped and reported as clamped", () => {
  const db = scratchDb()
  try {
    const written = setSettings(db, { maxSearchChars: SETTING_AMOUNT_CEILING + 1 })
    assert.equal(getSetting("maxSearchChars"), SETTING_AMOUNT_CEILING)
    assert.deepEqual(written.clamped, [{ key: "maxSearchChars", requested: SETTING_AMOUNT_CEILING + 1, applied: SETTING_AMOUNT_CEILING }])
    assert.equal(readMeta(db, settingDbKey("maxSearchChars")), String(SETTING_AMOUNT_CEILING))
    assert.equal(storedRows(db).length, 1)
    assert.deepEqual(storedRows(db), [["setting.maxSearchChars", String(SETTING_AMOUNT_CEILING)]])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a setting that was never written falls back to the constant, and a delete returns to it", () => {
  const db = scratchDb()
  try {
    assert.equal(getSetting("maxSearchChars"), MAX_SEARCH_CHARS)
    assert.equal(getSetting("jobsListLimit"), DEFAULT_LIST_LIMIT)
    assert.equal(getSetting("jobsListLimitMax"), MAX_LIST_LIMIT)
    setSettings(db, { maxSearchChars: 2_000 })
    assert.equal(getSetting("maxSearchChars"), 2_000)
    deleteSetting(db, "maxSearchChars")
    assert.equal(getSetting("maxSearchChars"), MAX_SEARCH_CHARS)
    assert.equal(readMeta(db, settingDbKey("maxSearchChars")), undefined)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a setting outside the registry is rejected and never reaches the database", async () => {
  const db = scratchDb()
  try {
    for (const name of ["devMode", "SDK_CONTEXT_WINDOW", "protectedPaths", "setting.devMode"]) {
      assert.throws(() => setSettings(db, { [name]: true }), rejected(400), `${name} must not be writable`)
    }
    assert.throws(() => setSettings(db, { maxSearchChars: 2, devMode: true }), rejected(400))
    assert.equal(readMeta(db, settingDbKey("devMode")), undefined)
    assert.equal(readMeta(db, settingDbKey("SDK_CONTEXT_WINDOW")), undefined)
    assert.equal(readMeta(db, settingDbKey("protectedPaths")), undefined)
    assert.equal(readMeta(db, settingDbKey("maxSearchChars")), undefined, "a rejected patch must not write the valid keys either")
    assert.deepEqual(storedRows(db), [])

    const reply = await callSettings(db, "POST", { values: { devMode: true } })
    assert.equal(reply.status, 400)
    assert.equal(typeof reply.json.error, "string")
    assert.equal(readMeta(db, settingDbKey("devMode")), undefined)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a value that is not a number is rejected and nothing is written", async () => {
  const db = scratchDb()
  try {
    assert.throws(() => setSettings(db, { maxSearchChars: "abc" }), rejected(400))
    assert.throws(() => setSettings(db, { maxSearchChars: [] }), rejected(400))
    assert.throws(() => setSettings(db, { maxSearchChars: true }), rejected(400))
    assert.deepEqual(storedRows(db), [])

    const reply = await callSettings(db, "POST", { values: { maxSearchChars: "abc" } })
    assert.equal(reply.status, 400)
    assert.equal(typeof reply.json.error, "string")
    assert.deepEqual(storedRows(db), [])

    const untyped = await callSettings(db, "POST", { maxSearchChars: 1 })
    assert.equal(untyped.status, 400)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the job list default can never exceed the list hard cap", () => {
  const db = scratchDb()
  try {
    setSettings(db, { jobsListLimitMax: 10 })
    assert.equal(getIntSetting("jobsListLimitMax"), 10)

    const clamped = setSettings(db, { jobsListLimit: 50 })
    assert.equal(getIntSetting("jobsListLimit"), 10)
    assert.deepEqual(clamped.clamped, [{ key: "jobsListLimit", requested: 50, applied: 10 }])
    assert.equal(readMeta(db, settingDbKey("jobsListLimit")), "10")
    assert.equal(clampListLimit(null), 10)
    assert.equal(clampListLimit("50"), 10)
    assert.equal(clampListLimit("3"), 3)

    clearSettingsCache()
    loadSettings(db)
    const both = setSettings(db, { jobsListLimit: 80, jobsListLimitMax: 6 })
    assert.equal(getIntSetting("jobsListLimit"), 6)
    assert.equal(getIntSetting("jobsListLimitMax"), 6)
    assert.deepEqual(both.clamped, [{ key: "jobsListLimit", requested: 80, applied: 6 }])
    assert.equal(readMeta(db, settingDbKey("jobsListLimit")), "6")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("GET /api/settings returns the full spec of every setting", async () => {
  const db = scratchDb()
  try {
    const reply = await callSettings(db, "GET")
    assert.equal(reply.status, 200)
    const settings = reply.json.settings as Array<Record<string, unknown>>
    assert.equal(Array.isArray(settings), true)
    assert.deepEqual(
      settings.map((entry) => entry.key),
      EXPECTED_KEYS,
    )
    for (const entry of settings) {
      const key = String(entry.key)
      assert.equal(typeof entry.group, "string")
      assert.equal(SETTING_BLOCK_IDS.includes(String(entry.block)), true, `${key} has an unknown block ${String(entry.block)}`)
      assert.equal(SETTING_TIERS.includes(String(entry.tier)), true, `${key} has an unknown tier ${String(entry.tier)}`)
      assert.equal(typeof entry.label, "string")
      assert.equal((entry.label as string).length > 0, true, `${key} needs a label`)
      assert.equal(typeof entry.notes, "string")
      assert.equal((entry.notes as string).length > 40, true, `${key} needs real notes`)
      assert.match(entry.notes as string, /默认/, `${key} notes must name the default`)
      assert.equal(entry.overridden, false)
      assert.equal(entry.value, entry.fallback)
      if (ENUM_KEYS.has(key)) {
        assert.equal(entry.kind, "enum")
        assert.equal(typeof entry.fallback, "string")
        assert.equal(Array.isArray(entry.options), true, `${key} needs options`)
        assert.equal((entry.options as string[]).includes(String(entry.fallback)), true, `${key} fallback must be an option`)
        assert.equal(entry.min, undefined)
        assert.equal(entry.max, undefined)
        assert.equal(entry.unit, undefined)
        continue
      }
      if (STRING_KEYS.has(key)) {
        assertStringSetting(entry, key)
        continue
      }
      assert.equal(entry.kind, "int")
      assert.match(entry.notes as string, /调大/, `${key} notes must say what raising it does`)
      assert.match(entry.notes as string, /调小/, `${key} notes must say what lowering it does`)
      assert.equal(typeof entry.fallback, "number")
      assert.equal(typeof entry.min, "number")
      assert.equal(typeof entry.max, "number")
      assert.equal(typeof entry.unit, "string")
    }
    const byKey = new Map(settings.map((entry) => [String(entry.key), entry]))
    assert.equal(byKey.get("jobsListLimit")?.fallback, DEFAULT_LIST_LIMIT)
    assert.equal(byKey.get("jobsListLimitMax")?.fallback, MAX_LIST_LIMIT)
    assert.equal(byKey.get("pendingRetryMs")?.restartRequired, true)
    assert.equal(byKey.get("heartbeatTickMs")?.restartRequired, true)
    assert.equal(byKey.get("dreamTickMs")?.restartRequired, true)
    assert.equal(byKey.get("heartbeatIdleMinutes")?.restartRequired, undefined)
    assert.equal(byKey.get("dreamIdleMinutes")?.restartRequired, undefined)
    assert.equal(byKey.get("triggersEnabled")?.fallback, 1)
    assert.equal(byKey.get("triggersEnabled")?.block, "automation")
    assert.equal(byKey.get("triggersTickMs")?.fallback, 15_000)
    assert.equal(byKey.get("triggersTickMs")?.min, 1_000)
    assert.equal(byKey.get("triggersTickMs")?.restartRequired, undefined)
    assert.equal(byKey.get("turnModel")?.fallback, MODEL_INHERIT)
    assert.deepEqual(byKey.get("turnModel")?.options, [...knownModels()])
    assert.deepEqual(byKey.get("dreamModel")?.options, [...knownModels()])
    assert.deepEqual(byKey.get("schedulerModel")?.options, [...knownModels()])
    assert.deepEqual(byKey.get("turnEffort")?.options, [...REASONING_EFFORT_VALUES])
    assert.equal(byKey.get("maxSearchChars")?.restartRequired, undefined)
    assert.deepEqual(storedRows(db), [], "a read must not copy defaults into the database")

    const written = await callSettings(db, "POST", { values: { maxSearchChars: 3_000 } })
    assert.equal(written.status, 200)
    assert.deepEqual(written.json.clamped, [])
    const after = (written.json.settings as Array<Record<string, unknown>>).find((entry) => entry.key === "maxSearchChars")
    assert.equal(after?.value, 3_000)
    assert.equal(after?.fallback, MAX_SEARCH_CHARS)
    assert.equal(after?.overridden, true)
    assert.deepEqual(storedRows(db), [["setting.maxSearchChars", "3000"]])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the concurrency and timeout guards carry the widened ranges and the new defaults", () => {
  assert.equal(settingSpec("maxWorkers"), undefined, "the old worker total setting is removed")
  const focuses = settingSpec("focusMaxConcurrent")
  assert.equal(focuses?.fallback(), DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS)
  assert.deepEqual([focuses?.min, focuses?.max], [0, SETTING_COUNT_CEILING], "0 means unlimited and the ceiling stops typos")
  const workers = settingSpec("focusMaxPerFocus")
  assert.equal(workers?.fallback(), DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS)
  assert.deepEqual([workers?.min, workers?.max], [0, SETTING_COUNT_CEILING], "0 means unlimited and the ceiling stops typos")

  const queue = settingSpec("workQueueLimit")
  assert.equal(queue?.fallback(), DEFAULT_WORK_QUEUE_LIMIT)
  assert.equal(DEFAULT_WORK_QUEUE_LIMIT, 50)
  assert.deepEqual([queue?.min, queue?.max], [1, SETTING_COUNT_CEILING])
  assert.equal(queue?.block, "jobs")
  assert.equal(queue?.tier, "basic")

  const timeout = settingSpec("jobTimeoutMinutes")
  assert.equal(timeout?.fallback(), DEFAULT_JOB_TIMEOUT_MINUTES)
  assert.equal(DEFAULT_JOB_TIMEOUT_MINUTES, 120)
  assert.deepEqual([timeout?.min, timeout?.max], [0, SETTING_AMOUNT_CEILING], "0 turns the hard timeout off, and the ceiling only stops a typed-in typo")

  const triggersEnabled = settingSpec("triggersEnabled")
  assert.equal(triggersEnabled?.fallback(), 1)
  assert.deepEqual([triggersEnabled?.min, triggersEnabled?.max], [0, 1])
  const triggersTick = settingSpec("triggersTickMs")
  assert.equal(triggersTick?.fallback(), 15_000)
  assert.deepEqual([triggersTick?.min, triggersTick?.max], [1_000, MAX_TIMER_MS])
})

test("knownModels falls back to the builtin models when nothing is configured", () => {
  const models = knownModels({}, MISSING_ROOT)
  assert.deepEqual(models, [...MODEL_CHOICES])
  assert.ok(models.length > 0)
  assert.equal(models.includes(MODEL_INHERIT), true)
})

test("knownModels reads CTRL_MODELS, drops blanks and duplicates and keeps inherit first", () => {
  assert.deepEqual(knownModels({ CTRL_MODELS: "beta/two, alpha/one ,beta/two,,alpha/one" }, MISSING_ROOT), [
    MODEL_INHERIT,
    ...modelUnion(["alpha/one", "beta/two"], BUILTIN_MODELS),
  ])
  assert.deepEqual(knownModels({ PI_DURABLE_MODEL: "workbuddy/from-env" }, MISSING_ROOT), [
    MODEL_INHERIT,
    ...modelUnion(["workbuddy/from-env"], BUILTIN_MODELS),
  ])
  assert.deepEqual(knownModels({ CTRL_MODELS: "workbuddy/listed", PI_DURABLE_MODEL: "workbuddy/from-env" }, MISSING_ROOT), [
    MODEL_INHERIT,
    ...modelUnion(["workbuddy/from-env", "workbuddy/listed"], BUILTIN_MODELS),
  ])
})

test("knownModels merges the config list, the environment and the builtin models into one whitelist", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-models-"))
  try {
    await writeFile(
      path.join(root, "config.json"),
      JSON.stringify({ models: ["cfg/two", "cfg/one", 7, "cfg/one"] }),
      "utf8",
    )
    assert.deepEqual(knownModels({ CTRL_MODELS: "env/one", PI_DURABLE_MODEL: "env/two" }, root), [
      MODEL_INHERIT,
      ...modelUnion(["cfg/one", "cfg/two", "env/one", "env/two"], BUILTIN_MODELS),
    ])

    await writeFile(path.join(root, "config.json"), JSON.stringify({ experienceUrl: "http://127.0.0.1:7333/" }), "utf8")
    assert.deepEqual(knownModels({ CTRL_MODELS: "env/one", PI_DURABLE_MODEL: "env/two" }, root), [
      MODEL_INHERIT,
      ...modelUnion(["env/one", "env/two"], BUILTIN_MODELS),
    ])

    await writeFile(path.join(root, "config.json"), "not json {", "utf8")
    assert.deepEqual(knownModels({}, root), [...MODEL_CHOICES])
  } finally {
    await rmTree(root)
  }
})

test("a config list never hides the builtin models, so the two defaults stay writable", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-union-"))
  try {
    await writeFile(path.join(root, "config.json"), JSON.stringify({ models: ["cfg/one", "cfg/two"] }), "utf8")
    const models = knownModels({}, root)
    assert.deepEqual(models, [MODEL_INHERIT, ...modelUnion(["cfg/one", "cfg/two"], BUILTIN_MODELS)])
    for (const builtin of BUILTIN_MODELS) {
      assert.equal(models.includes(builtin), true, `${builtin} is the code default and must stay selectable`)
    }
    assert.equal(models.includes(DEFAULT_TURN_MODEL), true)
    assert.equal(models.includes(DEFAULT_LLM_MODEL), true)
  } finally {
    await rmTree(root)
  }
})

test("a model named by both config.json and the environment is offered once", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-dedupe-"))
  try {
    await writeFile(
      path.join(root, "config.json"),
      JSON.stringify({ models: [DEFAULT_TURN_MODEL, "cfg/one", "cfg/one"] }),
      "utf8",
    )
    const models = knownModels(
      { CTRL_MODELS: `${DEFAULT_LLM_MODEL},cfg/one, cfg/two `, PI_DURABLE_MODEL: DEFAULT_TURN_MODEL },
      root,
    )
    assert.deepEqual(models, [
      MODEL_INHERIT,
      ...modelUnion([DEFAULT_TURN_MODEL, DEFAULT_LLM_MODEL, "cfg/one", "cfg/two"], BUILTIN_MODELS),
    ])
    assert.deepEqual(models.filter((name) => name === DEFAULT_TURN_MODEL), [DEFAULT_TURN_MODEL])
    assert.equal(new Set(models).size, models.length)
  } finally {
    await rmTree(root)
  }
})

test("knownModels is never empty whatever the config and the environment say", async () => {
  const broken = await mkdtemp(path.join(tmpdir(), "ctrl-settings-empty-union-"))
  try {
    await writeFile(path.join(broken, "config.json"), JSON.stringify({ models: [] }), "utf8")
    const roots = [MISSING_ROOT, broken, undefined]
    const envs: NodeJS.ProcessEnv[] = [{}, { CTRL_MODELS: "" }, { CTRL_MODELS: " , ,", PI_DURABLE_MODEL: "  " }]
    for (const root of roots) {
      for (const env of envs) {
        const models = root === undefined ? knownModels(env) : knownModels(env, root)
        assert.equal(models.length > 0, true, `${JSON.stringify(env)} over ${String(root)} must offer something`)
        assert.equal(models[0], MODEL_INHERIT)
        for (const builtin of BUILTIN_MODELS) assert.equal(models.includes(builtin), true)
      }
    }
  } finally {
    await rmTree(broken)
  }
})

test("an unchanged config.json is served from the mtime cache instead of being read again", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-cache-hit-"))
  const configPath = path.join(root, "config.json")
  const frozen = new Date("2026-03-01T00:00:00.000Z")
  try {
    await writeFile(configPath, JSON.stringify({ models: ["cache/aaa"] }), "utf8")
    await utimes(configPath, frozen, frozen)
    const sizeBefore = statSync(configPath).size
    const first = knownModels({}, root)
    assert.equal(first.includes("cache/aaa"), true)

    await writeFile(configPath, JSON.stringify({ models: ["cache/bbb"] }), "utf8")
    await utimes(configPath, frozen, frozen)
    assert.equal(statSync(configPath).size, sizeBefore, "the rewrite keeps the size, so only mtime could reveal it")
    assert.deepEqual(
      knownModels({}, root),
      first,
      "an unchanged size and mtime must hand back the cached list, so no second read happened",
    )
  } finally {
    await rmTree(root)
  }
})

test("a config.json whose mtime moved is read again", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-cache-miss-"))
  const configPath = path.join(root, "config.json")
  const before = new Date("2026-03-01T00:00:00.000Z")
  const after = new Date("2026-03-01T00:00:01.000Z")
  try {
    await writeFile(configPath, JSON.stringify({ models: ["cache/aaa"] }), "utf8")
    await utimes(configPath, before, before)
    assert.equal(knownModels({}, root).includes("cache/aaa"), true)

    await writeFile(configPath, JSON.stringify({ models: ["cache/zzz"] }), "utf8")
    await utimes(configPath, after, after)
    const models = knownModels({}, root)
    assert.equal(models.includes("cache/zzz"), true, "a changed mtime must be a fresh read")
    assert.equal(models.includes("cache/aaa"), false)
    assert.deepEqual(models, [MODEL_INHERIT, ...modelUnion(["cache/zzz"], BUILTIN_MODELS)])
  } finally {
    await rmTree(root)
  }
})

test("a missing config.json answers the builtin models and never throws", () => {
  const root = path.join(tmpdir(), "ctrl-settings-no-config-here")
  const models = knownModels({}, root)
  assert.deepEqual(models, [...MODEL_CHOICES])
  assert.equal(models.includes(MODEL_INHERIT), true)
  assert.equal(knownModels({}, path.join(root, "deeper", "still-missing")).length > 0, true)
})

test("CTRL_MODELS decides what the settings page offers for the model dropdowns", async () => {
  const db = scratchDb()
  const previousRoot = process.env.CTRL_ROOT
  const previousDataDir = process.env.CTRL_DATA_DIR
  const previousModels = process.env.CTRL_MODELS
  process.env.CTRL_ROOT = MISSING_ROOT
  process.env.CTRL_DATA_DIR = MISSING_ROOT
  process.env.CTRL_MODELS = "workbuddy/one,workbuddy/two"
  try {
    const reply = await callSettings(db, "GET")
    assert.equal(reply.status, 200)
    const offered = [MODEL_INHERIT, ...modelUnion(["workbuddy/one", "workbuddy/two"], BUILTIN_MODELS)]
    assert.deepEqual(settingsEntry(reply, "turnModel").options, offered)
    assert.deepEqual(settingsEntry(reply, "dreamModel").options, offered)
    assert.deepEqual(settingsEntry(reply, "schedulerModel").options, offered)
    assert.deepEqual(settingsEntry(reply, "turnEffort").options, [...REASONING_EFFORT_VALUES])
  } finally {
    if (previousRoot === undefined) delete process.env.CTRL_ROOT
    else process.env.CTRL_ROOT = previousRoot
    if (previousDataDir === undefined) delete process.env.CTRL_DATA_DIR
    else process.env.CTRL_DATA_DIR = previousDataDir
    if (previousModels === undefined) delete process.env.CTRL_MODELS
    else process.env.CTRL_MODELS = previousModels
    db.close()
    clearSettingsCache()
  }
})

test("a stored model the whitelist no longer knows still loads and is flagged as unknown", async () => {
  const db = scratchDb()
  try {
    db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run(settingDbKey("turnModel"), "workbuddy/retired-model")
    loadSettings(db)
    assert.equal(getSetting("turnModel"), "workbuddy/retired-model")

    const reply = await callSettings(db, "GET")
    assert.equal(reply.status, 200)
    const entry = settingsEntry(reply, "turnModel")
    assert.equal(entry.value, "workbuddy/retired-model")
    assert.equal(entry.valueUnknown, true)
    assert.equal(entry.overridden, true)
    assert.equal((entry.options as string[]).includes("workbuddy/retired-model"), false)
    assert.equal(settingsEntry(reply, "dreamModel").valueUnknown, undefined)
    assert.equal(settingsEntry(reply, "dreamModel").value, MODEL_INHERIT)
    assert.equal((reply.json.settings as Array<Record<string, unknown>>).length, EXPECTED_KEYS.length)
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a model outside the whitelist is rejected on write even though reads are lenient", async () => {
  const db = scratchDb()
  try {
    const reply = await callSettings(db, "POST", { values: { turnModel: "workbuddy/retired-model" } })
    assert.equal(reply.status, 400)
    assert.match(String(reply.json.error), /must be one of/)
    assert.deepEqual(storedRows(db), [])
    assert.throws(() => setSettings(db, { dreamModel: "gpt-9-turbo" }), rejected(400))
    assert.throws(() => setSettings(db, { schedulerModel: "inherit " }), rejected(400))
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a whitelisted model writes normally", async () => {
  const db = scratchDb()
  try {
    const allowed = knownModels()[1]
    assert.equal(typeof allowed, "string")
    const reply = await callSettings(db, "POST", { values: { schedulerModel: allowed } })
    assert.equal(reply.status, 200)
    assert.equal(settingsEntry(reply, "schedulerModel").value, allowed)
    assert.equal(settingsEntry(reply, "schedulerModel").valueUnknown, undefined)
    assert.equal(getSetting("schedulerModel"), allowed)
    assert.deepEqual(storedRows(db), [["setting.schedulerModel", allowed]])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the settings endpoint refuses bodies it cannot read and methods it does not serve", async () => {
  const db = scratchDb()
  try {
    for (const body of [{}, { values: null }, { values: [1] }, { values: "nope" }, "not json {"]) {
      const reply = await callSettings(db, "POST", body)
      assert.equal(reply.status, 400, `body ${JSON.stringify(body)} must be a 400`)
      assert.equal(typeof reply.json.error, "string")
    }
    const removed = await callSettings(db, "PUT")
    assert.equal(removed.status, 405)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a stored override survives a process restart", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-settings-"))
  const file = path.join(home, "memory.db")
  try {
    const first = openMemoryDb(file)
    clearSettingsCache()
    setSettings(first, { maxSearchChars: 3_000, jobsListLimitMax: 42 })
    first.close()

    clearSettingsCache()
    assert.equal(getSetting("maxSearchChars"), MAX_SEARCH_CHARS)

    const second = openMemoryDb(file)
    try {
      loadSettings(second)
      assert.equal(getSetting("maxSearchChars"), 3_000)
      assert.equal(getSetting("jobsListLimitMax"), 42)
    } finally {
      second.close()
    }
  } finally {
    clearSettingsCache()
  }
})

test("junk rows in the database are ignored instead of leaking into the cache", () => {
  const db = scratchDb()
  try {
    writeMeta(db, settingDbKey("maxSearchChars"), "not-a-number")
    writeMeta(db, settingDbKey("sdkMaxTokens"), "999999999")
    writeMeta(db, settingDbKey("devMode"), "1")
    loadSettings(db)
    assert.equal(getSetting("maxSearchChars"), MAX_SEARCH_CHARS)
    assert.equal(getSetting("sdkMaxTokens"), 65_536)
    assert.equal(readMeta(db, settingDbKey("devMode")), "1")
    assert.throws(() => getSetting("devMode"), rejected(400))
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("DELETE /api/settings?key=maxSearchChars returns that key to the code constant", async () => {
  const db = scratchDb()
  try {
    setSettings(db, { maxSearchChars: 1_200 })
    assert.equal(getSetting("maxSearchChars"), 1_200)
    assert.deepEqual(storedRows(db), [["setting.maxSearchChars", "1200"]])

    const reply = await callSettingsUrl(db, "DELETE", "/api/settings?key=maxSearchChars")
    assert.equal(reply.status, 200)
    const settings = reply.json.settings as Array<Record<string, unknown>>
    assert.equal(settings.length, 1)
    assert.equal(settings[0].key, "maxSearchChars")
    assert.equal(settings[0].value, MAX_SEARCH_CHARS)
    assert.equal(settings[0].fallback, MAX_SEARCH_CHARS)
    assert.equal(settings[0].overridden, false)

    assert.equal(getSetting("maxSearchChars"), MAX_SEARCH_CHARS)
    assert.equal(getIntSetting("maxSearchChars"), MAX_SEARCH_CHARS)
    assert.equal(readMeta(db, settingDbKey("maxSearchChars")), undefined)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("DELETE /api/settings clears every override and leaves no rows behind", async () => {
  const db = scratchDb()
  try {
    setSettings(db, { maxSearchChars: 4, maxSearchQueries: 2, jobsListLimit: 5 })
    writeMeta(db, "theme", "dark")
    assert.equal(storedRows(db).length, 3)

    const reply = await callSettingsUrl(db, "DELETE", "/api/settings")
    assert.equal(reply.status, 200)
    const settings = reply.json.settings as Array<Record<string, unknown>>
    assert.deepEqual(
      settings.map((entry) => entry.key),
      EXPECTED_KEYS,
    )
    for (const entry of settings) {
      assert.equal(entry.overridden, false, `${String(entry.key)} must not stay overridden`)
      assert.equal(entry.value, entry.fallback, `${String(entry.key)} must be back at its fallback`)
    }
    const byKey = new Map(settings.map((entry) => [String(entry.key), entry]))
    assert.equal(byKey.get("maxSearchChars")?.value, MAX_SEARCH_CHARS)
    assert.equal(byKey.get("maxSearchQueries")?.value, MAX_SEARCH_QUERIES)
    assert.equal(getSetting("maxSearchChars"), MAX_SEARCH_CHARS)
    assert.equal(getSetting("maxSearchQueries"), MAX_SEARCH_QUERIES)
    assert.equal(isOverridden("maxSearchChars"), false)
    assert.equal(isOverridden("jobsListLimit"), false)

    assert.deepEqual(storedRows(db), [])
    assert.equal(readMeta(db, "theme"), "dark")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("DELETE /api/settings refuses a key outside the registry and keeps the row", async () => {
  const db = scratchDb()
  try {
    writeMeta(db, settingDbKey("devMode"), "1")

    const reply = await callSettingsUrl(db, "DELETE", "/api/settings?key=devMode")
    assert.equal(reply.status, 400)
    assert.equal(typeof reply.json.error, "string")

    assert.equal(readMeta(db, settingDbKey("devMode")), "1")
    assert.deepEqual(storedRows(db), [["setting.devMode", "1"]])
    assert.throws(() => getSetting("devMode"), rejected(400))
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("DELETE /api/settings refuses a key that no spec knows", async () => {
  const db = scratchDb()
  try {
    setSettings(db, { maxSearchChars: 600 })
    for (const key of ["nonexistent", "setting.maxSearchChars", ""]) {
      const reply = await callSettingsUrl(db, "DELETE", `/api/settings?key=${encodeURIComponent(key)}`)
      assert.equal(reply.status, 400, `key ${JSON.stringify(key)} must be a 400`)
      assert.equal(typeof reply.json.error, "string")
    }
    assert.deepEqual(storedRows(db), [["setting.maxSearchChars", "600"]])
    assert.equal(getSetting("maxSearchChars"), 600)
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("POST /api/settings with a null value deletes one override and clamps nothing", async () => {
  const db = scratchDb()
  try {
    setSettings(db, { maxSearchChars: 900 })
    assert.equal(readMeta(db, settingDbKey("maxSearchChars")), "900")

    const reply = await callSettings(db, "POST", { values: { maxSearchChars: null } })
    assert.equal(reply.status, 200)
    assert.deepEqual(reply.json.clamped, [])
    const entry = (reply.json.settings as Array<Record<string, unknown>>).find((item) => item.key === "maxSearchChars")
    assert.equal(entry?.value, MAX_SEARCH_CHARS)
    assert.equal(entry?.fallback, MAX_SEARCH_CHARS)
    assert.equal(entry?.overridden, false)

    assert.equal(getSetting("maxSearchChars"), MAX_SEARCH_CHARS)
    assert.equal(readMeta(db, settingDbKey("maxSearchChars")), undefined)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("POST /api/settings mixes writes and nulls in one request", async () => {
  const db = scratchDb()
  try {
    setSettings(db, { maxSearchChars: 2_000, maxSearchQueries: 4 })
    assert.deepEqual(
      storedRows(db).sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
      [
        ["setting.maxSearchChars", "2000"],
        ["setting.maxSearchQueries", "4"],
      ],
    )

    const reply = await callSettings(db, "POST", { values: { maxSearchChars: 3_000, maxSearchQueries: null } })
    assert.equal(reply.status, 200)
    assert.deepEqual(reply.json.clamped, [])
    const settings = reply.json.settings as Array<Record<string, unknown>>
    const maxSearchChars = settings.find((entry) => entry.key === "maxSearchChars")
    const wakeTail = settings.find((entry) => entry.key === "maxSearchQueries")
    assert.equal(maxSearchChars?.value, 3_000)
    assert.equal(maxSearchChars?.overridden, true)
    assert.equal(wakeTail?.value, MAX_SEARCH_QUERIES)
    assert.equal(wakeTail?.fallback, MAX_SEARCH_QUERIES)
    assert.equal(wakeTail?.overridden, false)

    assert.equal(getSetting("maxSearchChars"), 3_000)
    assert.equal(getSetting("maxSearchQueries"), MAX_SEARCH_QUERIES)
    assert.equal(readMeta(db, settingDbKey("maxSearchChars")), "3000")
    assert.equal(readMeta(db, settingDbKey("maxSearchQueries")), undefined)
    assert.deepEqual(storedRows(db), [["setting.maxSearchChars", "3000"]])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a null next to a lowering list cap stays deleted instead of being rewritten", () => {
  const db = scratchDb()
  try {
    setSettings(db, { jobsListLimit: 30, jobsListLimitMax: 40 })

    const dropped = setSettings(db, { jobsListLimit: null, jobsListLimitMax: 6 })
    assert.deepEqual(dropped.clamped, [])
    assert.equal(getIntSetting("jobsListLimitMax"), 6)
    assert.equal(getIntSetting("jobsListLimit"), DEFAULT_LIST_LIMIT)
    assert.equal(isOverridden("jobsListLimit"), false)
    assert.deepEqual(storedRows(db), [["setting.jobsListLimitMax", "6"]])

    const raised = setSettings(db, { jobsListLimit: 50, jobsListLimitMax: null })
    assert.deepEqual(raised.clamped, [])
    assert.equal(getIntSetting("jobsListLimit"), 50)
    assert.equal(getIntSetting("jobsListLimitMax"), MAX_LIST_LIMIT)
    assert.deepEqual(storedRows(db), [["setting.jobsListLimit", "50"]])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a settings write tells the listener exactly which keys really changed", () => {
  const db = scratchDb()
  const seen: string[][] = []
  onSettingsChange((keys) => seen.push([...keys]))
  try {
    setSettings(db, { focusMaxConcurrent: 4, stallMinutes: 8 })
    assert.deepEqual(seen, [["focusMaxConcurrent", "stallMinutes"]])

    setSettings(db, { focusMaxConcurrent: 4 })
    assert.equal(seen.length, 1, "writing the same value again is not a change")

    setSettings(db, { focusMaxConcurrent: 6, stallMinutes: null })
    assert.deepEqual(seen[1], ["focusMaxConcurrent", "stallMinutes"], "a null that drops an override counts as a change")

    setSettings(db, { stallMinutes: null })
    assert.equal(seen.length, 2, "a null that drops nothing counts as no change")

    onSettingsChange(() => {
      throw new Error("listener exploded")
    })
    const write = setSettings(db, { focusMaxConcurrent: 5 })
    assert.equal(getIntSetting("focusMaxConcurrent"), 5, "a throwing listener never breaks the write")
    assert.equal(write.settings.length > 0, true)
  } finally {
    onSettingsChange(undefined)
    db.close()
    clearSettingsCache()
  }
})

test("every listener registered for settings changes hears the change", () => {
  const db = scratchDb()
  const first: string[][] = []
  const second: string[][] = []
  const offFirst = onSettingsChange((keys) => first.push([...keys]))
  const offSecond = onSettingsChange((keys) => second.push([...keys]))
  try {
    setSettings(db, { focusMaxConcurrent: 7 })
    assert.deepEqual(first, [["focusMaxConcurrent"]], "the first listener hears the change")
    assert.deepEqual(second, [["focusMaxConcurrent"]], "the second listener is not shadowed by the first")
    setSettings(db, { focusMaxConcurrent: 8, stallMinutes: 7 })
    assert.deepEqual(first[1], ["focusMaxConcurrent", "stallMinutes"])
    assert.deepEqual(second[1], ["focusMaxConcurrent", "stallMinutes"])
  } finally {
    offFirst()
    offSecond()
    db.close()
    clearSettingsCache()
  }
})

test("a listener that throws never hides the change from the other listeners", () => {
  const db = scratchDb()
  const before: string[][] = []
  const after: string[][] = []
  const offBefore = onSettingsChange((keys) => before.push([...keys]))
  const offBad = onSettingsChange(() => {
    throw new Error("listener exploded")
  })
  const offAfter = onSettingsChange((keys) => after.push([...keys]))
  try {
    const write = setSettings(db, { stallMinutes: 11 })
    assert.deepEqual(before, [["stallMinutes"]], "a listener registered before the throwing one still runs")
    assert.deepEqual(after, [["stallMinutes"]], "the throwing listener does not stop the listeners after it")
    assert.equal(getIntSetting("stallMinutes"), 11, "a throwing listener never breaks the write")
    assert.equal(write.settings.length > 0, true)
  } finally {
    offBefore()
    offBad()
    offAfter()
    db.close()
    clearSettingsCache()
  }
})

test("settings listeners run in the order they registered", () => {
  const db = scratchDb()
  const order: string[] = []
  const offFirst = onSettingsChange(() => order.push("first"))
  const offSecond = onSettingsChange(() => order.push("second"))
  const offThird = onSettingsChange(() => order.push("third"))
  try {
    setSettings(db, { maxSearchChars: 12 })
    assert.deepEqual(order, ["first", "second", "third"])
  } finally {
    offFirst()
    offSecond()
    offThird()
    db.close()
    clearSettingsCache()
  }
})

test("a settings write that changes nothing notifies no listener", () => {
  const db = scratchDb()
  setSettings(db, { jobTimeoutMinutes: 9 })
  const first: string[][] = []
  const second: string[][] = []
  const offFirst = onSettingsChange((keys) => first.push([...keys]))
  const offSecond = onSettingsChange((keys) => second.push([...keys]))
  try {
    const write = setSettings(db, { jobTimeoutMinutes: 9 })
    assert.deepEqual(first, [], "an unchanged value reaches no listener")
    assert.deepEqual(second, [])
    assert.equal(write.clamped.length, 0)
  } finally {
    offFirst()
    offSecond()
    db.close()
    clearSettingsCache()
  }
})

test("a listener that unsubscribes stops hearing changes and leaves the others alone", () => {
  const db = scratchDb()
  const dropped: string[][] = []
  const kept: string[][] = []
  const offDropped = onSettingsChange((keys) => dropped.push([...keys]))
  const offKept = onSettingsChange((keys) => kept.push([...keys]))
  try {
    setSettings(db, { focusMaxConcurrent: 3 })
    assert.equal(dropped.length, 1)
    offDropped()
    offDropped()
    setSettings(db, { focusMaxConcurrent: 4 })
    assert.equal(dropped.length, 1, "the unsubscribed listener is silent")
    assert.deepEqual(kept, [["focusMaxConcurrent"], ["focusMaxConcurrent"]], "the surviving listener keeps hearing every change")
  } finally {
    offKept()
    db.close()
    clearSettingsCache()
  }
})

test("clearing the settings listeners drops every registration at once", () => {
  const db = scratchDb()
  const first: string[][] = []
  const second: string[][] = []
  onSettingsChange((keys) => first.push([...keys]))
  onSettingsChange((keys) => second.push([...keys]))
  try {
    onSettingsChange(undefined)
    setSettings(db, { focusMaxConcurrent: 2 })
    assert.deepEqual(first, [])
    assert.deepEqual(second, [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the observe thresholds ship their defaults, ranges, units and the observe block", async () => {
  const db = scratchDb()
  try {
    const reply = await callSettings(db, "GET")
    assert.equal(reply.status, 200)
    for (const spec of OBSERVE_THRESHOLD_SPECS) {
      const entry = settingsEntry(reply, spec.key)
      assert.equal(entry.group, "tuning", `${spec.key} group`)
      assert.equal(entry.block, "observe", `${spec.key} block`)
      assert.equal(entry.tier, "basic", `${spec.key} tier`)
      assert.equal(entry.kind, "int", `${spec.key} kind`)
      assert.equal(entry.label, spec.label, `${spec.key} label`)
      assert.equal(entry.unit, spec.unit, `${spec.key} unit`)
      assert.equal(entry.fallback, spec.fallback, `${spec.key} fallback`)
      assert.equal(entry.value, spec.fallback, `${spec.key} default value`)
      assert.equal(entry.min, spec.min, `${spec.key} min`)
      assert.equal(entry.max, spec.max, `${spec.key} max`)
      assert.equal(entry.overridden, false)
      assert.match(String(entry.notes), /默认/)
      assert.match(String(entry.notes), /调大/)
      assert.match(String(entry.notes), /调小/)
    }
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the observe thresholds reject non numeric writes with 400 and write nothing", async () => {
  const db = scratchDb()
  try {
    for (const spec of OBSERVE_THRESHOLD_SPECS) {
      for (const bad of ["20", true]) {
        assert.throws(() => setSettings(db, { [spec.key]: bad }), rejected(400), `${spec.key} must refuse ${JSON.stringify(bad)}`)
      }
    }
    assert.deepEqual(storedRows(db), [])
    for (const bad of ["20", true]) {
      const reply = await callSettings(db, "POST", { values: { observeMaxWorktrees: bad } })
      assert.equal(reply.status, 400)
      assert.equal(typeof reply.json.error, "string")
    }
    assert.deepEqual(storedRows(db), [])
    assert.equal(getIntSetting("observeMaxWorktrees"), 10)
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the observe thresholds clamp out of range values to their bounds and report them as clamped", async () => {
  const db = scratchDb()
  try {
    const highCount = setSettings(db, { observeMaxWorktrees: 1000 })
    assert.equal(getIntSetting("observeMaxWorktrees"), 999)
    assert.deepEqual(highCount.clamped, [{ key: "observeMaxWorktrees", requested: 1000, applied: 999 }])
    assert.equal(readMeta(db, settingDbKey("observeMaxWorktrees")), "999")

    const highPct = setSettings(db, { observeMaxWorkerTimeoutRatePct: 150 })
    assert.equal(getIntSetting("observeMaxWorkerTimeoutRatePct"), 100)
    assert.deepEqual(highPct.clamped, [{ key: "observeMaxWorkerTimeoutRatePct", requested: 150, applied: 100 }])

    const highLag = setSettings(db, { observeMaxLoopLagP99Ms: 2_147_483_648 })
    assert.equal(getIntSetting("observeMaxLoopLagP99Ms"), 2_147_483_647)
    assert.deepEqual(highLag.clamped, [
      { key: "observeMaxLoopLagP99Ms", requested: 2_147_483_648, applied: 2_147_483_647 },
    ])

    const reply = await callSettings(db, "POST", {
      values: { observeMinCacheHitRatePct: 150, observeMinPromptTokens: -5 },
    })
    assert.equal(reply.status, 200)
    assert.equal(getIntSetting("observeMinCacheHitRatePct"), 100)
    assert.equal(getIntSetting("observeMinPromptTokens"), 0)
    assert.deepEqual(
      (reply.json.clamped as Array<Record<string, unknown>>).slice().sort((left, right) =>
        String(left.key).localeCompare(String(right.key)),
      ),
      [
        { key: "observeMinCacheHitRatePct", requested: 150, applied: 100 },
        { key: "observeMinPromptTokens", requested: -5, applied: 0 },
      ],
    )
  } finally {
    db.close()
    clearSettingsCache()
  }
})
