import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { seedDoingFocus } from "../support/db-seed.ts"
import { rmTree } from "../support/scratch.ts"

const SECRET = "onboarding-secret-key-9384"

interface Scratch {
  base: string
  root: string
  workspace: string
}

interface Reply {
  status: number
  text: string
  json: any
}

async function scratch(): Promise<Scratch> {
  const base = await mkdtemp(path.join(tmpdir(), "ctrl-onboarding-contract-"))
  const root = path.join(base, "root")
  const workspace = path.join(base, "work")
  mkdirSync(workspace, { recursive: true })
  return { base, root, workspace }
}

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.PI_DURABLE_BASE_URL
  delete env.PI_DURABLE_API_KEY
  delete env.CTRL_ONBOARDING
  delete env.CTRL_AUTH_TOKEN
  delete env.CTRL_CONTAINER
  return { ...env, ...extra }
}

async function start(root: string, workspace: string, agent: string, authToken?: string): Promise<RunningServer> {
  return startServer({
    root,
    agent,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: cleanEnv(),
    ...(authToken === undefined ? {} : { authToken }),
  })
}

async function api(
  running: RunningServer,
  method: string,
  pathname: string,
  body?: unknown,
  cookie?: string,
): Promise<Reply> {
  const headers: Record<string, string> = { accept: "application/json" }
  if (cookie !== undefined) headers.cookie = cookie
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(`http://127.0.0.1:${running.port}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json: unknown = undefined
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, text, json }
}

function onboardingFile(root: string): string {
  return path.join(root, "onboarding.json")
}

test("fresh install is pending, PUT step persists 0600, and invalid requests fail", async () => {
  const dirs = await scratch()
  const running = await start(dirs.root, dirs.workspace, "fresh-agent")
  try {
    const initial = await api(running, "GET", "/api/v1/onboarding")
    assert.equal(initial.status, 200, initial.text)
    assert.equal(initial.json.version, 1)
    assert.equal(initial.json.status, "pending")
    assert.equal(initial.json.needsOnboarding, true)
    assert.equal(initial.json.step, "welcome")
    assert.equal(initial.json.providerSkipped, false)
    assert.equal(initial.json.firstRun, true)
    assert.equal(initial.json.providerConfigured, false)
    assert.equal(initial.json.dataDir, dirs.root)
    assert.equal(initial.json.workspace, dirs.workspace)
    assert.equal(initial.json.container, false)
    assert.equal(initial.json.completedAt, null)
    assert.equal(initial.json.skippedAt, null)
    assert.equal(initial.json.signals.providers, 0)
    assert.equal(initial.json.signals.sessions, 1)
    assert.equal(initial.json.signals.events, 1)
    assert.equal(initial.json.signals.configFile, false)
    assert.equal(existsSync(onboardingFile(dirs.root)), false)
    const saved = await api(running, "PUT", "/api/v1/onboarding", { step: "provider" })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.json.status, "pending")
    assert.equal(saved.json.needsOnboarding, true)
    assert.equal(saved.json.step, "provider")
    assert.equal(saved.json.providerSkipped, false)
    assert.equal(saved.json.firstRun, false)
    const file = onboardingFile(dirs.root)
    assert.equal(existsSync(file), true)
    assert.equal(statSync(file).mode & 0o777, 0o600)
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
    assert.equal(stored.status, "pending")
    assert.equal(stored.step, "provider")
    assert.equal(stored.providerSkipped, false)
    assert.equal(stored.completedAt, null)
    assert.equal(stored.skippedAt, null)
    const restored = await api(running, "GET", "/api/v1/onboarding")
    assert.equal(restored.status, 200, restored.text)
    assert.equal(restored.json.status, "pending")
    assert.equal(restored.json.needsOnboarding, true)
    assert.equal(restored.json.step, "provider")
    for (const body of [{ status: "bogus" }, { step: "bogus" }, { providerSkipped: "yes" }, { status: 1 }]) {
      const invalid = await api(running, "PUT", "/api/v1/onboarding", body)
      assert.equal(invalid.status, 400, invalid.text)
      assert.equal(typeof invalid.json.error, "string")
    }
    assert.equal(JSON.parse(readFileSync(file, "utf8")).step, "provider")
    const wrongMethod = await api(running, "POST", "/api/v1/onboarding", {})
    assert.equal(wrongMethod.status, 405, wrongMethod.text)
    assert.equal(typeof wrongMethod.json.error, "string")
  } finally {
    await running.close()
    await rmTree(dirs.base)
  }
})

test("completed onboarding persists across restart and wins over legacy signals", async () => {
  const dirs = await scratch()
  const first = await start(dirs.root, dirs.workspace, "complete-agent")
  let completedAt = ""
  try {
    const completed = await api(first, "PUT", "/api/v1/onboarding", { status: "completed" })
    assert.equal(completed.status, 200, completed.text)
    assert.equal(completed.json.status, "completed")
    assert.equal(completed.json.needsOnboarding, false)
    assert.equal(completed.json.completedAt !== null, true)
    assert.equal(completed.json.skippedAt, null)
    completedAt = completed.json.completedAt
    const provider = await api(first, "POST", "/api/v1/providers", {
      name: "Stored Provider",
      id: "stored-provider",
      protocol: "openai-completions",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: SECRET,
      models: ["model/one"],
      defaultModel: "model/one",
    })
    assert.equal(provider.status, 200, provider.text)
  } finally {
    await first.close()
  }
  const second = await start(dirs.root, dirs.workspace, "complete-agent")
  try {
    const reply = await api(second, "GET", "/api/v1/onboarding")
    assert.equal(reply.status, 200, reply.text)
    assert.equal(reply.json.status, "completed")
    assert.equal(reply.json.needsOnboarding, false)
    assert.equal(reply.json.firstRun, false)
    assert.equal(reply.json.completedAt, completedAt)
    assert.equal(reply.json.providerConfigured, true)
    assert.equal(reply.json.signals.providers, 1)
    assert.equal(reply.text.includes(SECRET), false)
  } finally {
    await second.close()
    await rmTree(dirs.base)
  }
})

test("legacy provider use derives completed without a state file and can reset to pending", async () => {
  const dirs = await scratch()
  const running = await start(dirs.root, dirs.workspace, "legacy-agent")
  try {
    const fresh = await api(running, "GET", "/api/v1/onboarding")
    assert.equal(fresh.status, 200, fresh.text)
    assert.equal(fresh.json.status, "pending")
    assert.equal(existsSync(onboardingFile(dirs.root)), false)
    const provider = await api(running, "POST", "/api/v1/providers", {
      name: "Legacy Provider",
      id: "legacy-provider",
      protocol: "openai-completions",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: SECRET,
      models: ["model/one"],
      defaultModel: "model/one",
    })
    assert.equal(provider.status, 200, provider.text)
    const legacy = await api(running, "GET", "/api/v1/onboarding")
    assert.equal(legacy.status, 200, legacy.text)
    assert.equal(legacy.json.status, "completed")
    assert.equal(legacy.json.needsOnboarding, false)
    assert.equal(legacy.json.firstRun, false)
    assert.equal(legacy.json.providerConfigured, true)
    assert.equal(legacy.json.signals.providers, 1)
    assert.equal(existsSync(onboardingFile(dirs.root)), false)
    assert.equal(legacy.text.includes(SECRET), false)
    const reset = await api(running, "PUT", "/api/v1/onboarding", { status: "pending" })
    assert.equal(reset.status, 200, reset.text)
    assert.equal(reset.json.status, "pending")
    assert.equal(reset.json.needsOnboarding, true)
    assert.equal(reset.json.step, "welcome")
    assert.equal(reset.json.providerSkipped, false)
    assert.equal(reset.json.completedAt, null)
    assert.equal(reset.json.skippedAt, null)
    assert.equal(existsSync(onboardingFile(dirs.root)), true)
    const afterReset = await api(running, "GET", "/api/v1/onboarding")
    assert.equal(afterReset.status, 200, afterReset.text)
    assert.equal(afterReset.json.status, "pending")
    assert.equal(afterReset.json.needsOnboarding, true)
    assert.equal(afterReset.json.step, "welcome")
    assert.equal(afterReset.json.firstRun, false)
  } finally {
    await running.close()
    await rmTree(dirs.base)
  }
})

test("seeded focus use derives completed without writing a state file", async () => {
  const dirs = await scratch()
  const running = await start(dirs.root, dirs.workspace, "focus-agent")
  try {
    seedDoingFocus(running.ctx.agentHome, "legacy focus trace")
    const reply = await api(running, "GET", "/api/v1/onboarding")
    assert.equal(reply.status, 200, reply.text)
    assert.equal(reply.json.status, "completed")
    assert.equal(reply.json.needsOnboarding, false)
    assert.equal(reply.json.firstRun, false)
    assert.equal(reply.json.signals.focus, 1)
    assert.equal(existsSync(onboardingFile(dirs.root)), false)
  } finally {
    await running.close()
    await rmTree(dirs.base)
  }
})

test("onboarding API requires authentication when an auth token is configured", async () => {
  const dirs = await scratch()
  const token = "onboarding-contract-token-4711"
  const running = await start(dirs.root, dirs.workspace, "auth-agent", token)
  try {
    const unauthorized = await api(running, "GET", "/api/v1/onboarding")
    assert.equal(unauthorized.status, 401, unauthorized.text)
    const login = await fetch(`http://127.0.0.1:${running.port}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    })
    assert.equal(login.status, 200)
    const cookie = String(login.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    assert.notEqual(cookie, "")
    const authorized = await api(running, "GET", "/api/v1/onboarding", undefined, cookie)
    assert.equal(authorized.status, 200, authorized.text)
    assert.equal(authorized.json.status, "pending")
    assert.equal(authorized.json.needsOnboarding, true)
  } finally {
    await running.close()
    await rmTree(dirs.base)
  }
})
