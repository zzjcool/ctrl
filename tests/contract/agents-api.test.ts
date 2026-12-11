import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { versionedPath } from "../../src/shared/protocol.ts"
import { currentBootId } from "../../src/server/agent-lock.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"

const AGENT = "roster"

const GATED_AGENT = "roster-gated"

const GATED_TOKEN = "roster-token-1234"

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

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

let fixture: Fixture

function spawn(name: string, opts: { root: string; workspace: string; authToken?: string }): Promise<RunningServer> {
  return startServer({
    root: opts.root,
    agent: name,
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
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-agents-api-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-agents-api-work-"))
  const gatedRoot = mkdtempSync(path.join(tmpdir(), "ctrl-agents-api-gated-root-"))
  const gatedWorkspace = mkdtempSync(path.join(tmpdir(), "ctrl-agents-api-gated-work-"))
  fixture = {
    running: await spawn(AGENT, { root, workspace }),
    gated: await spawn(GATED_AGENT, { root: gatedRoot, workspace: gatedWorkspace, authToken: GATED_TOKEN }),
    root,
    workspace,
    gatedRoot,
    gatedWorkspace,
  }
})

after(async () => {
  await fixture.running.close()
  await fixture.gated.close()
  for (const dir of [fixture.root, fixture.workspace, fixture.gatedRoot, fixture.gatedWorkspace]) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function send(
  port: number,
  method: string,
  requestPath: string,
  options: { body?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const { body } = options
  const headers: Record<string, string> = { ...options.headers }
  if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body))
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: requestPath, headers }, (response) => {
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
    })
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function api(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const encoded = body === undefined ? undefined : JSON.stringify(body)
  return send(fixture.running.port, method, requestPath, {
    ...(encoded === undefined ? {} : { body: encoded, headers: { "content-type": "application/json" } }),
  })
}

function homeOf(name: string): string {
  return path.join(fixture.root, "agents", name)
}

function writeLock(name: string, pid: number): void {
  const record = { pid, startedAt: new Date().toISOString(), owner: "server", bootId: currentBootId() }
  writeFileSync(path.join(homeOf(name), "lock"), `${JSON.stringify(record)}\n`, "utf8")
}

async function create(name: string, model?: string): Promise<void> {
  const reply = await api("POST", versionedPath("agents"), model === undefined ? { name } : { name, model })
  assert.equal(reply.status, 201, reply.text)
}

function names(listed: Reply): string[] {
  return (listed.json.agents as { name: string }[]).map((agent) => agent.name)
}

test("the roster lists the agent this server serves and reports it as running", async () => {
  const reply = await api("GET", versionedPath("agents"))
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(names(reply), [AGENT])
  const self = reply.json.agents[0]
  assert.equal(self.model, "fake-model")
  assert.equal(self.running, true, "the server holds the lock of its own agent home")
  assert.equal(typeof self.lastActiveAt, "string")
})

test("the legacy /api/agents alias answers the same roster as /api/v1/agents", async () => {
  const legacy = await api("GET", "/api/agents")
  const versioned = await api("GET", versionedPath("agents"))
  assert.equal(legacy.status, 200, legacy.text)
  assert.deepEqual(legacy.json, versioned.json)
})

test("a created agent answers 201, lands on disk, and joins the roster as not running", async () => {
  const reply = await api("POST", versionedPath("agents"), { name: "beta", model: "test/model" })
  assert.equal(reply.status, 201, reply.text)
  assert.equal(reply.json.agent.name, "beta")
  assert.equal(reply.json.agent.model, "test/model")
  assert.equal(reply.json.agent.running, false)

  const meta = JSON.parse(readFileSync(path.join(homeOf("beta"), "agent.json"), "utf8"))
  assert.equal(meta.name, "beta")
  assert.equal(meta.model, "test/model")
  assert.ok(existsSync(path.join(homeOf("beta"), "sessions", "main", "events.jsonl")))

  const listed = await api("GET", versionedPath("agents"))
  const beta = (listed.json.agents as { name: string; model: string; running: boolean }[]).find(
    (agent) => agent.name === "beta",
  )
  assert.deepEqual([beta?.model, beta?.running], ["test/model", false])
})

test("a model is optional and comes from the server when it is missing, blank or not a string that names one", async () => {
  const fallback = await api("POST", versionedPath("agents"), { name: "defaulted" })
  assert.equal(fallback.status, 201, fallback.text)
  assert.equal(fallback.json.agent.model, "fake-model")
  const blank = await api("POST", versionedPath("agents"), { name: "blanked", model: "   " })
  assert.equal(blank.status, 201, blank.text)
  assert.equal(blank.json.agent.model, "fake-model")
  const wrong = await api("POST", versionedPath("agents"), { name: "typed", model: 42 })
  assert.equal(wrong.status, 400, wrong.text)
  assert.equal(existsSync(homeOf("typed")), false)
})

test("a name that is already taken answers 409 and leaves the first agent untouched", async () => {
  const before = readFileSync(path.join(homeOf("beta"), "agent.json"), "utf8")
  const reply = await api("POST", versionedPath("agents"), { name: "beta", model: "other/model" })
  assert.equal(reply.status, 409, reply.text)
  assert.match(String(reply.json.error), /already exists/)
  assert.equal(readFileSync(path.join(homeOf("beta"), "agent.json"), "utf8"), before)
})

test("a name outside the api pattern is refused with 400 and creates nothing", async () => {
  const bad = ["Beta", "0day", "-lead", "_lead", "a.b", "a/b", "..", "../escape", "x".repeat(33), " ", "über"]
  for (const name of bad) {
    const reply = await api("POST", versionedPath("agents"), { name })
    assert.equal(reply.status, 400, `${JSON.stringify(name)}: ${reply.text}`)
    assert.match(String(reply.json.error), /invalid agent name/)
  }
  const missing = await api("POST", versionedPath("agents"), {})
  assert.equal(missing.status, 400, missing.text)
  assert.equal(existsSync(path.join(fixture.root, "escape")), false)
  assert.equal(existsSync(path.join(fixture.root, "agents", "escape")), false)
  assert.equal(existsSync(path.join(fixture.root, "agents", "Beta")), false)
})

test("deleting an agent answers 204, drops it from the roster and a second delete answers 404", async () => {
  await create("delta")
  const deleted = await api("DELETE", versionedPath("agents/delta"))
  assert.equal(deleted.status, 204, deleted.text)
  assert.equal(deleted.text, "")
  assert.equal(existsSync(homeOf("delta")), false)
  assert.equal((await api("GET", versionedPath("agents"))).json.agents.some((a: any) => a.name === "delta"), false)
  const trash = readdirSync(path.join(fixture.root, "trash"))
  assert.ok(
    trash.some((entry) => entry.startsWith("delta-")),
    `the removed agent is archived, not destroyed: ${trash.join(", ")}`,
  )
  const again = await api("DELETE", versionedPath("agents/delta"))
  assert.equal(again.status, 404, again.text)
  assert.match(String(again.json.error), /not found/)
})

test("a running agent is listed as running and refused with 409", async () => {
  await create("gamma")
  writeLock("gamma", process.pid)
  const listed = await api("GET", versionedPath("agents"))
  const gamma = (listed.json.agents as { name: string; running: boolean }[]).find((a) => a.name === "gamma")
  assert.equal(gamma?.running, true)
  const refused = await api("DELETE", versionedPath("agents/gamma"))
  assert.equal(refused.status, 409, refused.text)
  assert.match(String(refused.json.error), /is running/)
  assert.equal(existsSync(homeOf("gamma")), true)
  rmSync(path.join(homeOf("gamma"), "lock"), { force: true })
  const deleted = await api("DELETE", versionedPath("agents/gamma"))
  assert.equal(deleted.status, 204, deleted.text)
})

test("a stale lock from a dead pid does not make an agent look running", async () => {
  await create("stale")
  writeLock("stale", 2147483646)
  const listed = await api("GET", versionedPath("agents"))
  const stale = (listed.json.agents as { name: string; running: boolean }[]).find((a) => a.name === "stale")
  assert.equal(stale?.running, false)
  assert.equal((await api("DELETE", versionedPath("agents/stale"))).status, 204)
})

test("the server refuses to delete the agent it serves", async () => {
  const reply = await api("DELETE", versionedPath(`agents/${AGENT}`))
  assert.equal(reply.status, 409, reply.text)
  assert.match(String(reply.json.error), /serves it/)
  assert.equal(existsSync(homeOf(AGENT)), true)
  assert.deepEqual(names(await api("GET", versionedPath("agents"))).includes(AGENT), true)
})

test("a path that tries to climb out of the agent root is refused", async () => {
  await create("epsilon")
  for (const suffix of ["..%2Fbeta", "..%2F..%2Fetc", "%2E%2E%2Fbeta", "BETA"]) {
    const reply = await api("DELETE", versionedPath(`agents/${suffix}`))
    assert.equal(reply.status, 400, `${suffix}: ${reply.text}`)
    assert.match(String(reply.json.error), /invalid agent name/)
  }
  assert.equal(existsSync(homeOf("epsilon")), true)
  assert.equal(existsSync(homeOf("beta")), true)
})

test("the roster and every member answer only the methods they name", async () => {
  const patched = await api("PATCH", versionedPath("agents"), { name: "nope" })
  assert.equal(patched.status, 405, patched.text)
  assert.equal(patched.headers.allow, "GET, POST")
  const read = await api("GET", versionedPath("agents/beta"))
  assert.equal(read.status, 405, read.text)
  assert.equal(read.headers.allow, "DELETE")
  const deep = await api("DELETE", versionedPath("agents/beta/extra"))
  assert.equal(deep.status, 404, deep.text)
})

test("the roster needs the same session the rest of /api needs", async () => {
  const port = fixture.gated.port
  const anonymous = await send(port, "GET", versionedPath("agents"))
  assert.equal(anonymous.status, 401, anonymous.text)
  assert.deepEqual(anonymous.json, { error: "unauthorized" })
  const created = await send(port, "POST", versionedPath("agents"), {
    body: JSON.stringify({ name: "sneaky" }),
    headers: { "content-type": "application/json" },
  })
  assert.equal(created.status, 401, created.text)
  assert.equal(existsSync(path.join(fixture.gatedRoot, "agents", "sneaky")), false)
  const authorized = await send(port, "GET", versionedPath("agents"), {
    headers: { authorization: `Bearer ${GATED_TOKEN}` },
  })
  assert.equal(authorized.status, 200, authorized.text)
  assert.deepEqual(
    (authorized.json.agents as { name: string }[]).map((agent) => agent.name),
    [GATED_AGENT],
  )
})
