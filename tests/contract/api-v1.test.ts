import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { ctrlVersion } from "../../src/shared/ctrl-version.ts"
import { API_ROOT, API_VERSION, SUPPORTED_API_VERSIONS, WORKER_PROTOCOL, unversion, versionedPath } from "../../src/shared/protocol.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { isPublicPath } from "../../src/server/auth.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "apiv1"

const GATED_AGENT = "apiv1-gated"

const GATED_TOKEN = "{{SECRET_5f1c1c6a}}"

const EVIL_ORIGIN = "https://evil.example"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

interface Fixture {
  running: RunningServer
  gated: RunningServer
  root: string
  workspace: string
  gatedRoot: string
  gatedWorkspace: string
}

interface SendOptions {
  body?: Buffer | string
  headers?: Record<string, string>
}

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

let fixture: Fixture

async function start(agent: string, opts: { root: string; workspace: string; authToken?: string }): Promise<RunningServer> {
  return await startServer({
    root: opts.root,
    agent,
    workspace: opts.workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    createLlm: () => idleLlm(),
    ...(opts.authToken === undefined ? {} : { authToken: opts.authToken }),
  })
}

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-apiv1-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-apiv1-work-"))
  const gatedRoot = await mkdtemp(path.join(tmpdir(), "ctrl-apiv1-gated-root-"))
  const gatedWorkspace = await mkdtemp(path.join(tmpdir(), "ctrl-apiv1-gated-work-"))
  const running = await start(AGENT, { root, workspace })
  const gated = await start(GATED_AGENT, { root: gatedRoot, workspace: gatedWorkspace, authToken: GATED_TOKEN })
  fixture = { running, gated, root, workspace, gatedRoot, gatedWorkspace }
})

after(async () => {
  await fixture.running.close()
  await fixture.gated.close()
  for (const dir of [fixture.root, fixture.workspace, fixture.gatedRoot, fixture.gatedWorkspace]) {
    await rmTree(dir)
  }
})

function send(port: number, method: string, requestPath: string, options: SendOptions = {}): Promise<Reply> {
  const { body, headers = {} } = options
  const declared: Record<string, string> = { ...headers }
  if (body !== undefined && declared["content-length"] === undefined) {
    declared["content-length"] = String(
      typeof body === "string" ? Buffer.byteLength(body) : body.byteLength,
    )
  }
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method, path: requestPath, headers: declared },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

const api = (method: string, requestPath: string, options: SendOptions = {}): Promise<Reply> =>
  send(fixture.running.port, method, requestPath, options)

interface OpenStream {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: () => string
  close: () => void
}

function openStream(port: number, requestPath: string): Promise<OpenStream> {
  return new Promise<OpenStream>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path: requestPath }, (response) => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => {
        body += chunk
      })
      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        text: () => body,
        close: () => {
          req.destroy()
          response.destroy()
        },
      })
    })
    req.on("error", reject)
    req.end()
  })
}

async function waitFor(read: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const PARITY_PATHS = [
  "health",
  "jobs",
  "focus",
  "questions",
  "memories?kind=lesson",
  "proposals",
  "sops",
  "counts",
  "settings",
  "dev-mode",
  "autonomy",
]

test("every legacy GET answers the same status and body through /api/v1", async () => {
  for (const suffix of PARITY_PATHS) {
    const legacy = await api("GET", `/api/${suffix}`)
    const versioned = await api("GET", versionedPath(suffix))
    assert.equal(legacy.status, 200, `/api/${suffix}: ${legacy.text}`)
    assert.equal(versioned.status, legacy.status, `${API_ROOT}/${suffix}: ${versioned.text}`)
    assert.deepEqual(versioned.json, legacy.json, `${API_ROOT}/${suffix} answers a different body than /api/${suffix}`)
    assert.equal(versioned.headers["content-type"], legacy.headers["content-type"])
  }
})

test("the versioned stream path answers the same event stream as the legacy one", async () => {
  const legacy = await openStream(fixture.running.port, "/api/stream")
  const versioned = await openStream(fixture.running.port, versionedPath("stream"))
  try {
    for (const [label, stream] of [["/api/stream", legacy], [versionedPath("stream"), versioned]] as const) {
      assert.equal(stream.status, 200, `${label} answered ${stream.status}`)
      assert.match(String(stream.headers["content-type"]), /^text\/event-stream/, label)
      assert.equal(stream.headers["cache-control"], "no-cache", label)
      await waitFor(() => stream.text().includes("event: hello"), `${label} hello frame`)
      await waitFor(() => stream.text().includes("event: snapshot"), `${label} snapshot frame`)
      assert.match(stream.text(), /"topics":\["turn\.delta"/, `${label} names the topics the server pushes`)
    }
  } finally {
    legacy.close()
    versioned.close()
  }
})

test("unversion strips only a known version and keeps an unknown one verbatim", () => {
  assert.deepEqual(unversion("/api/v1/jobs"), { pathname: "/api/jobs", version: "v1" })
  assert.deepEqual(unversion("/api/v1"), { pathname: "/api", version: "v1" })
  assert.deepEqual(unversion("/api/v2/jobs"), { pathname: "/api/v2/jobs", version: "v2" })
  assert.deepEqual(unversion("/api/jobs"), { pathname: "/api/jobs" })
  assert.deepEqual(unversion("/api/vendor/jobs"), { pathname: "/api/vendor/jobs" })
  assert.deepEqual(unversion("/vendor/mermaid/x.mjs"), { pathname: "/vendor/mermaid/x.mjs" })
  assert.deepEqual(SUPPORTED_API_VERSIONS, [API_VERSION])
  assert.equal(API_ROOT, `/api/${API_VERSION}`)
  assert.equal(versionedPath("health"), "/api/v1/health")
  assert.equal(versionedPath("/health/"), "/api/v1/health")
  assert.equal(versionedPath(""), API_ROOT)
})

test("an unknown api version is refused with the versions this server speaks", async () => {
  const reply = await api("GET", "/api/v2/jobs")
  assert.equal(reply.status, 404, reply.text)
  assert.deepEqual(reply.json.supported, ["v1"])
  assert.match(String(reply.json.error), /v2/)
})

test("the public path set covers the versioned health and auth paths without widening the script whitelist", () => {
  assert.equal(isPublicPath("/api/v1/health"), true)
  assert.equal(isPublicPath("/api/v1/time"), true)
  assert.equal(isPublicPath("/api/v1/auth/status"), true)
  assert.equal(isPublicPath("/api/v1/jobs"), false)
  assert.equal(isPublicPath("/api/v2/health"), false)
  assert.equal(isPublicPath("/api/v1/bundle.js"), true)
  assert.equal(isPublicPath("/api/v1/bundle.mjs"), true)
})

test("the time endpoint is public, unversioned, uncached and never answers 304 from an etag", async () => {
  const before = Date.now()
  const legacy = await api("GET", "/api/time")
  const versioned = await api("GET", versionedPath("time"))
  const after = Date.now()
  for (const [label, reply] of [["/api/time", legacy], [versionedPath("time"), versioned]] as const) {
    assert.equal(reply.status, 200, `${label}: ${reply.text}`)
    assert.match(String(reply.headers["content-type"]), /^application\/json/)
    assert.equal(reply.headers["cache-control"], "no-store", `${label} is never cached`)
    assert.equal(reply.headers.etag, undefined, `${label} carries no etag`)
    const nowMs = Number(reply.json.nowMs)
    assert.ok(Number.isFinite(nowMs), `${label} carries milliseconds`)
    assert.equal(Date.parse(String(reply.json.serverNow)), nowMs, `${label} ISO matches milliseconds`)
    assert.ok(nowMs >= before - 1_000 && nowMs <= after + 1_000, `${label} sits in the request window`)
  }
  const conditional = await api("GET", versionedPath("time"), { headers: { "if-none-match": 'W/"stale"' } })
  assert.equal(conditional.status, 200, "a conditional request still returns fresh time")
  assert.equal(conditional.headers.etag, undefined)
  const gated = await send(fixture.gated.port, "GET", versionedPath("time"))
  assert.equal(gated.status, 200, "time is readable before login")
  assert.equal((await api("POST", versionedPath("time"), { body: "{}", headers: { "content-type": "application/json" } })).status, 405)
})

test("the version root describes the protocol it speaks, and legacy /api says the same", async () => {
  const versioned = await api("GET", API_ROOT)
  assert.equal(versioned.status, 200, versioned.text)
  assert.equal(versioned.json.apiVersion, "v1")
  assert.equal(versioned.json.workerProtocol, WORKER_PROTOCOL)
  assert.equal(versioned.json.workerProtocol, "ctrl-worker-v2", "the worker protocol version is part of the public root")
  assert.equal(versioned.json.ctrlVersion, ctrlVersion())
  assert.match(String(versioned.json.ctrlVersion), /^\d+\.\d+\.\d+/)
  assert.ok(Array.isArray(versioned.json.topics), versioned.text)
  assert.ok(versioned.json.topics.includes("turn.state"), versioned.text)
  const legacy = await api("GET", "/api")
  assert.equal(legacy.status, 200, legacy.text)
  assert.deepEqual(legacy.json, versioned.json)
})

test("an image body is still allowed on the versioned upload route", async () => {
  const reply = await api("POST", versionedPath("agent/images"), {
    body: PNG_1X1,
    headers: { "content-type": "image/png" },
  })
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.bytes, PNG_1X1.byteLength)
  assert.equal(path.dirname(reply.json.path), path.join(fixture.root, "agents", AGENT, "media"))
})

test("a versioned health read skips the origin check the way legacy health does", async () => {
  const versioned = await api("GET", versionedPath("health"), { headers: { origin: EVIL_ORIGIN } })
  assert.equal(versioned.status, 200, versioned.text)
  assert.equal(versioned.json.status, "ok")
  const other = await api("GET", versionedPath("jobs"), { headers: { origin: EVIL_ORIGIN } })
  assert.equal(other.status, 403, "a non-health v1 route still refuses a foreign origin")
})

test("a versioned read without a session cookie is refused just like the legacy one", async () => {
  const port = fixture.gated.port
  const anonymous = await send(port, "GET", versionedPath("jobs"))
  assert.equal(anonymous.status, 401, anonymous.text)
  assert.deepEqual(anonymous.json, { error: "unauthorized" })
  const health = await send(port, "GET", versionedPath("health"))
  assert.equal(health.status, 200, health.text)
})

test("the versioned auth routes open a session the versioned reads accept", async () => {
  const port = fixture.gated.port
  const status = await send(port, "GET", versionedPath("auth/status"))
  assert.equal(status.status, 200, status.text)
  assert.deepEqual(status.json, { required: true, authenticated: false })
  const login = await send(port, "POST", versionedPath("auth/login"), {
    body: JSON.stringify({ token: GATED_TOKEN }),
    headers: { "content-type": "application/json" },
  })
  assert.equal(login.status, 200, login.text)
  const cookie = login.headers["set-cookie"]
  const header = Array.isArray(cookie) ? cookie[0] : cookie
  assert.ok(typeof header === "string" && header.startsWith("ctrl_session="), login.text)
  const jobs = await send(port, "GET", versionedPath("jobs"), { headers: { cookie: header } })
  assert.equal(jobs.status, 200, jobs.text)
  assert.ok(Array.isArray(jobs.json.jobs), jobs.text)
})

test("the version endpoint names the build stamp the served page is stamped with", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-build-version-"))
  const stampPath = path.join(dir, "build-stamp.json")
  await writeFile(stampPath, JSON.stringify({ sha: "abc1234def", builtAt: "2026-12-15T00:00:00.000Z" }), "utf8")
  const previous = process.env.CTRL_BUILD_STAMP_PATH
  process.env.CTRL_BUILD_STAMP_PATH = stampPath
  try {
    const versioned = await api("GET", versionedPath("version"))
    assert.equal(versioned.status, 200, versioned.text)
    assert.deepEqual(versioned.json, {
      build: "abc1234def",
      builtAt: "2026-12-15T00:00:00.000Z",
      ctrlVersion: ctrlVersion(),
    })
    const legacy = await api("GET", "/api/version")
    assert.deepEqual(legacy.json, versioned.json, "/api/version and /api/v1/version answer the same body")
    const page = await api("GET", "/index.html")
    assert.equal(page.status, 200, page.text)
    assert.match(page.text, /<meta name="ctrl-build" content="abc1234def" \/>/, "the page carries the build it was served with")
    const post = await api("POST", versionedPath("version"))
    assert.equal(post.status, 405, post.text)
    const health = await api("GET", "/api/health")
    assert.equal(health.status, 200, health.text)
    assert.deepEqual(health.json, { status: "ok", agent: AGENT }, "/api/health keeps its exact shape")
    const anonymous = await send(fixture.gated.port, "GET", versionedPath("version"))
    assert.equal(anonymous.status, 401, anonymous.text)
  } finally {
    if (previous === undefined) delete process.env.CTRL_BUILD_STAMP_PATH
    else process.env.CTRL_BUILD_STAMP_PATH = previous
    await rmTree(dir)
  }
})
