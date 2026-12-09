import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { openMemoryDb } from "../../src/memory/db.ts"
import { test } from "node:test"
import type { ArgIssue } from "../../src/engine/arg-check.ts"
import {
  __resetArgCheckStatsForTests,
  ARG_ISSUE_KINDS,
  argCheckStats,
} from "../../src/engine/arg-check-stats.ts"
import { executeTool } from "../../src/engine/tools.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import type { AppContext } from "../../src/server/route-shared.ts"

const parameters: Record<string, unknown> = {
  type: "object",
  properties: {
    path: { type: "string" },
    mode: { type: "string", enum: ["fast", "slow"] },
    limit: { type: "number" },
  },
  required: ["path"],
}

function context(): ToolContext {
  return { cwd: process.cwd(), allowBash: false, timeoutMs: 60_000, maxOutputChars: 8_000 }
}

function lookup(name = "lookup"): ToolSpec {
  return {
    name,
    description: "reads a file",
    parameters,
    async execute(args): Promise<{ ok: boolean; output: string }> {
      return { ok: true, output: `read ${String(args.path)}` }
    },
  }
}

function zeros(): Record<string, number> {
  return { "unknown-key": 0, "missing-required": 0, type: 0, enum: 0 }
}

test("a legal call is counted as checked and raises no issue count", async () => {
  __resetArgCheckStatsForTests()
  const before = argCheckStats()
  await executeTool(lookup(), { path: "/tmp/legal", limit: 2, mode: "fast" }, context())
  const after = argCheckStats()
  assert.equal(after.calls, before.calls + 1)
  assert.equal(after.warned, before.warned)
  assert.deepEqual(after.issues, zeros())
  assert.equal(after.warnRate, 0)
  assert.deepEqual(after.tools.lookup, { calls: 1, warned: 0, issues: zeros() })
})

test("each of the four kinds increments its own bucket once", async () => {
  __resetArgCheckStatsForTests()
  await executeTool(lookup(), { path: "/tmp/a", colour: "red" }, context())
  await executeTool(lookup(), { limit: 1 }, context())
  await executeTool(lookup(), { path: 7 }, context())
  await executeTool(lookup(), { path: "/tmp/a", mode: "medium" }, context())
  const stats = argCheckStats()
  assert.deepEqual(stats.issues, { "unknown-key": 1, "missing-required": 1, type: 1, enum: 1 })
  assert.equal(stats.calls, 4)
  assert.equal(stats.warned, 4)
  assert.equal(stats.warnRate, 1)
  assert.deepEqual(stats.tools.lookup?.issues, stats.issues)
})

test("a repeated violation accumulates instead of overwriting", async () => {
  __resetArgCheckStatsForTests()
  await executeTool(lookup(), { path: 1 }, context())
  await executeTool(lookup(), { path: 2 }, context())
  const stats = argCheckStats()
  assert.equal(stats.issues.type, 2)
  assert.equal(stats.warned, 2)
  assert.equal(stats.tools.lookup?.warned, 2)
})

test("two tools keep separate buckets under one total", async () => {
  __resetArgCheckStatsForTests()
  await executeTool(lookup("lookup"), { path: 1 }, context())
  await executeTool(lookup("other"), { limit: 1 }, context())
  const stats = argCheckStats()
  assert.deepEqual(Object.keys(stats.tools).sort(), ["lookup", "other"])
  assert.deepEqual(stats.tools.lookup?.issues, { ...zeros(), type: 1 })
  assert.deepEqual(stats.tools.other?.issues, { ...zeros(), "missing-required": 1 })
  assert.deepEqual(stats.issues, { ...zeros(), type: 1, "missing-required": 1 })
})

test("the snapshot never carries the argument values themselves", async () => {
  __resetArgCheckStatsForTests()
  await executeTool(lookup(), { path: "/home/secret/token-abc", colour: "hunter2" }, context())
  const rendered = JSON.stringify(argCheckStats())
  assert.doesNotMatch(rendered, /token-abc/u)
  assert.doesNotMatch(rendered, /hunter2/u)
  assert.deepEqual(Object.keys(argCheckStats().issues).sort(), [...ARG_ISSUE_KINDS].sort())
})

test("the diagnostics endpoint reports the live counters", async () => {
  __resetArgCheckStatsForTests()
  await executeTool(lookup(), { path: 7 }, context())
  const db = openMemoryDb(":memory:")
  try {
    const reply = await callDiagnostics(db)
    assert.equal(reply.status, 200)
    const section = reply.json.argChecks as Record<string, unknown>
    assert.equal(section.calls, 1)
    assert.equal(section.warned, 1)
    assert.deepEqual(section.issues, { ...zeros(), type: 1 })
    assert.deepEqual(section.tools, { lookup: { calls: 1, warned: 1, issues: { ...zeros(), type: 1 } } })
    assert.equal(typeof section.uptimeMs, "number")
  } finally {
    db.close()
  }
})

async function callDiagnostics(db: ReturnType<typeof openMemoryDb>): Promise<{ status: number; json: Record<string, unknown> }> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const ctx = {
    memory: { handle: () => db } as unknown as AppContext["memory"],
    agentHome: "/nonexistent-arg-check-home",
    repoRoot: "/nonexistent-arg-check-repo",
    baseBranch: "main",
  } as unknown as AppContext
  const request = { method: "GET", url: "/api/diagnostics" } as unknown as IncomingMessage
  await handleApiRequest(request, raw as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
}

test("a rejected issue list stays a plain pair of kind and message", () => {
  const sample: ArgIssue = { kind: "enum", message: '"mode" must be one of: fast, slow (got "medium")' }
  assert.deepEqual(Object.keys(sample).sort(), ["kind", "message"])
})
