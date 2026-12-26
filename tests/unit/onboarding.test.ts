import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createSession, makeUserMessage } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb, writeMeta } from "../../src/memory/db.ts"
import { ensureAgent } from "../../src/server/agents.ts"
import { HttpError } from "../../src/server/http.ts"
import {
  onboardingEnabled,
  onboardingFilePath,
  onboardingSnapshot,
  parseOnboardingState,
  readOnboardingState,
  updateOnboarding,
  validateOnboardingPatch,
  writeOnboardingState,
  type OnboardingOptions,
  type OnboardingSignals,
  type OnboardingState,
} from "../../src/server/onboarding.ts"
import { createProvider } from "../../src/settings/provider-admin.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Fixture {
  base: string
  root: string
  workspace: string
  agent: string
  agentHome: string
  options: (env?: NodeJS.ProcessEnv, db?: DatabaseSync) => OnboardingOptions
}

function makeFixture(): Fixture {
  const base = mkdtempSync(path.join(tmpdir(), "ctrl-onboarding-unit-"))
  const root = path.join(base, "root")
  const workspace = path.join(base, "work")
  mkdirSync(root, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const agent = "main"
  const ensured = ensureAgent({ root, name: agent, cwd: workspace, model: "unit-model" })
  const options = (env: NodeJS.ProcessEnv = {}, db?: DatabaseSync): OnboardingOptions => ({
    root,
    agent,
    agentHome: ensured.home,
    workspace,
    env,
    ...(db === undefined ? {} : { db }),
  })
  return { base, root, workspace, agent, agentHome: ensured.home, options }
}

test("fresh baseline derives pending without writing onboarding state", () => {
  const fixture = makeFixture()
  try {
    const snapshot = onboardingSnapshot(fixture.options())
    assert.equal(snapshot.version, 1)
    assert.equal(snapshot.status, "pending")
    assert.equal(snapshot.needsOnboarding, true)
    assert.equal(snapshot.step, "welcome")
    assert.equal(snapshot.providerSkipped, false)
    assert.equal(snapshot.firstRun, true)
    assert.equal(snapshot.providerConfigured, false)
    assert.equal(snapshot.dataDir, fixture.root)
    assert.equal(snapshot.workspace, fixture.workspace)
    assert.equal(snapshot.container, false)
    assert.equal(snapshot.completedAt, null)
    assert.equal(snapshot.skippedAt, null)
    assert.deepEqual(snapshot.signals, {
      providers: 0,
      sessions: 1,
      events: 1,
      focus: 0,
      memories: 0,
      proposals: 0,
      settings: 0,
      configFile: false,
    })
    assert.equal(existsSync(onboardingFilePath(fixture.root)), false)
  } finally {
    rmTreeSync(fixture.base)
  }
})

test("state file round trips with 0600 permissions and rejects malformed shapes", () => {
  const fixture = makeFixture()
  try {
    const state: OnboardingState = {
      version: 1,
      status: "pending",
      step: "provider",
      providerSkipped: false,
      updatedAt: "2025-01-01T00:00:00.000Z",
      completedAt: null,
      skippedAt: null,
    }
    writeOnboardingState(fixture.root, state)
    const file = onboardingFilePath(fixture.root)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(readOnboardingState(fixture.root), state)
    assert.deepEqual(
      readdirSync(fixture.root).filter((name) => name.includes(".tmp")),
      [],
    )
    assert.equal(parseOnboardingState({ ...state, version: 2 }), undefined)
    assert.equal(parseOnboardingState({ ...state, status: "bogus" }), undefined)
    assert.equal(parseOnboardingState({ ...state, step: "bogus" }), undefined)
    assert.equal(parseOnboardingState({ ...state, providerSkipped: "yes" }), undefined)
    assert.equal(parseOnboardingState({ ...state, completedAt: 3 }), undefined)
    writeFileSync(file, "{not json")
    assert.equal(readOnboardingState(fixture.root), undefined)
  } finally {
    rmTreeSync(fixture.base)
  }
})

test("valid state file overrides derivation and malformed file falls back", () => {
  const fixture = makeFixture()
  try {
    const pendingState: OnboardingState = {
      version: 1,
      status: "pending",
      step: "preferences",
      providerSkipped: true,
      updatedAt: "2025-01-01T00:00:00.000Z",
      completedAt: null,
      skippedAt: null,
    }
    writeOnboardingState(fixture.root, pendingState)
    const pending = onboardingSnapshot(fixture.options())
    assert.equal(pending.status, "pending")
    assert.equal(pending.needsOnboarding, true)
    assert.equal(pending.step, "preferences")
    assert.equal(pending.providerSkipped, true)
    assert.equal(pending.firstRun, false)
    writeOnboardingState(fixture.root, {
      ...pendingState,
      status: "completed",
      completedAt: "2025-01-02T00:00:00.000Z",
    })
    const completed = onboardingSnapshot(fixture.options())
    assert.equal(completed.status, "completed")
    assert.equal(completed.needsOnboarding, false)
    assert.equal(completed.completedAt, "2025-01-02T00:00:00.000Z")
    writeFileSync(onboardingFilePath(fixture.root), JSON.stringify({ version: 1, status: "broken" }))
    const fallback = onboardingSnapshot(fixture.options())
    assert.equal(fallback.status, "pending")
    assert.equal(fallback.firstRun, true)
  } finally {
    rmTreeSync(fixture.base)
  }
})

test("updates persist transitions, reset pending flags and keep file shape", () => {
  const fixture = makeFixture()
  try {
    const options = fixture.options()
    const step = updateOnboarding(options, { step: "provider" })
    assert.equal(step.status, "pending")
    assert.equal(step.needsOnboarding, true)
    assert.equal(step.step, "provider")
    assert.equal(step.providerSkipped, false)
    assert.equal(step.firstRun, false)
    const file = onboardingFilePath(fixture.root)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).step, "provider")
    const skippedProvider = updateOnboarding(options, { providerSkipped: true })
    assert.equal(skippedProvider.providerSkipped, true)
    assert.equal(skippedProvider.step, "provider")
    const completed = updateOnboarding(options, { status: "completed" })
    assert.equal(completed.status, "completed")
    assert.equal(completed.needsOnboarding, false)
    assert.equal(typeof completed.completedAt, "string")
    assert.equal(completed.skippedAt, null)
    const skipped = updateOnboarding(options, { status: "skipped" })
    assert.equal(skipped.status, "skipped")
    assert.equal(skipped.needsOnboarding, false)
    assert.equal(typeof skipped.skippedAt, "string")
    assert.equal(skipped.completedAt, null)
    const pending = updateOnboarding(options, { status: "pending" })
    assert.equal(pending.status, "pending")
    assert.equal(pending.needsOnboarding, true)
    assert.equal(pending.step, "welcome")
    assert.equal(pending.providerSkipped, false)
    assert.equal(pending.completedAt, null)
    assert.equal(pending.skippedAt, null)
    const stored = JSON.parse(readFileSync(file, "utf8"))
    assert.deepEqual(Object.keys(stored).sort(), [
      "completedAt",
      "providerSkipped",
      "skippedAt",
      "status",
      "step",
      "updatedAt",
      "version",
    ])
    assert.equal(stored.version, 1)
    assert.equal(stored.status, "pending")
  } finally {
    rmTreeSync(fixture.base)
  }
})

test("explicit update on legacy-derived install without status writes pending", () => {
  const fixture = makeFixture()
  try {
    writeFileSync(path.join(fixture.root, "config.json"), "{}")
    const derived = onboardingSnapshot(fixture.options())
    assert.equal(derived.status, "completed")
    assert.equal(derived.needsOnboarding, false)
    assert.equal(derived.firstRun, false)
    assert.equal(derived.signals.configFile, true)
    const updated = updateOnboarding(fixture.options(), { step: "preferences" })
    assert.equal(updated.status, "pending")
    assert.equal(updated.needsOnboarding, true)
    assert.equal(updated.step, "preferences")
    assert.equal(readOnboardingState(fixture.root)?.status, "pending")
  } finally {
    rmTreeSync(fixture.base)
  }
})

test("providers, config, sessions, events and other agents count as legacy traces", () => {
  const scenarios: Array<{
    name: string
    env?: NodeJS.ProcessEnv
    setup: (fixture: Fixture) => void
    check?: (signals: OnboardingSignals) => void
  }> = [
    {
      name: "config file",
      setup: (fixture) => writeFileSync(path.join(fixture.root, "config.json"), "{}"),
      check: (signals) => assert.equal(signals.configFile, true),
    },
    {
      name: "durable provider environment",
      env: { PI_DURABLE_BASE_URL: "http://127.0.0.1:9/v1" },
      setup: () => {},
      check: (signals) => assert.equal(signals.providers, 1),
    },
    {
      name: "stored provider",
      setup: (fixture) =>
        createProvider(
          {
            name: "Stored",
            protocol: "openai-completions",
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: "secret",
            models: ["m"],
          },
          { root: fixture.root, env: {} },
        ),
      check: (signals) => assert.equal(signals.providers, 1),
    },
    {
      name: "second session",
      setup: (fixture) =>
        createSession({ sessionId: "second", home: fixture.agentHome, cwd: fixture.workspace, model: "unit-model" }),
      check: (signals) => assert.equal(signals.sessions, 2),
    },
    {
      name: "extra session event",
      setup: (fixture) => {
        const session = createSession({ sessionId: "main", home: fixture.agentHome, cwd: fixture.workspace, model: "unit-model" })
        session.append(makeUserMessage("hello"))
      },
      check: (signals) => {
        assert.equal(signals.sessions, 1)
        assert.equal(signals.events, 2)
      },
    },
    {
      name: "other agent",
      setup: (fixture) => ensureAgent({ root: fixture.root, name: "secondary", cwd: fixture.workspace, model: "m" }),
      check: (signals) => assert.equal(signals.events, 1),
    },
  ]
  for (const scenario of scenarios) {
    const fixture = makeFixture()
    try {
      scenario.setup(fixture)
      const snapshot = onboardingSnapshot(fixture.options(scenario.env))
      assert.equal(snapshot.status, "completed", scenario.name)
      assert.equal(snapshot.needsOnboarding, false, scenario.name)
      assert.equal(snapshot.firstRun, false, scenario.name)
      scenario.check?.(snapshot.signals)
    } finally {
      rmTreeSync(fixture.base)
    }
  }
})

test("focus, memory, proposal and setting rows count as legacy traces", () => {
  const cases: Array<{ name: string; key: "focus" | "memories" | "proposals" | "settings"; sql?: string }> = [
    { name: "focus", key: "focus", sql: "INSERT INTO focus(id,text) VALUES ('f1','x')" },
    {
      name: "memory",
      key: "memories",
      sql: "INSERT INTO memories(id,kind,text,normalized_hash,created_at,updated_at) VALUES ('m1','fact','x','hash1','2025-01-01','2025-01-01')",
    },
    {
      name: "proposal",
      key: "proposals",
      sql: "INSERT INTO proposals(id,branch,base,task,status,created_at) VALUES ('p1','b','main','t','open','2025-01-01')",
    },
    { name: "setting", key: "settings" },
  ]
  for (const scenario of cases) {
    const fixture = makeFixture()
    try {
      const db = openMemoryDb(memoryDbPath(fixture.agentHome))
      try {
        if (scenario.sql === undefined) writeMeta(db, "setting.workQueueLimit", "20")
        else db.prepare(scenario.sql).run()
        const snapshot = onboardingSnapshot(fixture.options({}, db))
        assert.equal(snapshot.status, "completed", scenario.name)
        assert.equal(snapshot.needsOnboarding, false, scenario.name)
        assert.equal(snapshot.signals[scenario.key], 1, scenario.name)
      } finally {
        db.close()
      }
    } finally {
      rmTreeSync(fixture.base)
    }
  }
})

test("patch validation rejects invalid values and updates no file on error", () => {
  const fixture = makeFixture()
  try {
    const bad = (input: Record<string, unknown>) => () => validateOnboardingPatch(input)
    for (const input of [{ status: "bogus" }, { step: "bogus" }, { providerSkipped: "yes" }, { status: 1 }]) {
      assert.throws(bad(input), (error: unknown) => error instanceof HttpError && error.status === 400)
    }
    assert.deepEqual(validateOnboardingPatch({ status: "completed", step: "preferences", providerSkipped: true }), {
      status: "completed",
      step: "preferences",
      providerSkipped: true,
    })
    assert.throws(
      () => updateOnboarding(fixture.options(), { providerSkipped: "yes" }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    )
    assert.equal(existsSync(onboardingFilePath(fixture.root)), false)
  } finally {
    rmTreeSync(fixture.base)
  }
})

test("disabled switch returns completed without writing and container flag follows env", () => {
  const fixture = makeFixture()
  try {
    assert.equal(onboardingEnabled({}), true)
    assert.equal(onboardingEnabled({ CTRL_ONBOARDING: "0" }), false)
    assert.equal(onboardingEnabled({ CTRL_ONBOARDING: "false" }), false)
    assert.equal(onboardingEnabled({ CTRL_ONBOARDING: "1" }), true)
    const disabled = onboardingSnapshot(fixture.options({ CTRL_ONBOARDING: "0" }))
    assert.equal(disabled.status, "completed")
    assert.equal(disabled.needsOnboarding, false)
    assert.equal(disabled.firstRun, false)
    assert.equal(disabled.dataDir, fixture.root)
    assert.equal(existsSync(onboardingFilePath(fixture.root)), false)
    const container = onboardingSnapshot(fixture.options({ CTRL_CONTAINER: "1" }))
    assert.equal(container.container, true)
  } finally {
    rmTreeSync(fixture.base)
  }
})
