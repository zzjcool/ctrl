import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { USAGE, parseArgs } from "../../src/cli/index.ts"
import { AUTH_PAIR_PATH, pairCodePath, runAuthLoginCommand } from "../../src/cli/commands/auth.ts"
import { readToken } from "../../src/cli/http.ts"
import { PAIR_CODE_TTL_MS } from "../../src/shared/pair.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubServer } from "../support/cli-stub.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CODE = "ABC234DE"

const TOKEN = "cli-login-token"

let stub: StubServer

let home = ""

let registered: string[] = []

let polls = 0

let reply: (path: string) => { status: number; body: unknown } = () => ({ status: 404, body: { error: "no route" } })

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ctrl-auth-login-"))
  stub = await startStub((request) => {
    if (request.method === "POST" && request.path === AUTH_PAIR_PATH) {
      const body = JSON.parse(request.body) as { code?: string }
      registered.push(body.code ?? "")
      return { status: 200, body: { status: "pending", code: body.code, expiresInMs: PAIR_CODE_TTL_MS } }
    }
    return reply(request.path)
  })
})

after(async () => {
  await stub.close()
  rmTreeSync(home)
})

function tokenPath(): string {
  return path.join(home, ".ctrl", "auth-token")
}

function approved(approvals: number): void {
  reply = (asked) => {
    if (asked !== pairCodePath(CODE)) return { status: 404, body: { error: "no route" } }
    polls += 1
    return polls < approvals
      ? { status: 200, body: { status: "pending" } }
      : { status: 200, body: { status: "approved", token: TOKEN } }
  }
}

function pollsSince(mark: number): number {
  return stub.requests.slice(mark).filter((entry) => entry.method === "GET" && entry.path === pairCodePath(CODE)).length
}

function baseOptions() {
  return {
    host: stub.host,
    port: stub.port,
    json: false,
    home,
    env: {},
    token: null,
    code: CODE,
    intervalMs: 1,
    deadlineMs: 5_000,
  }
}

test("auth login parses as its own command and shows up in the usage text", () => {
  assert.equal(parseArgs(["auth", "login"]).mode, "auth-login")
  assert.equal(parseArgs(["auth", "login", "--json"]).json, true)
  assert.ok(USAGE.includes("ctrl auth login [--json]"))
  assert.match(USAGE, /login +print a one-time pairing link/u)
  assert.throws(
    () => parseArgs(["auth"]),
    (error: unknown) => error instanceof Error && /auth needs a subcommand: login, status/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["auth", "login", "extra"]),
    (error: unknown) => error instanceof Error && /unexpected argument: extra/u.test(error.message),
  )
})

test("login registers the code, keeps polling while it waits, then writes the token the server handed out", async () => {
  polls = 0
  registered = []
  approved(3)
  const out: string[] = []
  const err: string[] = []
  const code = await runAuthLoginCommand({
    ...baseOptions(),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  })
  assert.equal(code, 0, err.join("\n"))
  assert.deepEqual(registered, [CODE], "the cli mints the code and asks the server to hold it")
  assert.equal(pollsSince(0), 3, "two pending polls before the approved one")
  assert.match(out.join("\n"), new RegExp(`http://127\\.0\\.0\\.1:${stub.port}/pair\\?code=${CODE}`, "u"))
  assert.match(out.join("\n"), /approved — wrote/u)
  assert.equal(readFileSync(tokenPath(), "utf8"), `${TOKEN}\n`)
  assert.equal(statSync(tokenPath()).mode & 0o777, 0o600)
  assert.equal(readToken({}, home), TOKEN, "ctrl status picks the token up without CTRL_TOKEN")
})

test("the same login prints the facts as json when asked", async () => {
  polls = 0
  approved(1)
  const out: string[] = []
  const code = await runAuthLoginCommand({ ...baseOptions(), json: true, out: (line) => out.push(line), err: () => {} })
  assert.equal(code, 0)
  const printed = JSON.parse(out.join("\n")) as Record<string, unknown>
  assert.equal(printed.status, "approved")
  assert.equal(printed.code, CODE)
  assert.equal(printed.tokenFile, tokenPath())
  assert.match(String(printed.url), new RegExp(`/pair\\?code=${CODE}$`, "u"))
  assert.equal(printed.token, undefined, "the token is written to the file instead of being spilled to the terminal")
})

test("a code no browser approves expires into a failure and leaves no token behind", async () => {
  const fresh = mkdtempSync(path.join(tmpdir(), "ctrl-auth-login-expired-"))
  try {
    polls = 0
    reply = (asked) =>
      asked === pairCodePath(CODE) ? { status: 200, body: { status: "pending" } } : { status: 404, body: {} }
    const err: string[] = []
    const code = await runAuthLoginCommand({
      ...baseOptions(),
      home: fresh,
      deadlineMs: 25,
      intervalMs: 1,
      out: () => {},
      err: (line) => err.push(line),
    })
    assert.equal(code, 1)
    assert.match(err.join("\n"), /expired before a browser approved it/u)
    assert.equal(existsSync(path.join(fresh, ".ctrl", "auth-token")), false)
  } finally {
    rmTreeSync(fresh)
  }
})

test("a code the server already forgot fails at the first poll", async () => {
  polls = 0
  reply = () => ({ status: 404, body: { error: "unknown or expired pairing code" } })
  const mark = stub.requests.length
  const err: string[] = []
  const code = await runAuthLoginCommand({ ...baseOptions(), out: () => {}, err: (line) => err.push(line) })
  assert.equal(code, 1)
  assert.match(err.join("\n"), /gone \(expired or already claimed\)/u)
  assert.equal(pollsSince(mark), 1, "a 404 ends the wait instead of spinning for five minutes")
})

test("a refused registration is reported instead of waiting out the clock", async () => {
  const refused = await startStub(() => ({ status: 409, body: { error: "this pairing code is already waiting for approval" } }))
  try {
    const err: string[] = []
    const code = await runAuthLoginCommand({
      ...baseOptions(),
      host: refused.host,
      port: refused.port,
      out: () => {},
      err: (line) => err.push(line),
    })
    assert.equal(code, 1)
    assert.match(err.join("\n"), /409/u)
    assert.match(err.join("\n"), /already waiting for approval/u)
  } finally {
    await refused.close()
  }
})
