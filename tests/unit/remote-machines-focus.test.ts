import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { MachineService } from "../../src/machines/service.ts"
import { createRoleService } from "../../src/focus/roles.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { roleTemplates } from "../../src/shared/machine-types.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-llm.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTree } from "../support/scratch.ts"

let sshd: SshdFixture | undefined
let llm: FakeLlm

before(async () => {
  sshd = await startSshdFixture()
  llm = await startFakeLlm()
})

after(async () => {
  sshd?.dispose()
  await llm?.close()
})

interface Reply {
  status: number
  text: string
  json: any
}

function request(port: number, method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try { json = JSON.parse(text) } catch { json = undefined }
          resolve({ status: response.statusCode ?? 0, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor<T>(read: () => Promise<T | undefined>, what: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

interface DaemonFlow {
  running: RunningServer
  machineId: string
  roleId: string
  workDir: string
}

async function setupDaemonFlow(
  root: string,
  workspace: string,
  fixture: SshdFixture,
  workDir: string,
  onRunning: (running: RunningServer) => void,
): Promise<DaemonFlow> {
  seedFakePiAuth(root, llm.url)
  const running = await startServer({
    root,
    agent: "remote-focus",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_API_KEY: "test-key" },
  })
  onRunning(running)
  await running.ctx.focusActors?.reattachActive()
  const db = running.ctx.memory.handle()
  assert.ok(db, "server memory database is open")
  const machineService = new MachineService({ db, ctrlRoot: root })
  const machine = machineService.create({
    name: "daemon-box",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    tags: ["dev"],
  })
  const machineId = String(machine.id)
  const tested = await machineService.test(machineId)
  await machineService.trust(machineId, { fingerprint: String(tested.fingerprint) })
  const roleService = createRoleService({ db, config: resolveFocusPiConfig({ ctrlRoot: root }) })
  const template = roleTemplates().find((entry) => entry.id === "preset-remote-developer")
  assert.ok(template)
  assert.equal(Object.hasOwn(template, "machinePolicy"), false)
  const role = await roleService.createRole({
    name: "daemon-remote-role",
    description: template.description,
    systemPrompt: template.systemPrompt,
    workdir: workDir,
    machines: [machineId],
  })
  assert.deepEqual(role.machines, ["local", machineId])
  assert.equal(Object.hasOwn(role, "machinePolicy"), false)
  return { running, machineId, roleId: role.id, workDir }
}

function queueDaemonScripts(): void {
  llm.reset()
  llm.push({ stream: true, toolCalls: [{ name: "read", arguments: { path: "hello.txt" } }] })
  llm.push({ stream: true, toolCalls: [{ name: "write", arguments: { path: "notes/new.txt", content: "daemon-write\n" } }] })
  llm.push({ stream: true, toolCalls: [{ name: "edit", arguments: { path: "notes/new.txt", edits: [{ oldText: "daemon-write", newText: "daemon-edited" }] } }] })
  llm.push({ stream: true, toolCalls: [{ name: "bash", arguments: { command: "cat notes/new.txt" } }] })
  llm.push({ stream: true, content: "远端流程完成" })
  llm.push({ stream: true, content: "收到" })
}

async function waitDaemonCompletion(workDir: string): Promise<void> {
  await waitFor(async () => {
    if (!existsSync(path.join(workDir, "notes/new.txt"))) return undefined
    if (!readFileSync(path.join(workDir, "notes/new.txt"), "utf8").includes("daemon-edited")) return undefined
    const bodiesWithBashResult = llm.bodies.filter((body) => body.messages.some((message) => {
      const content = JSON.stringify(message.content)
      return content.includes("daemon-edited") && message.role === "tool"
    }))
    return bodiesWithBashResult.length > 0 ? true : undefined
  }, "focus remote flow completion", 30000)
}

function assertDaemonActivity(finalView: Record<string, any>, machineId: string, workDir: string): void {
  const activity = Array.isArray(finalView.activity) ? finalView.activity as Array<Record<string, unknown>> : []
  const toolResults = activity.filter((entry) => entry.kind === "tool_result")
  const toolCalls = activity.filter((entry) => entry.kind === "tool_call")
  assert.ok(toolResults.length >= 4, `expected 4 tool results in activity, got ${toolResults.length}`)
  assert.ok(toolCalls.length >= 4, `expected 4 tool calls in activity, got ${toolCalls.length}`)
  for (const entry of [...toolResults, ...toolCalls]) {
    assert.equal(entry.machineId, machineId, `activity entry missing machineId: ${JSON.stringify(entry)}`)
    assert.equal(entry.machineName, "daemon-box")
    assert.equal(entry.cwd, workDir)
  }
}

function assertDaemonPrompt(finalView: Record<string, any>, workDir: string): void {
  const allText = JSON.stringify(finalView)
  assert.match(allText, /daemon-box/u)
  assert.ok(llm.bodies.length >= 5, `expected at least 5 LLM requests, got ${llm.bodies.length}`)
  const promptText = JSON.stringify(llm.bodies)
  assert.match(promptText, /\[执行位置\]/u)
  assert.match(promptText, /access: rw/u)
  assert.match(promptText, /daemon-box/u)
  assert.match(promptText, new RegExp(workDir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"))
  assert.match(promptText, /remote-daemon-hello/u)
  assert.match(promptText, /daemon-edited/u)
}

test("a real focus daemon runs remote read/write/edit/bash tools end to end", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-remote-focus-e2e-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-remote-focus-work-"))
  const workDir = path.join(root, "remote-project")
  mkdirSync(workDir, { recursive: true })
  writeFileSync(path.join(workDir, "hello.txt"), "remote-daemon-hello\n")
  let running: RunningServer | undefined
  try {
    const flow = await setupDaemonFlow(root, workspace, sshd, workDir, (server) => { running = server })
    queueDaemonScripts()
    const opened = await request(flow.running.port, "POST", "/api/v1/focus", {
      title: "remote daemon focus",
      goal: "verify remote tools through the focus daemon",
      stages: ["执行", "验收"],
      role: flow.roleId,
      machine: flow.machineId,
      cwd: workDir,
    })
    assert.equal(opened.status, 200, opened.text)
    assert.equal(opened.json.item.machineId, flow.machineId)
    assert.equal(opened.json.item.machineName, "daemon-box")
    assert.equal(opened.json.item.cwd, workDir)
    const focusId = String(opened.json.item.id)
    await waitDaemonCompletion(workDir)
    const reply = await request(flow.running.port, "GET", `/api/v1/focus/${focusId}/events`)
    const finalView = reply.json as Record<string, any>
    await request(flow.running.port, "POST", `/api/v1/focus/${focusId}/drop`, { reason: "remote flow test complete" })
    assertDaemonActivity(finalView, flow.machineId, workDir)
    assertDaemonPrompt(finalView, workDir)
    assert.equal(readFileSync(path.join(workDir, "notes/new.txt"), "utf8"), "daemon-edited\n")
    assert.equal(existsSync(path.join(workspace, "notes/new.txt")), false)
  } finally {
    if (running !== undefined) await running.close()
    rmSync(workDir, { recursive: true, force: true })
    await rmTree(root)
    await rmTree(workspace)
  }
})
