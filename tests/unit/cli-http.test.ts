import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { API_TIMEOUT_MS, ApiError, DEFAULT_API_HOST, DEFAULT_API_PORT, apiRequest, baseUrl, readToken } from "../../src/cli/http.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubReply, StubServer } from "../support/cli-stub.ts"
import { rmTree } from "../support/scratch.ts"

const stubs: StubServer[] = []
const savedHost = process.env.CTRL_HOST
const savedPort = process.env.CTRL_PORT

before(() => {
  delete process.env.CTRL_HOST
  delete process.env.CTRL_PORT
})

after(async () => {
  if (savedHost === undefined) delete process.env.CTRL_HOST
  else process.env.CTRL_HOST = savedHost
  if (savedPort === undefined) delete process.env.CTRL_PORT
  else process.env.CTRL_PORT = savedPort
  for (const stub of stubs) await stub.close()
})

async function stub(handler: Parameters<typeof startStub>[0]): Promise<StubServer> {
  const started = await startStub(handler)
  stubs.push(started)
  return started
}

const CLEAN_ENV: NodeJS.ProcessEnv = {}

test("the default base url is loopback on the server's own port", () => {
  assert.equal(baseUrl({}, CLEAN_ENV), `http://${DEFAULT_API_HOST}:${DEFAULT_API_PORT}`)
  assert.equal(baseUrl(), "http://127.0.0.1:7333")
})

test("--host and --port beat CTRL_HOST and CTRL_PORT", () => {
  const env: NodeJS.ProcessEnv = { CTRL_HOST: "10.0.0.7", CTRL_PORT: "9000" }
  assert.equal(baseUrl({}, env), "http://10.0.0.7:9000")
  assert.equal(baseUrl({ host: "127.0.0.1", port: 7334 }, env), "http://127.0.0.1:7334")
  assert.equal(baseUrl({ host: "127.0.0.1" }, env), "http://127.0.0.1:9000")
  assert.equal(baseUrl({ port: 7000 }, env), "http://10.0.0.7:7000")
})

test("an IPv6 host is bracketed and a bad CTRL_PORT is refused", () => {
  assert.equal(baseUrl({ host: "::1", port: 7333 }, CLEAN_ENV), "http://[::1]:7333")
  assert.equal(baseUrl({ host: "[::1]", port: 7333 }, CLEAN_ENV), "http://[::1]:7333")
  assert.throws(() => baseUrl({}, { CTRL_PORT: "seventy" }), /CTRL_PORT must be a port number/u)
  assert.throws(() => baseUrl({}, { CTRL_PORT: "70000" }), /CTRL_PORT must be between 0 and 65535/u)
})

test("readToken prefers CTRL_TOKEN and falls back to the token file", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-cli-token-"))
  try {
    assert.equal(readToken(CLEAN_ENV, home), undefined)
    await mkdir(path.join(home, ".ctrl"), { recursive: true })
    await writeFile(path.join(home, ".ctrl", "token"), "file-token\n")
    assert.equal(readToken(CLEAN_ENV, home), "file-token")
    await writeFile(path.join(home, ".ctrl", "auth-token"), "server-token\n")
    assert.equal(readToken(CLEAN_ENV, home), "server-token")
    assert.equal(readToken({ CTRL_TOKEN: "env-token" }, home), "env-token")
    assert.equal(readToken({ CTRL_TOKEN: "  env-token " }, home), "env-token")
    assert.equal(readToken({ CTRL_TOKEN: "   " }, home), "server-token")
    await writeFile(path.join(home, ".ctrl", "token"), "  \n")
    await rm(path.join(home, ".ctrl", "auth-token"))
    assert.equal(readToken(CLEAN_ENV, home), undefined)
  } finally {
    await rmTree(home)
  }
})

test("apiRequest appends its path to the base url and decodes JSON", async () => {
  const server = await stub((request) => ({ status: 200, body: { path: request.url, ok: true } }))
  const body = await apiRequest<{ path: string; ok: boolean }>("/api/v1/agent", {
    host: server.host,
    port: server.port,
    env: CLEAN_ENV,
    token: null,
  })
  assert.deepEqual(body, { path: "/api/v1/agent", ok: true })
  const [recorded] = server.requests
  assert.equal(recorded?.method, "GET")
  assert.equal(recorded?.url, "/api/v1/agent")
  assert.equal(recorded?.headers.accept, "application/json")
  assert.equal(recorded?.headers.authorization, undefined)
})

test("apiRequest sends a JSON body and the bearer token when it has one", async () => {
  const server = await stub(() => ({ status: 202, body: { accepted: true } }))
  await apiRequest("/api/v1/agent/messages", {
    host: server.host,
    port: server.port,
    method: "POST",
    body: { text: "hello" },
    token: "secret",
    env: CLEAN_ENV,
  })
  const [recorded] = server.requests
  assert.equal(recorded?.method, "POST")
  assert.equal(recorded?.headers["content-type"], "application/json")
  assert.equal(recorded?.headers.authorization, "Bearer secret")
  assert.deepEqual(JSON.parse(recorded?.body ?? ""), { text: "hello" })
})

test("a token in the environment reaches the request header", async () => {
  const server = await stub(() => ({ status: 200, body: {} }))
  await apiRequest("/api/v1/counts", { host: server.host, port: server.port, env: { CTRL_TOKEN: "from-env" } })
  assert.equal(server.requests[0]?.headers.authorization, "Bearer from-env")
})

test("a non-2xx reply becomes an ApiError carrying the status and the body", async () => {
  const reply: StubReply = { status: 404, body: { error: "no such job: abc" } }
  const server = await stub(() => reply)
  await assert.rejects(
    apiRequest("/api/v1/jobs/abc", { host: server.host, port: server.port, env: CLEAN_ENV, token: null }),
    (error: unknown) => {
      assert.ok(error instanceof ApiError, "the error must be an ApiError")
      assert.equal(error.status, 404)
      assert.deepEqual(error.body, { error: "no such job: abc" })
      assert.match(error.message, /no such job: abc/u)
      return true
    },
  )
})

test("a refused connection names the url and why it failed", async () => {
  const gone = await startStub(() => ({ status: 200, body: {} }))
  await gone.close()
  await assert.rejects(
    apiRequest("/api/v1/agent", { host: gone.host, port: gone.port, env: CLEAN_ENV, token: null }),
    /GET http:\/\/127\.0\.0\.1:\d+\/api\/v1\/agent failed: .*ECONNREFUSED/u,
  )
})

test("a request with no answer is cut off with the timeout it was given", async () => {
  assert.equal(API_TIMEOUT_MS, 30_000)
  const server = await stub(() => "hang")
  const started = Date.now()
  await assert.rejects(
    apiRequest("/api/v1/agent", { host: server.host, port: server.port, timeoutMs: 60, env: CLEAN_ENV, token: null }),
    /GET \/api\/v1\/agent timed out after 60ms/u,
  )
  assert.ok(Date.now() - started < 5_000, "the timeout must fire long before the default 30s")
})
