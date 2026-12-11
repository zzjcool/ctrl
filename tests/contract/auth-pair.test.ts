import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { PAIR_API_PATH, SESSION_COOKIE } from "../../src/server/auth.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { PAIR_CODE_TTL_MS, PAIR_PAGE_PATH } from "../../src/shared/pair.ts"
import { API_ROOT, versionedPath } from "../../src/shared/protocol.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "contract-pair-token"

const CODE = "ABC234DE"

const OTHER = "FGH567JK"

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

let running: RunningServer

let root = ""

let workspace = ""

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-pair-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-pair-work-"))
  running = await startServer({
    root,
    agent: "pairing",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    createLlm: () => idleLlm(),
    authToken: TOKEN,
  })
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

async function call(
  target: string,
  opts: { method?: string; body?: unknown; cookie?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (opts.cookie !== undefined) headers.cookie = opts.cookie
  let body: string | undefined
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json"
    body = JSON.stringify(opts.body)
  }
  return await fetch(`${running.url}${target}`, { method: opts.method ?? "GET", headers, body })
}

async function sessionCookie(): Promise<string> {
  const login = await call(versionedPath("/auth/login"), { method: "POST", body: { token: TOKEN } })
  assert.equal(login.status, 200)
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  assert.ok(cookie.startsWith(`${SESSION_COOKIE}=`), cookie)
  return cookie
}

test("the pairing api lives under the versioned root and answers before any token does", async () => {
  assert.equal(PAIR_API_PATH, versionedPath("/auth/pair"))
  assert.equal((await call(versionedPath("/agent"))).status, 401, "the rest of v1 stays closed")
  const registered = await call(PAIR_API_PATH, { method: "POST", body: { code: CODE } })
  assert.equal(registered.status, 200)
  assert.deepEqual(await registered.json(), { status: "pending", code: CODE, expiresInMs: PAIR_CODE_TTL_MS })
  const waiting = await call(`${PAIR_API_PATH}/${CODE}`)
  assert.equal(waiting.status, 200)
  assert.deepEqual(await waiting.json(), { status: "pending" })
})

test("the browser approves with its own session and the cli claims the long-term token once", async () => {
  assert.equal((await call(`${PAIR_API_PATH}/${CODE}/approve`, { method: "POST", body: {} })).status, 401)
  const cookie = await sessionCookie()
  const approved = await call(`${PAIR_API_PATH}/${CODE}/approve`, { method: "POST", body: {}, cookie })
  assert.equal(approved.status, 200)
  const claimed = await call(`${PAIR_API_PATH}/${CODE}`)
  assert.deepEqual(await claimed.json(), { status: "approved", token: TOKEN })
  assert.equal((await call(`${PAIR_API_PATH}/${CODE}`)).status, 404)
})

test("the token the device walked away with opens the gated api", async () => {
  const cookie = await sessionCookie()
  assert.equal((await call(PAIR_API_PATH, { method: "POST", body: { code: OTHER } })).status, 200)
  assert.equal((await call(`${PAIR_API_PATH}/${OTHER}/approve`, { method: "POST", body: {}, cookie })).status, 200)
  const claimed = (await (await call(`${PAIR_API_PATH}/${OTHER}`)).json()) as { token?: string }
  assert.equal(claimed.token, TOKEN)
  assert.equal((await call(versionedPath("/agent"))).status, 401, "a session cookie on the device is not what the cli holds")
  const bearer = await fetch(`${running.url}${versionedPath("/agent")}`, {
    headers: { authorization: `Bearer ${String(claimed.token)}` },
  })
  assert.equal(bearer.status, 200)
  assert.equal((await call(`${PAIR_API_PATH}/${OTHER}`)).status, 404, "one token, one claim")
})

test("the page and the refusal codes hold on the real server", async () => {
  const page = await call(`${PAIR_PAGE_PATH}?code=${OTHER}`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get("content-type") ?? "", /text\/html/u)
  assert.match(await page.text(), /先登录这台浏览器/u)
  const cookie = await sessionCookie()
  const signedIn = await call(`${PAIR_PAGE_PATH}?code=${OTHER}`, { cookie })
  assert.match(await signedIn.text(), /id="approve"/u)
  assert.equal((await call(`${PAIR_PAGE_PATH}?code=${OTHER}x`)).status, 400)
  assert.equal((await call(PAIR_API_PATH, { method: "POST", body: { code: OTHER } })).status, 200)
  assert.equal((await call(PAIR_API_PATH, { method: "POST", body: { code: OTHER } })).status, 409)
  assert.equal((await call(PAIR_API_PATH, { method: "POST", body: { code: "nope" } })).status, 400)
  assert.equal((await call(`${PAIR_API_PATH}/MNP89QRS`)).status, 404)
  assert.equal((await call(`${API_ROOT}/agent`, { method: "GET" })).status, 401)
})
