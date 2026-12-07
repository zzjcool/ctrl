import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { buildTools } from "../../src/engine/tools.ts"
import type { ToolContext } from "../../src/engine/types.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import { getMemory } from "../../src/memory/memories.ts"
import { recordUsage } from "../../src/memory/usage.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

const AGENT = "memory-sops"

interface Reply {
  status: number
  text: string
  json: any
}

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return { text: "(nothing to do)", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" }
    },
  }
}

let running: RunningServer

let root = ""

let workspace = ""

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-sops-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-sops-work-"))
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    maxSteps: 2,
    dream: false,
    createLlm: () => idleLlm(),
  })
})

after(async () => {
  await running.close()
  await rm(root, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
})

function send(method: string, requestPath: string): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port: running.port, method, path: requestPath },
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
          resolve({ status: response.statusCode ?? 0, text, json })
        })
      },
    )
    request.on("error", reject)
    request.end()
  })
}

test("a compaction usage row reaches /api/usage?byKind under its own lane", async () => {
  const db = running.ctx.memory.handle()
  assert.ok(db !== undefined, "the fixture runs with a memory database")
  recordUsage(db, {
    kind: "compaction",
    model: "fake-model",
    promptTokens: 321,
    completionTokens: 123,
    cachedTokens: 4,
    ms: 7,
    ok: true,
  })
  const reply = await send("GET", "/api/usage?days=2&byKind=1")
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(reply.json.byKind.compaction, {
    calls: 1,
    promptTokens: 321,
    completionTokens: 123,
    cachedTokens: 4,
    ms: 7,
  }, "the compaction pass bills its own lane")
  const plain = await send("GET", "/api/usage?days=2")
  assert.equal(plain.json.byKind, undefined, "byKind only appears when the query asks for it")
})

test("a lesson only becomes a SOP after memory_keep makes it live", async () => {
  const db = running.ctx.memory.handle()
  assert.ok(db !== undefined, "the fixture runs with a memory database")
  const remember = buildTools().find((tool) => tool.name === "remember")
  assert.ok(remember !== undefined, "the remember tool is registered")
  const context: ToolContext = {
    cwd: workspace,
    allowBash: false,
    timeoutMs: 10_000,
    maxOutputChars: 8_000,
    remember: createSqliteAgentMemory({ db }).remember,
  }
  const text = "src/memory 的 FTS 索引在每次更新后都要重建，否则检索会漏"
  const written = await remember.execute({ kind: "lesson", text, tags: ["fts"], salience: 0.92 }, context)
  assert.equal(written.ok, true, written.output)
  const payload = JSON.parse(written.output) as { id: string; state?: string }
  assert.equal(getMemory(db, payload.id)?.state, "raw", "remember writes an unprocessed lesson")

  const unprocessed = await send("POST", "/api/sops")
  assert.equal(unprocessed.status, 200, unprocessed.text)
  assert.equal(unprocessed.json.created, 0, "a raw lesson is unprocessed, so it derives nothing")
  assert.deepEqual(unprocessed.json.sops, [])

  const kept = applyCompactionOp(db, { op: "keep", ids: [payload.id] }, { actor: "compactor", now: new Date() })
  assert.equal(kept.ok, true, JSON.stringify(kept))
  assert.equal(getMemory(db, payload.id)?.state, "live", "memory_keep runs the same executor")

  const distilled = await send("POST", "/api/sops")
  assert.equal(distilled.status, 200, distilled.text)
  assert.equal(distilled.json.created, 1, "the kept lesson now feeds SOP distillation")
  assert.equal(distilled.json.sops.length, 1)
  assert.match(String(distilled.json.sops[0].body), /FTS/u)

  const listed = await send("GET", "/api/sops")
  assert.equal(listed.status, 200, listed.text)
  assert.equal(listed.json.count, 1, "the SOP is readable on the next request")

  const retired = applyCompactionOp(db, { op: "retire", ids: [payload.id], evidence: [payload.id] }, { actor: "compactor", now: new Date() })
  assert.equal(retired.ok, true, JSON.stringify(retired))
  const pruned = await send("POST", "/api/sops")
  assert.equal(pruned.status, 200, pruned.text)
  assert.equal(pruned.json.removed, 1, "a SOP whose only source lesson retired is deleted, not left behind")
  assert.deepEqual(pruned.json.sops, [])
  const after = await send("GET", "/api/sops")
  assert.equal(after.json.count, 0, "and the injection surface is empty again")
})
