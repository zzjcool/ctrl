import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { mkdtempSync } from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { SESSION_COOKIE, SESSION_COOKIE_MAX_AGE_S, SESSION_CONTEXT, sessionCookieHeader } from "../../src/server/auth.ts"
import { createAppServer } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const TOKEN = "auth-cookie-test-token"

const SIGNATURE = createHmac("sha256", TOKEN).update(SESSION_CONTEXT).digest("hex")

const VALID_COOKIE = `${SESSION_COOKIE}=${SIGNATURE}`

let server: Server
let base = ""
let home = ""
let closeContext: () => void = () => {}

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ctrl-auth-cookie-"))
  const app = createAppServer({ root: home, workspace: home, authToken: TOKEN })
  server = app.server
  closeContext = () => app.ctx.memory.close()
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address() as AddressInfo
  base = `http://127.0.0.1:${address.port}`
})

after(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
  closeContext()
  rmTreeSync(home)
})

async function request(
  target: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<Response> {
  return await fetch(`${base}${target}`, { method, headers })
}

test("the session cookie header carries a 30 day Max-Age and keeps the existing attributes", () => {
  const header = sessionCookieHeader(TOKEN, SIGNATURE)
  assert.equal(SESSION_COOKIE_MAX_AGE_S, 2_592_000)
  assert.equal(
    header,
    `${SESSION_COOKIE}=${SIGNATURE}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
  )
  assert.match(header, /HttpOnly/)
  assert.match(header, /SameSite=Strict/)
  assert.match(header, /Path=\//)
  assert.match(header, /Max-Age=2592000/)
  assert.doesNotMatch(header, /Max-Age=0\b/)
  assert.doesNotMatch(header, /Expires=/i)
})

test("every request with a valid session cookie is renewed", async () => {
  const first = await request("/api/auth/status", { cookie: VALID_COOKIE })
  assert.equal(first.status, 200)
  const firstCookie = first.headers.get("set-cookie")
  assert.ok(firstCookie !== null)
  assert.match(firstCookie ?? "", /Max-Age=2592000/)

  const second = await request("/api/auth/status", { cookie: VALID_COOKIE })
  assert.equal(second.status, 200)
  const secondCookie = second.headers.get("set-cookie")
  assert.ok(secondCookie !== null)
  assert.match(secondCookie ?? "", /Max-Age=2592000/)
})

test("a request with a wrong session cookie is not renewed", async () => {
  const wrong = await request("/api/auth/status", { cookie: `${SESSION_COOKIE}=${"0".repeat(64)}` })
  assert.equal(wrong.status, 200)
  assert.equal(wrong.headers.get("set-cookie"), null)

  const missing = await request("/api/auth/status")
  assert.equal(missing.status, 200)
  assert.equal(missing.headers.get("set-cookie"), null)
})

test("a bearer request authenticates but never plants a browser cookie", async () => {
  const anonymous = await request("/api/agent")
  assert.equal(anonymous.status, 401)

  const bearer = await request("/api/agent", { authorization: `Bearer ${TOKEN}` })
  assert.equal(bearer.status, 200)
  assert.equal(bearer.headers.get("set-cookie"), null)
})

test("logout clears the cookie instead of renewing it", async () => {
  const response = await request("/api/auth/logout", { cookie: VALID_COOKIE }, "POST")
  assert.equal(response.status, 200)
  const cookie = response.headers.get("set-cookie")
  assert.ok(cookie !== null)
  assert.match(cookie ?? "", /Max-Age=0/)
  assert.doesNotMatch(cookie ?? "", /2592000/)
})
