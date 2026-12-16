import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AgentSession, ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent"
import { CLIENT_NAME, clientVersion } from "../../src/engine/llm.ts"
import { workerSpawnSpec } from "../../src/jobs/v1-worker.ts"
import type { SubmitFrame } from "../../src/ports/worker.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { createEchoFocusSessionFactory, createPiFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { createFocusPiResources, resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import type { FocusPiResources } from "../../src/runtime/pi-config.ts"
import defaultCtrlProviderExtension, {
  FOCUS_PI_IDENTITY,
  JOB_PI_IDENTITY,
  WORKER_PI_IDENTITY,
  applyCtrlIdentityHeaders,
  createCtrlProviderExtension,
  identityFromEnv,
} from "../../src/runtime/pi-provider-extension.ts"
import type { CtrlPiIdentity } from "../../src/runtime/pi-provider-extension.ts"
import type { WorkerSessionLike } from "../../src/runtime/inprocess-worker.ts"
import { CTRL_PI_AGENT_ENV, CTRL_PI_MODEL, CTRL_PI_PROVIDER_ID, CTRL_PI_TASK_ENV } from "../../src/shared/ctrl-pi.ts"
import { readHostConfig, writeHostConfig } from "../../src/workers/host-protocol.ts"
import { sharedMemoryEnvForWorker } from "../../src/workers/memory-env.ts"
import { rmTreeSync } from "../support/scratch.ts"

type HeaderMap = Record<string, string | null>
interface HeaderEvent {
  type: "before_provider_headers"
  headers: HeaderMap
}
type HeaderHandler = (event: HeaderEvent, ctx?: unknown) => unknown

interface CapturedExtension {
  handlers: Map<string, HeaderHandler[]>
  providers: Array<{ id: string; config: ProviderConfig }>
}

function captureExtension(agentDir: string, identity?: CtrlPiIdentity): CapturedExtension {
  const captured: CapturedExtension = { handlers: new Map(), providers: [] }
  const piApi = {
    on(event: string, handler: HeaderHandler) {
      const list = captured.handlers.get(event) ?? []
      list.push(handler)
      captured.handlers.set(event, list)
      return () => undefined
    },
    registerProvider(id: string, config: ProviderConfig) {
      captured.providers.push({ id, config })
    },
  } as unknown as ExtensionAPI
  createCtrlProviderExtension(agentDir, identity)(piApi)
  return captured
}

function captureDefaultExtension(): CapturedExtension {
  const captured: CapturedExtension = { handlers: new Map(), providers: [] }
  const piApi = {
    on(event: string, handler: HeaderHandler) {
      const list = captured.handlers.get(event) ?? []
      list.push(handler)
      captured.handlers.set(event, list)
      return () => undefined
    },
    registerProvider(id: string, config: ProviderConfig) {
      captured.providers.push({ id, config })
    },
  } as unknown as ExtensionAPI
  defaultCtrlProviderExtension(piApi)
  return captured
}

async function invokeHeaders(captured: CapturedExtension, initial: HeaderMap = {}): Promise<HeaderMap> {
  const handlers = captured.handlers.get("before_provider_headers") ?? []
  assert.ok(handlers.length > 0, "before_provider_headers handler must be registered")
  const event: HeaderEvent = { type: "before_provider_headers", headers: { ...initial } }
  for (const handler of handlers) await handler(event)
  return event.headers
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => void | Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function extensionHeaders(
  resources: FocusPiResources,
  cwd: string,
  initial: HeaderMap = {},
): Promise<HeaderMap> {
  const services = await resources.services(cwd)
  const loaded = services.resourceLoader.getExtensions() as unknown as {
    errors: unknown[]
    extensions: Array<{ path: string; handlers?: Map<string, HeaderHandler[]> }>
  }
  assert.deepEqual(loaded.errors, [])
  const extension = loaded.extensions.find((entry) => entry.path === "<inline:ctrl-provider>")
  assert.ok(extension, "the inline ctrl-provider extension must be loaded")
  const handlers = extension.handlers?.get("before_provider_headers") ?? []
  assert.ok(handlers.length > 0, "the ctrl-provider extension registers before_provider_headers")
  const event: HeaderEvent = { type: "before_provider_headers", headers: { ...initial } }
  for (const handler of handlers) await handler(event)
  return event.headers
}

function idleWorkerSession(): WorkerSessionLike {
  return {
    prompt: async () => undefined,
    steer: async () => undefined,
    followUp: async () => undefined,
    abort: async () => undefined,
    subscribe: () => () => undefined,
    dispose: () => undefined,
  }
}

test("before_provider_headers rewrites User-Agent and x-ctrl-* without case duplicates", async () => {
  await withEnv({ CTRL_VERSION: "2.3.4" }, async () => {
    const captured = captureExtension("/tmp/ctrl-pi-identity-missing-agent-dir", FOCUS_PI_IDENTITY)
    assert.equal(captured.providers.length, 1)
    assert.equal(captured.providers[0]?.id, CTRL_PI_PROVIDER_ID)
    assert.equal(typeof captured.providers[0]?.config.baseUrl, "string")
    assert.equal(captured.providers[0]?.config.api, "openai-completions")
    assert.deepEqual(captured.providers[0]?.config.models, [])

    const headers = await invokeHeaders(captured, {
      "User-Agent": "pi/1.9.0 (linux; node/v22.19.0; x64)",
      "user-agent": "pi/legacy",
      "X-Ctrl-Client": "stale-client",
      "x-ctrl-agent": "stale-agent",
      "X-CTRL-TASK": "stale-task",
      "X-Ctrl-Extra": "must-be-dropped",
      "content-type": "application/json",
    })
    assert.equal(headers["User-Agent"], `${CLIENT_NAME}/2.3.4 agent=focus task=focus_actor`)
    assert.deepEqual(
      Object.keys(headers).filter((key) => key.toLowerCase() === "user-agent"),
      ["User-Agent"],
    )
    assert.equal(headers["x-ctrl-client"], CLIENT_NAME)
    assert.equal(headers["x-ctrl-agent"], "focus")
    assert.equal(headers["x-ctrl-task"], "focus_actor")
    assert.equal("X-Ctrl-Client" in headers, false)
    assert.equal("X-CTRL-TASK" in headers, false)
    assert.equal("X-Ctrl-Extra" in headers, false)
    assert.deepEqual(
      Object.keys(headers)
        .filter((key) => key.toLowerCase().startsWith("x-ctrl-"))
        .map((key) => key.toLowerCase())
        .sort(),
      ["x-ctrl-agent", "x-ctrl-client", "x-ctrl-task"],
    )
    assert.equal(headers["content-type"], "application/json")

    const direct: HeaderMap = { "uSeR-aGeNt": "ignored", "X-CTRL-CLIENT": "ignored" }
    applyCtrlIdentityHeaders(direct, { agent: "worker", task: "job" }, { CTRL_VERSION: "5.6.7" })
    assert.equal(direct["User-Agent"], `${CLIENT_NAME}/5.6.7 agent=worker task=job`)
    assert.equal(direct["uSeR-aGeNt"], undefined)
    assert.equal(direct["X-CTRL-CLIENT"], undefined)
    assert.equal(direct["x-ctrl-agent"], "worker")
    assert.equal(direct["x-ctrl-task"], "job")
  })
})

test("focus, inprocess worker and job identities produce their own headers", async () => {
  const version = clientVersion(process.env)
  const cases: Array<[CtrlPiIdentity, string, string]> = [
    [FOCUS_PI_IDENTITY, "focus", "focus_actor"],
    [WORKER_PI_IDENTITY, "worker", "worker"],
    [JOB_PI_IDENTITY, "worker", "job"],
  ]
  for (const [identity, agent, task] of cases) {
    const captured = captureExtension("/tmp/ctrl-pi-identity-missing-agent-dir", identity)
    const headers = await invokeHeaders(captured, { "user-agent": "pi/default" })
    assert.equal(headers["User-Agent"], `${CLIENT_NAME}/${version} agent=${agent} task=${task}`)
    assert.equal(headers["x-ctrl-client"], CLIENT_NAME)
    assert.equal(headers["x-ctrl-agent"], agent)
    assert.equal(headers["x-ctrl-task"], task)
  }
})

test("default export reads CTRL_PI_AGENT and CTRL_PI_TASK from the env with worker/job fallback", async () => {
  assert.deepEqual(identityFromEnv({}), { agent: "worker", task: "job" })
  assert.deepEqual(identityFromEnv({ [CTRL_PI_AGENT_ENV]: " focus ", [CTRL_PI_TASK_ENV]: " focus_actor " }), {
    agent: "focus",
    task: "focus_actor",
  })
  assert.deepEqual(identityFromEnv({ [CTRL_PI_AGENT_ENV]: "custom" }), { agent: "custom", task: "job" })
  assert.deepEqual(identityFromEnv({ [CTRL_PI_TASK_ENV]: "custom_task" }), { agent: "worker", task: "custom_task" })
  assert.deepEqual(identityFromEnv({ [CTRL_PI_AGENT_ENV]: "   ", [CTRL_PI_TASK_ENV]: "" }), {
    agent: "worker",
    task: "job",
  })

  await withEnv(
    {
      PI_CODING_AGENT_DIR: "/tmp/ctrl-pi-identity-missing-agent-dir",
      [CTRL_PI_AGENT_ENV]: undefined,
      [CTRL_PI_TASK_ENV]: undefined,
    },
    async () => {
      const fallback = await invokeHeaders(captureDefaultExtension())
      assert.match(String(fallback["User-Agent"]), /^ctrl\/\S+ agent=worker task=job$/u)
      assert.equal(fallback["x-ctrl-agent"], "worker")
      assert.equal(fallback["x-ctrl-task"], "job")
    },
  )

  await withEnv(
    {
      PI_CODING_AGENT_DIR: "/tmp/ctrl-pi-identity-missing-agent-dir",
      [CTRL_PI_AGENT_ENV]: "worker",
      [CTRL_PI_TASK_ENV]: "job",
    },
    async () => {
      const headers = await invokeHeaders(captureDefaultExtension())
      assert.match(String(headers["User-Agent"]), /^ctrl\/\S+ agent=worker task=job$/u)
      assert.equal(headers["x-ctrl-agent"], "worker")
      assert.equal(headers["x-ctrl-task"], "job")
    },
  )
})

test("workerSpawnSpec exports worker/job env through memory merging and hosted host.json", () => {
  const frame: SubmitFrame = {
    v: 2,
    type: "submit",
    jobId: "20260101T000000Z-dddddd",
    seq: 1,
    task: "task",
    cwd: "/tmp",
    session: { dir: "/tmp/sessions", resume: false },
    provider: "any-endpoint",
    model: CTRL_PI_MODEL,
    at: "2026-01-01T00:00:00.000Z",
  }
  const embedded = workerSpawnSpec(frame, "pi", { agentDir: "/tmp/ctrl-pi-identity-agent" })
  const custom = workerSpawnSpec(frame, "/usr/local/bin/pi", { agentDir: "/tmp/ctrl-pi-identity-agent" })
  for (const spec of [embedded, custom]) {
    assert.equal(spec.env?.[CTRL_PI_AGENT_ENV], "worker")
    assert.equal(spec.env?.[CTRL_PI_TASK_ENV], "job")
    const merged = sharedMemoryEnvForWorker("/tmp/agent-home", frame.jobId, spec.env ?? {})
    assert.equal(merged[CTRL_PI_AGENT_ENV], "worker")
    assert.equal(merged[CTRL_PI_TASK_ENV], "job")
  }

  const root = mkdtempSync(path.join(tmpdir(), "ctrl-pi-identity-host-"))
  try {
    const file = path.join(root, "host.json")
    const spec = { ...embedded, env: sharedMemoryEnvForWorker(root, frame.jobId, embedded.env ?? {}) }
    writeHostConfig(file, {
      jobId: frame.jobId,
      spec,
      cwd: "/tmp",
      logPath: path.join(root, "worker.log"),
      socketPath: path.join(root, "host.sock"),
      settledPath: path.join(root, "settled.json"),
    })
    const restored = readHostConfig(file)
    assert.equal(restored?.spec.env?.[CTRL_PI_AGENT_ENV], "worker")
    assert.equal(restored?.spec.env?.[CTRL_PI_TASK_ENV], "job")
  } finally {
    rmTreeSync(root)
  }
})

test("createFocusPiResources wires the requested identity into the loaded provider extension", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-pi-identity-resources-"))
  try {
    const cwd = path.join(root, "work")
    mkdirSync(cwd, { recursive: true })
    const config = resolveFocusPiConfig({ homeDir: root, env: {} })
    const version = clientVersion(process.env)
    const resources = createFocusPiResources(config)
    try {
      const headers = await extensionHeaders(resources, cwd, { "User-Agent": "pi/1.9.0" })
      assert.equal(headers["User-Agent"], `${CLIENT_NAME}/${version} agent=focus task=focus_actor`)
      assert.equal(headers["x-ctrl-client"], CLIENT_NAME)
      assert.equal(headers["x-ctrl-agent"], "focus")
      assert.equal(headers["x-ctrl-task"], "focus_actor")
    } finally {
      await resources.dispose()
    }

    const workerResources = createFocusPiResources(config, WORKER_PI_IDENTITY)
    try {
      const headers = await extensionHeaders(workerResources, cwd, { "user-agent": "pi/1.9.0" })
      assert.equal(headers["User-Agent"], `${CLIENT_NAME}/${version} agent=worker task=worker`)
      assert.equal(headers["x-ctrl-agent"], "worker")
      assert.equal(headers["x-ctrl-task"], "worker")
    } finally {
      await workerResources.dispose()
    }
  } finally {
    rmTreeSync(root)
  }
})

test("startFocusDaemon creates separate focus and inprocess worker resources unless resources are passed", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-pi-identity-daemon-"))
  const agentHome = path.join(root, "home")
  const cwd = path.join(root, "work")
  mkdirSync(agentHome, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const socketPath = path.join(root, "focus.sock")
  const seenFocus: FocusPiResources[] = []
  const seenWorker: FocusPiResources[] = []
  const echo = createEchoFocusSessionFactory()
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    piConfig: resolveFocusPiConfig({ homeDir: root, env: {} }),
    sessionFactory: {
      create: async (options) => {
        seenFocus.push(options.resources)
        return await echo.create(options)
      },
    },
    workerFactory: async (input) => {
      seenWorker.push(input.resources)
      return idleWorkerSession()
    },
  })
  const runtime = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    await runtime.pingDaemon()
    await runtime.open({
      focusId: "foc-identity-role",
      title: "identity role",
      goal: "headers",
      cwd,
      sessionDir: path.join(root, "focus-sessions"),
    })
    await runtime.workerRequest("worker_start", {
      spec: {
        jobId: "job-identity-role",
        cwd,
        task: "check identity",
        readOnly: true,
        sessionDir: path.join(root, "worker-sessions"),
        logPath: path.join(root, "worker.log"),
      },
    })
    assert.equal(seenFocus.length, 1)
    assert.equal(seenWorker.length, 1)
    assert.notEqual(seenFocus[0], seenWorker[0])
    const focusHeaders = await extensionHeaders(seenFocus[0] as FocusPiResources, cwd)
    const workerHeaders = await extensionHeaders(seenWorker[0] as FocusPiResources, cwd)
    assert.equal(focusHeaders["x-ctrl-agent"], "focus")
    assert.equal(focusHeaders["x-ctrl-task"], "focus_actor")
    assert.equal(workerHeaders["x-ctrl-agent"], "worker")
    assert.equal(workerHeaders["x-ctrl-task"], "worker")
  } finally {
    await runtime.close().catch(() => undefined)
    await server.close()
    rmTreeSync(root)
  }
})

test("startFocusDaemon reuses an explicitly passed resources object for both roles", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-pi-identity-daemon-shared-"))
  const agentHome = path.join(root, "home")
  const cwd = path.join(root, "work")
  mkdirSync(agentHome, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const config = resolveFocusPiConfig({ homeDir: root, env: {} })
  const resources = createFocusPiResources(config, { agent: "custom", task: "custom_task" })
  const seenFocus: FocusPiResources[] = []
  const seenWorker: FocusPiResources[] = []
  const echo = createEchoFocusSessionFactory()
  const server = await startFocusDaemon({
    socketPath: path.join(root, "focus.sock"),
    agentHome,
    piConfig: config,
    resources,
    sessionFactory: {
      create: async (options) => {
        seenFocus.push(options.resources)
        return await echo.create(options)
      },
    },
    workerFactory: async (input) => {
      seenWorker.push(input.resources)
      return idleWorkerSession()
    },
  })
  const runtime = new DaemonFocusActorRuntime({ agentHome, socketPath: path.join(root, "focus.sock") })
  try {
    await runtime.pingDaemon()
    await runtime.open({
      focusId: "foc-identity-shared",
      title: "shared resources",
      goal: "compat",
      cwd,
      sessionDir: path.join(root, "focus-sessions"),
    })
    await runtime.workerRequest("worker_start", {
      spec: {
        jobId: "job-identity-shared",
        cwd,
        task: "check shared resources",
        readOnly: true,
        sessionDir: path.join(root, "worker-sessions"),
        logPath: path.join(root, "worker.log"),
      },
    })
    assert.equal(seenFocus[0], resources)
    assert.equal(seenWorker[0], resources)
  } finally {
    await runtime.close().catch(() => undefined)
    await server.close()
    await resources.dispose()
    rmTreeSync(root)
  }
})

test("an openai-responses request carries the focus identity headers upstream", async () => {
  const requests: Array<{ method: string | undefined; url: string | undefined; headers: Record<string, string | string[] | undefined> }> = []
  const server = createServer((req, res) => {
    req.on("data", () => undefined)
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers })
      if (req.method === "POST" && (req.url ?? "").endsWith("/responses")) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        res.end(responsesSse("identity-ok"))
        return
      }
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}/v1`
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-pi-identity-http-"))
  try {
    seedResponsesAgent(root, baseUrl)
    const cwd = path.join(root, "work")
    mkdirSync(cwd, { recursive: true })
    const config = resolveFocusPiConfig({ homeDir: root, env: {} })
    const resources = createFocusPiResources(config)
    const backend = await createPiFocusSessionFactory().create({
      spec: {
        focusId: "foc-identity-http",
        title: "identity http",
        goal: "send identity headers",
        cwd,
        sessionDir: path.join(root, "focus-sessions"),
      },
      config,
      resources,
      restored: false,
    })
    try {
      const session = (backend as unknown as { session: AgentSession }).session
      await session.prompt("ping")
      assert.equal(requests.length, 1)
      const request = requests[0]
      assert.equal(request?.method, "POST")
      assert.equal(request?.url, "/v1/responses")
      assert.equal(request?.headers["user-agent"], `${CLIENT_NAME}/${clientVersion(process.env)} agent=focus task=focus_actor`)
      assert.equal(request?.headers["x-ctrl-client"], CLIENT_NAME)
      assert.equal(request?.headers["x-ctrl-agent"], "focus")
      assert.equal(request?.headers["x-ctrl-task"], "focus_actor")
      assert.equal(request?.headers.authorization, "Bearer test-access")
    } finally {
      await backend.dispose()
      await resources.dispose()
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error !== undefined) reject(error)
        else resolve()
      })
    })
    rmTreeSync(root)
  }
})

function seedResponsesAgent(root: string, baseUrl: string): void {
  const legacy = path.join(root, ".pi", "agent")
  mkdirSync(legacy, { recursive: true })
  writeFileSync(
    path.join(legacy, "settings.json"),
    JSON.stringify({ defaultProvider: CTRL_PI_PROVIDER_ID, defaultModel: CTRL_PI_MODEL }),
  )
  writeFileSync(
    path.join(legacy, "auth.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        type: "oauth",
        access: "test-access",
        refresh: "none",
        expires: 1,
        baseUrl,
        api: "openai-responses",
      },
    }),
  )
  writeFileSync(
    path.join(legacy, "models-store.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        checkedAt: 1,
        models: [
          {
            id: CTRL_PI_MODEL,
            name: "Local Responses Model",
            api: "openai-responses",
            baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 8192,
          },
        ],
      },
    }),
  )
}

function responsesSse(text: string): string {
  const message = {
    type: "message",
    id: "msg_identity",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  }
  const events = [
    { type: "response.created", response: { id: "resp_identity", status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_identity", role: "assistant", status: "in_progress", content: [] },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      item_id: "msg_identity",
      delta: text,
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        id: "resp_identity",
        status: "completed",
        output: [message],
        usage: {
          input_tokens: 12,
          output_tokens: 3,
          total_tokens: 15,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ]
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
}
