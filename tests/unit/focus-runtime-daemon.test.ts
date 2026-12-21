import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { FocusActorEvent, FocusActorMessage, FocusActorSpec, FocusMessageMode } from "../../src/ports/focus-actor.ts"
import { createFocusPiResources, resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { CTRL_PI_MODEL } from "../../src/shared/ctrl-pi.ts"
import {
  FOCUS_SOCKET_BUDGET_BYTES,
  FOCUS_SOCKET_DIR,
  FOCUS_SOCKET_FILENAME,
  encodeFocusFrame,
  focusRuntimeSocketPath,
  parseFocusActorSnapshot,
  parseFocusFrame,
  parseFocusSendAck,
  splitFocusFrames,
} from "../../src/runtime/focus-protocol.ts"
import type { FocusDaemonFrame } from "../../src/runtime/focus-protocol.ts"
import { parseFocusDaemonConfigArg, startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { DaemonFocusActorRuntime, focusDaemonEntryPath } from "../../src/runtime/focus-client.ts"
import { createEchoFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import type { FocusSessionBackend, FocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface SessionStats {
  created: number
  disposed: number
  prompts: string[]
  steers: string[]
  followUps: string[]
  aborts: string[]
}

function spec(focusId: string, overrides: Partial<FocusActorSpec> = {}): FocusActorSpec {
  return {
    focusId,
    title: `title ${focusId}`,
    goal: `goal ${focusId}`,
    cwd: "/tmp/work",
    sessionDir: `/tmp/sessions/${focusId}`,
    ...overrides,
  }
}

function message(id: string, mode: FocusMessageMode = "normal", text = id): FocusActorMessage {
  return { id, sender: "main", text, mode, at: "2026-11-30T00:00:00.000Z" }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function countingEchoFactory(): { factory: FocusSessionFactory; stats: SessionStats } {
  const inner = createEchoFocusSessionFactory()
  const stats: SessionStats = { created: 0, disposed: 0, prompts: [], steers: [], followUps: [], aborts: [] }
  const factory: FocusSessionFactory = {
    create: async (options) => {
      stats.created += 1
      const backend = await inner.create(options)
      return trackBackend(backend, stats)
    },
  }
  return { factory, stats }
}

function trackBackend(backend: FocusSessionBackend, stats: SessionStats): FocusSessionBackend {
  return {
    subscribe: (listener) => backend.subscribe(listener),
    prompt: async (item) => {
      stats.prompts.push(item.text)
      if (item.mode === "steer") stats.steers.push(item.text)
      if (item.mode === "follow_up") stats.followUps.push(item.text)
      await backend.prompt(item)
    },
    steer: async (item) => {
      stats.steers.push(item.text)
      await backend.steer(item)
    },
    followUp: async (item) => {
      stats.followUps.push(item.text)
      await backend.followUp(item)
    },
    abort: async (reason) => {
      stats.aborts.push(reason ?? "")
      await backend.abort(reason)
    },
    dispose: async () => {
      stats.disposed += 1
      await backend.dispose()
    },
  }
}

function isolatedPiConfig(root: string): ReturnType<typeof resolveFocusPiConfig> {
  return resolveFocusPiConfig({ homeDir: root, env: {} })
}

test("protocol frames round trip through encode and parse", () => {
  const frames: FocusDaemonFrame[] = [
    { id: "1", op: "open", spec: spec("f1", { limits: { maxSteps: 3 } }) },
    { id: "2", op: "attach", focusId: "f1", sinceSeq: 4 },
    { id: "3", op: "send", focusId: "f1", message: message("m1", "steer", "hi") },
    { id: "4", op: "abort", focusId: "f1", reason: "stop" },
    { id: "5", op: "hibernate", focusId: "f1" },
    { id: "6", op: "list_active" },
    { id: "7", op: "ping" },
    { id: "8", op: "shutdown" },
    { id: "9", ok: true, data: { ok: true } },
    { id: "10", ok: false, error: "not_found" },
    {
      push: "event",
      event: { focusId: "f1", seq: 1, kind: "text", at: "2026-11-30T00:00:00.000Z", data: { text: "x" } },
    },
  ]
  for (const frame of frames) {
    const encoded = encodeFocusFrame(frame)
    assert.ok(encoded.endsWith("\n"))
    assert.deepEqual(parseFocusFrame(encoded), frame)
  }
  const split = splitFocusFrames(`${encodeFocusFrame(frames[0] as FocusDaemonFrame)}{"id":"partial"`)
  assert.equal(split.frames.length, 1)
  assert.equal(split.rest, '{"id":"partial"')
})

test("protocol parsers reject malformed frames and snapshots", () => {
  const invalid = [
    "",
    "not json",
    JSON.stringify({ id: "x", op: "unknown" }),
    JSON.stringify({ id: "x", op: "open" }),
    JSON.stringify({ id: "x", op: "attach" }),
    JSON.stringify({ id: "x", op: "send", focusId: "f1" }),
    JSON.stringify({ id: "x", ok: false }),
    JSON.stringify({ push: "event", event: { focusId: "f1", seq: -1, kind: "text", at: "t", data: {} } }),
  ]
  for (const line of invalid) assert.equal(parseFocusFrame(line), undefined)
  const summary = {
    focusId: "f1",
    status: "idle",
    activeSubagents: 0,
    usage: { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, steps: 0 },
    lastActivityAt: "2026-11-30T00:00:00.000Z",
    seq: 0,
  }
  const snapshot = parseFocusActorSnapshot({ ...summary, events: [], spec: spec("f1") })
  assert.equal(snapshot?.focusId, "f1")
  assert.equal(snapshot?.spec?.sessionDir, "/tmp/sessions/f1")
  assert.equal(parseFocusActorSnapshot({ ...summary, status: "bogus" }), undefined)
  assert.equal(parseFocusActorSnapshot({ ...summary, seq: -1 }), undefined)
  assert.deepEqual(parseFocusSendAck({ ok: true, disposition: "started" }), { ok: true, disposition: "started" })
  assert.deepEqual(parseFocusSendAck({ ok: false, reason: "dead" }), { ok: false, reason: "dead" })
  assert.equal(parseFocusSendAck({ ok: true, disposition: "bogus" }), undefined)
  assert.equal(parseFocusSendAck({ ok: false, reason: "bogus" }), undefined)
})

test("focus runtime socket path falls back to a short hashed directory", () => {
  const shortHome = path.join(tmpdir(), "ctrl-focus-short")
  assert.equal(focusRuntimeSocketPath(shortHome), path.join(path.resolve(shortHome), FOCUS_SOCKET_FILENAME))
  const longHome = path.join(tmpdir(), "a".repeat(70), "b".repeat(70), "agent")
  const longPath = focusRuntimeSocketPath(longHome)
  assert.ok(Buffer.byteLength(longPath, "utf8") <= FOCUS_SOCKET_BUDGET_BYTES)
  assert.ok(longPath.startsWith(`${FOCUS_SOCKET_DIR}${path.sep}`))
  assert.equal(focusRuntimeSocketPath(longHome), longPath)
  assert.notEqual(focusRuntimeSocketPath(`${longHome}-other`), longPath)
})

test("pi config stays inside the ctrl-owned agent directory and bootstraps once", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-pi-config-"))
  try {
    const legacyDir = path.join(home, ".pi", "agent")
    mkdirSync(path.join(legacyDir, "extensions"), { recursive: true })
    writeFileSync(path.join(legacyDir, "settings.json"), JSON.stringify({ theme: "dark", packages: ["npm:pi-legion"], defaultModel: "legacy/model" }))
    writeFileSync(
      path.join(legacyDir, "auth.json"),
      JSON.stringify({ "any-endpoint": { type: "oauth", access: "ctrl-auth", baseUrl: "https://example.invalid/v1", api: "openai-responses" }, other: { type: "api_key", key: "nope" } }),
    )
    writeFileSync(
      path.join(legacyDir, "models-store.json"),
      JSON.stringify({ "any-endpoint": { models: [{ id: "m1", api: "openai-responses", baseUrl: "https://example.invalid/v1" }], checkedAt: 1 }, other: { models: [] } }),
    )
    writeFileSync(path.join(legacyDir, "AGENTS.md"), "LEGACY_GLOBAL_AGENTS")
    writeFileSync(path.join(legacyDir, "extensions", "leak.ts"), "export default function () {}")
    const base = resolveFocusPiConfig({ homeDir: home, env: { PI_CODING_AGENT_DIR: legacyDir } })
    const ctrlRoot = path.resolve(path.join(home, ".ctrl"))
    const agentDir = path.join(ctrlRoot, "pi-agent")
    assert.equal(base.ctrlRoot, ctrlRoot)
    assert.equal(base.agentDir, agentDir)
    assert.equal(base.sourceDir, path.resolve(legacyDir))
    const resources = createFocusPiResources(base)
    const first = await resources.settingsManager(home)
    const second = await resources.settingsManager(home)
    assert.equal(first, second)
    const runtimeA = await resources.modelRuntime()
    const runtimeB = await resources.modelRuntime()
    assert.equal(runtimeA, runtimeB)
    const loaderA = await resources.resourceLoader(home)
    const loaderB = await resources.resourceLoader(home)
    assert.equal(loaderA, loaderB)
    assert.equal(first.getDefaultModel(), CTRL_PI_MODEL)
    assert.equal(first.getDefaultProvider(), "any-endpoint")
    const settings = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
    assert.equal(settings.packages, undefined)
    assert.equal(settings.defaultModel, CTRL_PI_MODEL)
    const auth = JSON.parse(readFileSync(path.join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>
    assert.deepEqual(Object.keys(auth), ["any-endpoint"])
    const store = JSON.parse(readFileSync(path.join(agentDir, "models-store.json"), "utf8")) as Record<string, unknown>
    assert.deepEqual(Object.keys(store), ["any-endpoint"])
    assert.equal(existsSync(path.join(agentDir, "AGENTS.md")), false)
    assert.equal(existsSync(path.join(agentDir, "extensions")), false)
    assert.equal(existsSync(path.join(agentDir, "skills")), false)
    assert.equal(existsSync(path.join(agentDir, "prompts")), false)
    assert.equal(loaderA.getAgentsFiles().agentsFiles.some((file) => file.path.startsWith(agentDir)), false)
    writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultModel: "user/edited" }))
    await resources.dispose()
    const again = createFocusPiResources(base)
    await again.settingsManager(home)
    const edited = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
    assert.equal(edited.defaultModel, "user/edited")
    await again.dispose()
  } finally {
    rmTreeSync(home)
  }
})

test("daemon config argument accepts inline json and a file path", () => {
  const inline = parseFocusDaemonConfigArg(JSON.stringify({ agentHome: "/tmp/a", backend: "echo", idleHibernateMs: 50 }))
  assert.deepEqual(inline, { agentHome: "/tmp/a", backend: "echo", idleHibernateMs: 50 })
  assert.equal(parseFocusDaemonConfigArg("{}"), undefined)
  assert.equal(parseFocusDaemonConfigArg("/no/such/config.json"), undefined)
  assert.ok(focusDaemonEntryPath("file:///tmp/src/runtime/focus-client.ts").endsWith("focus-daemon.ts"))
  assert.ok(focusDaemonEntryPath("file:///tmp/dist/runtime/focus-client.js").endsWith("focus-daemon.js"))
})

test("daemon multiplexes focus actors and routes events per focus", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-mux-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const counting = countingEchoFactory()
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: counting.factory,
    piConfig: isolatedPiConfig(root),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    const handleA = await client.open(spec("fa"))
    const handleB = await client.open(spec("fb"))
    assert.equal(counting.stats.created, 2)
    assert.equal(handleA.status(), "idle")
    assert.equal(handleB.status(), "idle")
    const eventsA: FocusActorEvent[] = []
    const eventsB: FocusActorEvent[] = []
    handleA.onEvent((event) => eventsA.push(event))
    handleB.onEvent((event) => eventsB.push(event))
    assert.deepEqual(await handleA.send(message("a1", "normal", "wait:20 alpha")), { ok: true, disposition: "started" })
    assert.deepEqual(await handleB.send(message("b1", "normal", "wait:20 beta")), { ok: true, disposition: "started" })
    await waitFor(() => eventsA.some((event) => event.kind === "turn_end"), 3_000, "fa turn_end")
    await waitFor(() => eventsB.some((event) => event.kind === "turn_end"), 3_000, "fb turn_end")
    assert.ok(eventsA.every((event) => event.focusId === "fa"))
    assert.ok(eventsB.every((event) => event.focusId === "fb"))
    assert.deepEqual(eventsA.map((event) => event.kind), ["turn_start", "text", "usage", "turn_end"])
    await waitFor(() => handleA.usage().promptTokens === 10, 2_000, "fa usage")
    assert.deepEqual(handleA.usage(), {
      calls: 1,
      promptTokens: 10,
      completionTokens: 5,
      cachedTokens: 0,
      steps: 1,
    })
    const active = await client.listActive()
    assert.deepEqual(active.map((item) => [item.focusId, item.status]), [["fa", "idle"], ["fb", "idle"]])
    assert.equal(await client.attach("missing"), undefined)
    assert.equal(await client.attach("fa"), handleA)
    assert.deepEqual(server.activeFocusIds(), ["fa", "fb"])
  } finally {
    await client.shutdownDaemon()
    await server.close()
    rmTreeSync(root)
  }
})

test("hibernate disposes the backend and the next send wakes it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-hibernate-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const counting = countingEchoFactory()
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: counting.factory,
    piConfig: isolatedPiConfig(root),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    const handle = await client.open(spec("f1"))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    await handle.hibernate()
    assert.equal(handle.status(), "hibernated")
    assert.equal(counting.stats.disposed, 1)
    assert.equal(events.at(-1)?.kind, "hibernated")
    assert.equal((await client.listActive())[0]?.status, "hibernated")
    assert.deepEqual(await handle.send(message("m1", "normal", "wake up")), { ok: true, disposition: "woken" })
    await waitFor(() => events.some((event) => event.kind === "turn_end"), 2_000, "woken turn_end")
    assert.equal(counting.stats.created, 2)
    const kinds = events.map((event) => event.kind)
    assert.ok(kinds.indexOf("woken") >= 0)
    assert.ok(kinds.indexOf("woken") < kinds.indexOf("turn_start"))
    assert.equal(handle.status(), "idle")
  } finally {
    await client.shutdownDaemon()
    await server.close()
    rmTreeSync(root)
  }
})

test("idle hibernate timer puts an idle focus to sleep automatically", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-idle-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const counting = countingEchoFactory()
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: counting.factory,
    idleHibernateMs: 30,
    piConfig: isolatedPiConfig(root),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    const handle = await client.open(spec("idle-1"))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    await waitFor(() => handle.status() === "hibernated", 2_000, "auto hibernation")
    assert.equal(counting.stats.disposed, 1)
    assert.ok(events.some((event) => event.kind === "hibernated"))
  } finally {
    await client.shutdownDaemon()
    await server.close()
    rmTreeSync(root)
  }
})

test("steer and redirect drive the running backend", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-modes-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const counting = countingEchoFactory()
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: counting.factory,
    piConfig: isolatedPiConfig(root),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    const handle = await client.open(spec("f1"))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    assert.deepEqual(await handle.send(message("m1", "normal", "wait:500 first")), { ok: true, disposition: "started" })
    await waitFor(() => events.some((event) => event.kind === "turn_start"), 2_000, "first turn_start")
    assert.deepEqual(await handle.send(message("m2", "steer", "hurry")), { ok: true, disposition: "steered" })
    assert.deepEqual(counting.stats.steers, ["hurry"])
    await waitFor(
      () => events.some((event) => event.kind === "text" && event.data.steer === true),
      2_000,
      "steer text",
    )
    assert.deepEqual(await handle.send(message("m3", "redirect", "fresh")), { ok: true, disposition: "started" })
    assert.deepEqual(counting.stats.aborts, ["redirect"])
    await waitFor(
      () => events.some((event) => event.kind === "turn_end" && event.data.aborted === true),
      2_000,
      "redirect abort event",
    )
    await waitFor(
      () => events.some((event) => event.kind === "text" && event.data.text === "fresh"),
      2_000,
      "fresh text",
    )
    await waitFor(() => handle.status() === "idle", 2_000, "idle after redirect")
    assert.equal(handle.usage().calls, 2)
  } finally {
    await client.shutdownDaemon()
    await server.close()
    rmTreeSync(root)
  }
})

test("socket shutdown notifies the daemon host so it can exit", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-shutdown-cta-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  let requested = 0
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: createEchoFocusSessionFactory(),
    piConfig: isolatedPiConfig(root),
    onShutdownRequested: () => {
      requested += 1
    },
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    await client.shutdownDaemon()
    await waitFor(() => requested === 1, 2_000, "shutdown callback")
  } finally {
    await client.close()
    await server.close()
    rmTreeSync(root)
  }
})

test("client close keeps the daemon alive and shutdownDaemon stops it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-detach-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: createEchoFocusSessionFactory(),
    piConfig: isolatedPiConfig(root),
  })
  const first = new DaemonFocusActorRuntime({ agentHome, socketPath })
  const second = new DaemonFocusActorRuntime({ agentHome, socketPath })
  const third = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    await first.open(spec("keeper"))
    const before = await first.pingDaemon()
    await first.close()
    const after = await second.pingDaemon()
    assert.equal(after.pid, before.pid)
    const attached = await second.attach("keeper")
    assert.equal(attached?.status(), "idle")
    await second.close()
    await third.shutdownDaemon()
    await server.close()
    assert.equal(existsSync(socketPath), false)
  } finally {
    await first.close()
    await second.close()
    await third.close()
    await server.close()
    rmTreeSync(root)
  }
})
