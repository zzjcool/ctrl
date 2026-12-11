import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import {
  PAIR_API_PATH,
  SESSION_COOKIE,
  createAuth,
  isPublicPath,
  pairPageHtml,
} from "../../src/server/auth.ts"
import { createAppServer } from "../../src/server/server.ts"
import {
  PAIR_CODE_ALPHABET,
  PAIR_CODE_LENGTH,
  PAIR_CODE_TTL_MS,
  PAIR_PAGE_PATH,
  isPairCode,
  newPairCode,
} from "../../src/shared/pair.ts"
import { API_ROOT } from "../../src/shared/protocol.ts"
import { rmTreeSync } from "../support/scratch.ts"

const TOKEN = "auth-pair-test-token"

const CODE_A = "ABC234DE"

const CODE_B = "FGH567JK"

const CODE_C = "MNP89QRS"

let server: Server

let base = ""

let home = ""

let closeContext: () => void = () => {}

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ctrl-auth-pair-"))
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
  return await fetch(`${base}${target}`, { method: opts.method ?? "GET", headers, body })
}

async function sessionCookie(): Promise<string> {
  const login = await call(`${API_ROOT}/auth/login`, { method: "POST", body: { token: TOKEN } })
  assert.equal(login.status, 200)
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  assert.ok(cookie.startsWith(`${SESSION_COOKIE}=`), cookie)
  return cookie
}

test("a pairing code is eight Crockford base32 characters with the confusables left out", () => {
  assert.equal(PAIR_CODE_LENGTH, 8)
  assert.equal(PAIR_CODE_ALPHABET, "0123456789ABCDEFGHJKMNPQRSTVWXYZ")
  const code = newPairCode()
  assert.equal(code.length, 8)
  assert.ok(isPairCode(code), code)
  assert.doesNotMatch(code, /[ILOU]/)
  for (const character of code) assert.ok(PAIR_CODE_ALPHABET.includes(character), character)
  assert.equal(newPairCode(() => Buffer.alloc(8, 31)), "ZZZZZZZZ")
  assert.equal(newPairCode(() => Buffer.alloc(8, 0)), "00000000")
  assert.equal(isPairCode(code.toLowerCase()), false)
  assert.equal(isPairCode("ABC234D"), false)
  assert.equal(isPairCode("ABC234DE "), false)
})

test("a registered code waits in the pending table instead of handing out a session", async () => {
  const registered = await call(PAIR_API_PATH, { method: "POST", body: { code: CODE_A } })
  assert.equal(registered.status, 200)
  assert.deepEqual(await registered.json(), { status: "pending", code: CODE_A, expiresInMs: PAIR_CODE_TTL_MS })
  assert.equal(registered.headers.get("set-cookie"), null, "registering a code must not sign anybody in")
  const waiting = await call(`${PAIR_API_PATH}/${CODE_A}`)
  assert.equal(waiting.status, 200)
  assert.deepEqual(await waiting.json(), { status: "pending" })
})

test("approval needs the existing browser session, and the device claims the token exactly once", async () => {
  const anonymous = await call(`${PAIR_API_PATH}/${CODE_A}/approve`, { method: "POST", body: {} })
  assert.equal(anonymous.status, 401)
  const cookie = await sessionCookie()
  const approved = await call(`${PAIR_API_PATH}/${CODE_A}/approve`, { method: "POST", body: {}, cookie })
  assert.equal(approved.status, 200)
  assert.deepEqual(await approved.json(), { status: "approved", code: CODE_A })
  const claimed = await call(`${PAIR_API_PATH}/${CODE_A}`)
  assert.equal(claimed.status, 200)
  assert.deepEqual(await claimed.json(), { status: "approved", token: TOKEN })
  const second = await call(`${PAIR_API_PATH}/${CODE_A}`)
  assert.equal(second.status, 404)
  const reapproved = await call(`${PAIR_API_PATH}/${CODE_A}/approve`, { method: "POST", body: {}, cookie })
  assert.equal(reapproved.status, 404)
})

test("a code that is already waiting cannot be registered twice", async () => {
  const first = await call(PAIR_API_PATH, { method: "POST", body: { code: CODE_B } })
  assert.equal(first.status, 200)
  const duplicate = await call(PAIR_API_PATH, { method: "POST", body: { code: CODE_B } })
  assert.equal(duplicate.status, 409)
  const settled = await call(PAIR_API_PATH, { method: "POST", body: { code: CODE_B.toLowerCase() } })
  assert.equal(settled.status, 409, "the same code in lower case is the same code")
})

test("a malformed code is refused before it can take a slot in the pending table", async () => {
  for (const code of ["", "abc", "ABC234D", "ABC234DEE", "ABC234DI"]) {
    const reply = await call(PAIR_API_PATH, { method: "POST", body: { code } })
    assert.equal(reply.status, 400, code)
  }
  const missing = await call(PAIR_API_PATH, { method: "POST", body: {} })
  assert.equal(missing.status, 400)
  assert.equal((await call(`${PAIR_API_PATH}/ABC234DEE`)).status, 404)
})

test("an unknown code is a 404 for both the poll and the approval", async () => {
  assert.equal((await call(`${PAIR_API_PATH}/${CODE_C}`)).status, 404)
  const cookie = await sessionCookie()
  assert.equal((await call(`${PAIR_API_PATH}/${CODE_C}/approve`, { method: "POST", body: {}, cookie })).status, 404)
})

test("a pending code dies of old age and can neither be approved nor claimed", () => {
  let clock = 1_000
  const auth = createAuth({ required: true, token: "clock-token", tokenPath: "/nowhere", now: () => clock })
  assert.equal(auth.registerPairCode(CODE_A), true)
  assert.equal(auth.registerPairCode(CODE_A), false)
  clock += PAIR_CODE_TTL_MS
  assert.deepEqual(auth.pairPoll(CODE_A), { status: "pending" }, "the last millisecond of the five minutes still counts")
  clock += 1
  assert.equal(auth.approvePairCode(CODE_A), false)
  assert.equal(auth.pairPoll(CODE_A), undefined)
  assert.equal(auth.registerPairCode(CODE_C), true, "the expired code frees its own slot")
})

test("an approved code keeps the token until something claims it, and only once", () => {
  let clock = 5_000
  const auth = createAuth({ required: true, token: "clock-token", tokenPath: "/nowhere", now: () => clock })
  assert.equal(auth.registerPairCode(CODE_B), true)
  assert.equal(auth.approvePairCode(CODE_B), true)
  clock += 1_000
  assert.deepEqual(auth.pairPoll(CODE_B), { status: "approved", token: "clock-token" })
  assert.equal(auth.pairPoll(CODE_B), undefined)
})

test("the pairing page is public and only a signed-in browser is offered the approve button", () => {
  assert.ok(isPublicPath(PAIR_PAGE_PATH))
  assert.ok(isPublicPath(`${PAIR_PAGE_PATH}/anything`))
  const signedOut = pairPageHtml({ code: CODE_A, signedIn: false })
  assert.match(signedOut, /先登录这台浏览器/u)
  assert.doesNotMatch(signedOut, /id="approve"/u)
  assert.match(signedOut, new RegExp(CODE_A, "u"))
  const signedIn = pairPageHtml({ code: CODE_A, signedIn: true })
  assert.match(signedIn, /id="approve"/u)
  assert.ok(signedIn.includes(`${PAIR_API_PATH}/${CODE_A}/approve`), signedIn)
  assert.doesNotMatch(signedIn, /<script src=/u, "the page is served as it is, with no build step and no bundle")
  assert.doesNotMatch(signedIn, /\{\{[A-Z_]/u, "the page invents no template placeholder mechanism")
})

test("the served page answers the browser's session, and a bad link is a 400", async () => {
  const anonymous = await call(`${PAIR_PAGE_PATH}?code=${CODE_B}`)
  assert.equal(anonymous.status, 200)
  assert.match(anonymous.headers.get("content-type") ?? "", /text\/html/u)
  const anonymousHtml = await anonymous.text()
  assert.match(anonymousHtml, /先登录这台浏览器/u)
  assert.doesNotMatch(anonymousHtml, /id="approve"/u)

  const cookie = await sessionCookie()
  const signedIn = await call(`${PAIR_PAGE_PATH}?code=${CODE_B}`, { cookie })
  assert.equal(signedIn.status, 200)
  assert.match(await signedIn.text(), /id="approve"/u)

  assert.equal((await call(PAIR_PAGE_PATH)).status, 400)
  assert.equal((await call(`${PAIR_PAGE_PATH}?code=nope`)).status, 400)
})
