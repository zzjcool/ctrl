import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createRoleService } from "../../src/focus/roles.ts"
import { createRemoteCodingToolDefinitions, remoteToolProfile } from "../../src/machines/remote-tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { migrateRoleMachinesFromLegacyPolicy } from "../../src/memory/machines-schema.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { focusSessionToolPlan } from "../../src/runtime/focus-session.ts"
import { workerSessionToolPlan, type WorkerRunSpec } from "../../src/runtime/inprocess-worker.ts"
import {
  FOCUS_AGENT_CODING_TOOLS,
  FOCUS_AGENT_CODEMODE_TOOL,
  FOCUS_AGENT_MEMORY_TOOLS,
  FOCUS_AGENT_READ_ONLY_TOOLS,
} from "../../src/shared/focus-agent-tools.ts"
import { parseRoleSnapshot } from "../../src/shared/role-types.ts"
import { ensureCtrlPiAgentDir } from "../../src/shared/ctrl-pi.ts"
import { rmTreeSync } from "../support/scratch.ts"

const MACHINE_ID = "mach-focus-tools-remote"

function seedMachine(db: ReturnType<typeof openMemoryDb>, policy: Record<string, unknown> = {}): void {
  const now = "2026-12-28T00:00:00.000Z"
  db.prepare(
    "INSERT INTO machines (id, name, kind, host, port, username, tags_json, policy_json, state, created_at, updated_at) VALUES (?, ?, 'ssh', ?, 22, ?, '[]', ?, 'online', ?, ?)",
  ).run(MACHINE_ID, "gpu-box", "127.0.0.1", "root", JSON.stringify(policy), now, now)
}

function workerSpec(readOnly: boolean): WorkerRunSpec {
  return {
    jobId: "job-focus-tools",
    cwd: "/tmp",
    task: "inspect toolset",
    readOnly,
    sessionDir: "/tmp/session",
    logPath: "/tmp/log",
  }
}

function assertUnifiedCodingPlan(plan: { tools: string[]; excludeTools: string[] }, label: string): void {
  for (const tool of FOCUS_AGENT_CODING_TOOLS) {
    assert.equal(plan.tools.includes(`+${tool}`), true, `${label}: session plan enables ${tool}`)
    assert.equal(plan.excludeTools.includes(tool), false, `${label}: session plan does not exclude ${tool}`)
  }
  assert.equal(plan.tools.includes(`+${FOCUS_AGENT_CODEMODE_TOOL}`), true, `${label}: session plan enables codemode`)
}

test("new remote Focus snapshot without machinePolicy resolves the unified agent toolset and worker parity", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-tools-"))
  const db = openMemoryDb(":memory:")
  try {
    seedMachine(db)
    const config = resolveFocusPiConfig({ ctrlRoot: root, env: {} })
    ensureCtrlPiAgentDir(config)
    const roles = createRoleService({ db, config })
    const role = await roles.createRole({ name: "new-remote-role", workdir: "/root", machines: [MACHINE_ID] })
    assert.equal("machinePolicy" in role, false)
    const snapshot = roles.roleSnapshot(role.id)
    assert.ok(snapshot)
    assert.equal("machinePolicy" in snapshot, false)
    assert.deepEqual(snapshot.machines, ["local", MACHINE_ID])
    const runtime = {
      machineId: MACHINE_ID,
      roleId: role.id,
      roleSnapshot: snapshot,
      cwd: "/root",
      ctrlRoot: root,
      db,
    }
    const profile = remoteToolProfile(runtime)
    assert.equal(profile.roleFound, true)
    assert.equal(profile.machineAllowed, true)
    assert.deepEqual(profile.allowedCoding, [...FOCUS_AGENT_CODING_TOOLS])
    assert.equal(profile.codemode, true)
    const pi = await import("@earendil-works/pi-coding-agent")
    const defs = createRemoteCodingToolDefinitions(pi, runtime)
    assert.deepEqual(defs.map((def) => def.name).sort(), [...FOCUS_AGENT_CODING_TOOLS].sort())
    const remotePlan = focusSessionToolPlan(profile)
    assertUnifiedCodingPlan(remotePlan, "remote focus")
    assert.equal(remotePlan.excludeTools.includes("powershell"), true, "remote focus excludes powershell")
    const fullWorker = workerSessionToolPlan(workerSpec(false), profile)
    assert.deepEqual(
      fullWorker.tools,
      [...FOCUS_AGENT_CODING_TOOLS, ...FOCUS_AGENT_MEMORY_TOOLS, FOCUS_AGENT_CODEMODE_TOOL],
    )
    assert.equal(fullWorker.excludeTools.includes("bash"), false)
    const readOnlyWorker = workerSessionToolPlan(workerSpec(true), profile)
    assert.deepEqual(
      readOnlyWorker.tools,
      [...FOCUS_AGENT_READ_ONLY_TOOLS, ...FOCUS_AGENT_MEMORY_TOOLS, FOCUS_AGENT_CODEMODE_TOOL],
    )
    assert.equal(readOnlyWorker.tools.includes("bash"), false)
    assert.equal(readOnlyWorker.tools.includes("write"), false)
    assert.equal(readOnlyWorker.tools.includes("edit"), false)
  } finally {
    db.close()
    rmTreeSync(root)
  }
})

test("local Focus and local workers share the unified toolset and remote denies unbound roles", async () => {
  const db = openMemoryDb(":memory:")
  try {
    seedMachine(db)
    const localPlan = focusSessionToolPlan(undefined)
    assertUnifiedCodingPlan(localPlan, "local focus")
    assert.deepEqual(
      workerSessionToolPlan(workerSpec(false), undefined).tools,
      [...FOCUS_AGENT_CODING_TOOLS, ...FOCUS_AGENT_MEMORY_TOOLS, FOCUS_AGENT_CODEMODE_TOOL],
    )
    const localSnapshot = parseRoleSnapshot({
      id: "role-local",
      name: "local",
      description: "",
      systemPrompt: "",
      workdir: "",
      skills: [],
      mcpServers: [],
      extensions: [],
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    })
    assert.ok(localSnapshot)
    const unbound = remoteToolProfile({
      machineId: MACHINE_ID,
      roleId: "role-local",
      roleSnapshot: localSnapshot,
      cwd: "/root",
      ctrlRoot: "/tmp",
      db,
    })
    assert.equal(unbound.machineAllowed, false)
    assert.deepEqual(unbound.allowedCoding, [])
    assert.equal(unbound.codemode, false)
    const deniedPlan = focusSessionToolPlan(unbound)
    assert.deepEqual(deniedPlan.tools, [])
    for (const tool of FOCUS_AGENT_CODING_TOOLS) assert.equal(deniedPlan.excludeTools.includes(tool), true)
    assert.equal(deniedPlan.excludeTools.includes("codemode"), true)
    const deniedWorker = workerSessionToolPlan(workerSpec(false), unbound)
    assert.deepEqual(deniedWorker.tools, [...FOCUS_AGENT_MEMORY_TOOLS])
    for (const tool of FOCUS_AGENT_CODING_TOOLS) assert.equal(deniedWorker.excludeTools.includes(tool), true)
    db.prepare("UPDATE machines SET policy_json = ? WHERE id = ?").run(JSON.stringify({ disabled: true, allowedRoleIds: [] }), MACHINE_ID)
    const bound = parseRoleSnapshot({
      ...localSnapshot,
      id: "role-bound",
      machines: [MACHINE_ID],
    })
    assert.ok(bound)
    const disabled = remoteToolProfile({
      machineId: MACHINE_ID,
      roleId: "role-bound",
      roleSnapshot: bound,
      cwd: "/root",
      ctrlRoot: "/tmp",
      db,
    })
    assert.equal(disabled.machineAllowed, false)
    assert.deepEqual(disabled.allowedCoding, [])
  } finally {
    db.close()
  }
})

test("legacy machinePolicy roles and snapshots migrate to explicit machine binding with unified tools", async () => {
  const db = openMemoryDb(":memory:")
  try {
    seedMachine(db)
    const now = "2026-12-28T00:00:00.000Z"
    const legacyPolicy = {
      version: 1,
      machines: { mode: "selected", ids: [MACHINE_ID], tags: [], default: "local" },
      tools: {
        read: true,
        grep: true,
        find: true,
        ls: true,
        write: false,
        edit: false,
        bash: false,
        codemode: true,
        upload: false,
        pty: false,
        ports: false,
        remoteMcp: false,
        machineManage: false,
      },
      approval: { remoteBash: "deny", remoteWrite: "deny", machineManage: "deny" },
      limits: { bashTimeoutSec: 600, maxConcurrent: 4 },
    }
    db.prepare(
      "INSERT INTO roles (id, name, description, system_prompt, workdir, skills_json, mcp_servers_json, extensions_json, created_at, updated_at, machine_policy_json, machines_json) VALUES ('role-legacy', 'legacy', '', '', '', '[]', '[]', '[]', ?, ?, ?, NULL)",
    ).run(now, now, JSON.stringify(legacyPolicy))
    migrateRoleMachinesFromLegacyPolicy(db)
    const row = db.prepare("SELECT machines_json, machine_policy_json FROM roles WHERE id = 'role-legacy'").get() as Record<string, unknown>
    assert.deepEqual(JSON.parse(String(row.machines_json)), ["local", MACHINE_ID])
    assert.equal(String(row.machine_policy_json), "{}")
    const legacySnapshot = parseRoleSnapshot({
      id: "role-legacy",
      name: "legacy",
      description: "",
      systemPrompt: "",
      workdir: "",
      skills: [],
      mcpServers: [],
      extensions: [],
      machinePolicy: legacyPolicy,
      createdAt: now,
      updatedAt: now,
    })
    assert.ok(legacySnapshot)
    assert.deepEqual(legacySnapshot.machines, ["local", MACHINE_ID])
    const profile = remoteToolProfile({
      machineId: MACHINE_ID,
      roleId: "role-legacy",
      roleSnapshot: legacySnapshot,
      cwd: "/root",
      ctrlRoot: "/tmp",
      db,
    })
    assert.equal(profile.machineAllowed, true)
    assert.deepEqual(profile.allowedCoding, [...FOCUS_AGENT_CODING_TOOLS])
    assert.equal(profile.codemode, true)
    assertUnifiedCodingPlan(focusSessionToolPlan(profile), "legacy migrated snapshot")
  } finally {
    db.close()
  }
})
