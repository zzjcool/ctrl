import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { isPublicPath } from "../../src/server/auth.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { CONTROL_PLANE_TOOL_NAMES } from "../../src/tools/index.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "machines-contract-token-7d9f1a"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

let running: RunningServer
let root = ""
let workspace = ""
let cookie = ""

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

function send(
  method: string,
  requestPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
  authenticated = true,
): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: running.port,
        method,
        path: requestPath,
        headers: {
          ...(authenticated ? { cookie } : {}),
          ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
          ...headers,
        },
      },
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
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-machines-contract-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-machines-contract-work-"))
  running = await startServer({
    root,
    agent: "machines-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    authToken: TOKEN,
    model: "fake-model",
    dream: false,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
  })
  const login = await send("POST", "/api/v1/auth/login", { token: TOKEN }, {}, false)
  assert.equal(login.status, 200, login.text)
  const header = login.headers["set-cookie"]
  cookie = Array.isArray(header) ? String(header[0]) : String(header)
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

test("machines API is authenticated, non-public and origin-protected", async () => {
  assert.equal(isPublicPath("/api/machines"), false)
  assert.equal(isPublicPath("/api/v1/machines"), false)
  assert.equal(isPublicPath("/api/v1/machines/mach-1/test"), false)
  assert.equal(isPublicPath("/api/v1/machines/local/metrics"), false)
  assert.equal(isPublicPath("/api/v1/machines/mach-1/metrics"), false)
  const anonymous = await send("GET", "/api/v1/machines", undefined, {}, false)
  assert.equal(anonymous.status, 401)
  const anonymousMetrics = await send("GET", "/api/v1/machines/local/metrics", undefined, {}, false)
  assert.equal(anonymousMetrics.status, 401)
  const foreign = await send("GET", "/api/v1/machines", undefined, { origin: "https://evil.example" })
  assert.equal(foreign.status, 403)
  const foreignMetrics = await send("GET", "/api/v1/machines/local/metrics", undefined, { origin: "https://evil.example" })
  assert.equal(foreignMetrics.status, 403)
})

async function createContractMachine(): Promise<{ id: string; privateKey: string }> {
  const initial = await send("GET", "/api/v1/machines")
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.json.machines.map((machine: { id: string }) => machine.id), ["local"])
  assert.equal(initial.json.machines[0].builtin, true)
  const privateKey = "-----BEGIN OPENSSH PRIVATE KEY-----\ncontract-secret-body-6c1f\n-----END OPENSSH PRIVATE KEY-----"
  const baseInput = {
    name: "contract-dev",
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "key", privateKey },
    tags: ["dev", "staging"],
  }
  const withRoots = await send("POST", "/api/v1/machines", { ...baseInput, roots: [{ path: "/srv/app", access: "rw" }] })
  assert.equal(withRoots.status, 400, withRoots.text)
  assert.match(String(withRoots.json.error), /unexpected field/u)
  const withDefaultRoot = await send("POST", "/api/v1/machines", { ...baseInput, defaultRoot: "/srv/app" })
  assert.equal(withDefaultRoot.status, 400, withDefaultRoot.text)
  assert.match(String(withDefaultRoot.json.error), /unexpected field/u)
  const created = await send("POST", "/api/v1/machines", baseInput)
  assert.equal(created.status, 201, created.text)
  assert.equal(created.json.roots, undefined)
  assert.equal(created.json.defaultRoot, undefined)
  assert.equal(created.json.hasCredential, true)
  assert.equal(created.json.authType, "key")
  assert.equal(created.text.includes("contract-secret-body-6c1f"), false)
  assert.equal(created.json.credentialRef, undefined)
  const id = String(created.json.id)
  assert.match(id, /^mach-/u)

  const listed = await send("GET", "/api/v1/machines")
  assert.equal(listed.status, 200)
  assert.equal(listed.text.includes("contract-secret-body-6c1f"), false)
  assert.equal(listed.json.machines.length, 2)
  const detail = await send("GET", `/api/v1/machines/${id}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.text.includes("contract-secret-body-6c1f"), false)
  assert.deepEqual(detail.json.associatedRoles, [])
  assert.equal(detail.json.roots, undefined)
  assert.equal(detail.json.defaultRoot, undefined)
  return { id, privateKey }
}

async function verifyContractMachineLifecycle(id: string, privateKey: string): Promise<void> {
  const tested = await send("POST", `/api/v1/machines/${id}/test`)
  assert.equal(tested.status, 200, tested.text)
  assert.equal(tested.json.ok, false)
  assert.equal(tested.json.needsTrust, false)
  assert.equal(["offline", "auth_failed", "unknown"].includes(tested.json.state), true)
  const probed = await send("POST", `/api/v1/machines/${id}/probe`)
  assert.equal(probed.status, 200)
  assert.equal(probed.json.ok, false)
  assert.equal(probed.json.errorCode, "HOST_KEY_UNKNOWN")
  const wrongTrust = await send("POST", `/api/v1/machines/${id}/trust`, { fingerprint: "SHA256:not-the-host-key" })
  assert.ok(wrongTrust.status >= 400)
  const badPatchRoots = await send("PATCH", `/api/v1/machines/${id}`, { roots: [{ path: "relative", access: "rw" }] })
  assert.equal(badPatchRoots.status, 400)
  assert.match(String(badPatchRoots.json.error), /unexpected field/u)
  const badPatchDefaultRoot = await send("PATCH", `/api/v1/machines/${id}`, { defaultRoot: "/srv/app/logs" })
  assert.equal(badPatchDefaultRoot.status, 400)
  assert.match(String(badPatchDefaultRoot.json.error), /unexpected field/u)
  const patched = await send("PATCH", `/api/v1/machines/${id}`, { name: "contract-dev-2", tags: ["dev"] })
  assert.equal(patched.status, 200, patched.text)
  assert.equal(patched.json.name, "contract-dev-2")
  assert.equal(patched.json.tags.includes("staging"), false)
  assert.equal(patched.json.roots, undefined)
  assert.equal(patched.json.defaultRoot, undefined)

  const agentCred = await send("POST", `/api/v1/machines/${id}/credential`, { type: "agent" })
  assert.equal(agentCred.status, 200)
  assert.equal(agentCred.json.hasCredential, false)
  assert.equal(agentCred.json.authType, "agent")
  const keyCred = await send("POST", `/api/v1/machines/${id}/credential`, { privateKey })
  assert.equal(keyCred.status, 200)
  assert.equal(keyCred.json.hasCredential, true)
  assert.equal(keyCred.text.includes("contract-secret-body-6c1f"), false)
  const audit = await send("GET", `/api/v1/machines/${id}/audit`)
  assert.equal(audit.status, 200)
  assert.ok(audit.json.items.some((item: { action: string }) => item.action === "credential"))
  assert.ok(audit.json.items.some((item: { action: string }) => item.action === "test"))
  assert.equal(typeof audit.json.total, "number")
  assert.ok(audit.json.total >= audit.json.items.length)
  assert.equal(audit.json.limit, 100)
  assert.equal(audit.json.offset, 0)
  const oneAudit = await send("GET", `/api/v1/machines/${id}/audit?limit=1&offset=0`)
  assert.equal(oneAudit.status, 200)
  assert.equal(oneAudit.json.items.length, 1)
  assert.equal(oneAudit.json.total, audit.json.total)
  const nextAudit = await send("GET", `/api/v1/machines/${id}/audit?limit=1&offset=1`)
  assert.equal(nextAudit.status, 200)
  assert.equal(nextAudit.json.items.length, 1)
  assert.notEqual(nextAudit.json.items[0].id, oneAudit.json.items[0].id)
  const localMetrics = await send("GET", "/api/v1/machines/local/metrics")
  assert.equal(localMetrics.status, 200)
  assert.equal(localMetrics.json.machineId, "local")
  assert.equal(typeof localMetrics.json.available, "boolean")
  assert.equal(localMetrics.json.ttlMs, 4000)
  assert.equal(typeof localMetrics.json.generatedAt, "string")
  for (const key of ["cpuPercent", "memPercent", "netRxBps", "netTxBps"]) assert.ok(key in localMetrics.json)
  const remoteMetrics = await send("GET", `/api/v1/machines/${id}/metrics`)
  assert.equal(remoteMetrics.status, 200)
  assert.equal(remoteMetrics.json.machineId, id)
  assert.equal(typeof remoteMetrics.json.available, "boolean")
  assert.equal(remoteMetrics.text.includes("contract-secret-body-6c1f"), false)
}

async function verifyContractRoles(id: string): Promise<string> {
  const templates = await send("GET", "/api/v1/roles/templates")
  assert.equal(templates.status, 200)
  const names = templates.json.templates.map((template: { name: string }) => template.name)
  assert.deepEqual(names, ["本机助手", "远程开发者", "只读巡检"])
  for (const template of templates.json.templates as Array<Record<string, unknown>>) {
    assert.equal(template.machinePolicy, undefined)
    assert.equal("machinePolicy" in template, false)
    assert.equal(typeof template.systemPrompt, "string")
  }
  const inspector = templates.json.templates.find((template: { id: string }) => template.id === "preset-read-only-inspector")
  assert.equal(inspector.machinePolicy, undefined)
  assert.match(String(inspector.systemPrompt), /只读巡检/u)

  const retiredCreate = await send("POST", "/api/v1/roles", {
    name: "contract-retired-policy",
    machinePolicy: { version: 1, machines: { mode: "selected", ids: [id], tags: [], default: id } },
  })
  assert.equal(retiredCreate.status, 400, retiredCreate.text)
  assert.match(String(retiredCreate.json.error), /machinePolicy is retired; bind machines with machines; Focus Agent tools are unified/u)

  const role = await send("POST", "/api/v1/roles", {
    name: "contract-remote-role",
    workdir: "/srv/app",
    machines: [id],
  })
  assert.equal(role.status, 201, role.text)
  assert.deepEqual(role.json.machines, ["local", id])
  assert.equal(role.json.machinePolicy, undefined)
  const getRole = await send("GET", `/api/v1/roles/${role.json.id}`)
  assert.equal(getRole.status, 200)
  assert.deepEqual(getRole.json.machines, ["local", id])
  assert.equal(getRole.json.machinePolicy, undefined)
  const bound = await send("POST", "/api/v1/roles", {
    name: "contract-bound-role",
    workdir: "/srv/remote-only",
    machines: [id, "local", id],
  })
  assert.equal(bound.status, 201, bound.text)
  assert.deepEqual(bound.json.machines, ["local", id])
  assert.equal(bound.json.machinePolicy, undefined)
  const boundGet = await send("GET", `/api/v1/roles/${bound.json.id}`)
  assert.deepEqual(boundGet.json.machines, ["local", id])
  const boundInvalid = await send("PATCH", `/api/v1/roles/${bound.json.id}`, { machines: ["missing-machine"] })
  assert.equal(boundInvalid.status, 400)
  assert.match(boundInvalid.json.error, /unknown machine/u)
  const retiredUpdate = await send("PATCH", `/api/v1/roles/${role.json.id}`, {
    machinePolicy: { version: 1, machines: { mode: "selected", ids: ["mach-missing"], tags: [], default: "mach-missing" } },
  })
  assert.equal(retiredUpdate.status, 400, retiredUpdate.text)
  assert.match(String(retiredUpdate.json.error), /machinePolicy is retired; bind machines with machines; Focus Agent tools are unified/u)
  const boundCleared = await send("PATCH", `/api/v1/roles/${bound.json.id}`, { machines: ["local"] })
  assert.equal(boundCleared.status, 200, boundCleared.text)
  assert.deepEqual(boundCleared.json.machines, ["local"])
  assert.equal(boundCleared.json.machinePolicy, undefined)
  const clearedGet = await send("GET", `/api/v1/roles/${bound.json.id}`)
  assert.equal(clearedGet.status, 200)
  assert.deepEqual(clearedGet.json.machines, ["local"])
  assert.equal(clearedGet.json.machinePolicy, undefined)
  await send("DELETE", `/api/v1/roles/${bound.json.id}`)
  const legacyRole = await send("POST", "/api/v1/roles", { name: "contract-legacy-role", workdir: workspace })
  assert.equal(legacyRole.status, 201, legacyRole.text)
  assert.equal(legacyRole.json.machines, undefined)
  assert.equal(legacyRole.json.machinePolicy, undefined)
  const legacyUpdate = await send("PATCH", `/api/v1/roles/${legacyRole.json.id}`, { description: "still local" })
  assert.equal(legacyUpdate.status, 200, legacyUpdate.text)
  assert.equal(legacyUpdate.json.machines, undefined)
  assert.equal(legacyUpdate.json.machinePolicy, undefined)
  return String(role.json.id)
}

async function verifyContractDelete(id: string, roleId: string): Promise<void> {
  const conflict = await send("DELETE", `/api/v1/machines/${id}`)
  assert.equal(conflict.status, 409)
  assert.ok(conflict.json.roles.some((entry: { id: string }) => entry.id === roleId))
  await send("DELETE", `/api/v1/roles/${roleId}`)
  const deleted = await send("DELETE", `/api/v1/machines/${id}`)
  assert.equal(deleted.status, 200, deleted.text)
  assert.equal(deleted.json.deleted, true)
  const gone = await send("GET", `/api/v1/machines/${id}`)
  assert.equal(gone.status, 404)
}

test("machines CRUD, credential masking, trust flow and delete conflicts over HTTP", async () => {
  const { id, privateKey } = await createContractMachine()
  await verifyContractMachineLifecycle(id, privateKey)
  const roleId = await verifyContractRoles(id)
  await verifyContractDelete(id, roleId)
})

test("legacy machine rows with roots_json and default_root remain readable, editable and testable", async () => {
  const db = running.ctx.memory.handle()
  if (db === undefined) throw new Error("memory database is unavailable")
  const legacyRoots = JSON.stringify([{ path: "/srv/legacy", access: "rw" }])
  const id = "mach-legacy-roots-contract"
  const stamp = new Date().toISOString()
  db.prepare(
    `INSERT INTO machines (id, name, kind, host, port, username, credential_ref, tags_json, roots_json, default_root, policy_json, state, health_json, host_key_json, created_at, updated_at)
     VALUES (?, ?, 'ssh', ?, ?, ?, NULL, '[]', ?, ?, '{}', 'unknown', NULL, NULL, ?, ?)`,
  ).run(id, "legacy-roots-box", "127.0.0.1", 1, "root", legacyRoots, "/srv/legacy", stamp, stamp)
  try {
    const detail = await send("GET", `/api/v1/machines/${id}`)
    assert.equal(detail.status, 200, detail.text)
    assert.equal(detail.json.roots, undefined)
    assert.equal(detail.json.defaultRoot, undefined)
    const patched = await send("PATCH", `/api/v1/machines/${id}`, { name: "legacy-roots-box-2", tags: ["legacy"] })
    assert.equal(patched.status, 200, patched.text)
    assert.equal(patched.json.name, "legacy-roots-box-2")
    assert.equal(patched.json.roots, undefined)
    assert.equal(patched.json.defaultRoot, undefined)
    const row = db.prepare("SELECT roots_json, default_root FROM machines WHERE id = ?").get(id) as { roots_json?: string; default_root?: string }
    assert.equal(row.roots_json, legacyRoots)
    assert.equal(row.default_root, "/srv/legacy")
    const tested = await send("POST", `/api/v1/machines/${id}/test`)
    assert.equal(tested.status, 200, tested.text)
    assert.equal(tested.json.ok, false)
    assert.equal(tested.json.machine.roots, undefined)
    assert.equal(tested.json.machine.defaultRoot, undefined)
    const columns = db.prepare("PRAGMA table_info(machines)").all() as Array<{ name?: string; dflt_value?: string; notnull?: number }>
    const rootsColumn = columns.find((column) => column.name === "roots_json")
    const defaultRootColumn = columns.find((column) => column.name === "default_root")
    assert.equal(rootsColumn?.notnull, 1)
    assert.equal(rootsColumn?.dflt_value, "'[]'")
    assert.equal(defaultRootColumn?.notnull, 1)
    assert.equal(defaultRootColumn?.dflt_value, "''")
  } finally {
    db.prepare("DELETE FROM machines WHERE id = ?").run(id)
  }
})

test("machine_manage is registered in the main control plane", () => {
  assert.ok(CONTROL_PLANE_TOOL_NAMES.includes("machine_manage"))
})
