import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

const AGENT = "memory-provenance"

interface Reply {
  status: number
  text: string
  json: any
}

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

async function boot(): Promise<RunningServer> {
  return startServer({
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
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-provenance-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-provenance-work-"))
  running = await boot()
})

after(async () => {
  await running.close()
  await rm(root, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
})

function send(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: running.port,
        method,
        path: requestPath,
        headers:
          payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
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
          resolve({ status: response.statusCode ?? 0, text, json })
        })
      },
    )
    request.on("error", reject)
    if (payload !== undefined) request.write(payload)
    request.end()
  })
}

function findRow(reply: Reply, id: string): Record<string, unknown> {
  const rows = (reply.json?.memories ?? []) as Array<Record<string, unknown>>
  const row = rows.find((entry) => entry.id === id)
  assert.ok(row !== undefined, `${id} is in the list:\n${reply.text}`)
  return row
}

test("the memory api carries the provenance range across a restart", async () => {
  const memory = running.ctx.agentMemory
  const entry = memory.remember({ kind: "fact", text: "出处会跟着接口走", sourceSeqs: [12] })
  const backfilled = memory.setSources(entry.id, 12, 15)
  assert.equal(backfilled?.seq, 15)

  const listed = await send("GET", "/api/memories")
  assert.equal(listed.status, 200, listed.text)
  const row = findRow(listed, entry.id)
  assert.equal(row.sourceFrom, 12, "source_from is on the wire")
  assert.equal(row.sourceTo, 15, "source_to is on the wire")

  await running.close()
  running = await boot()

  const reopened = await send("GET", "/api/memories")
  assert.equal(reopened.status, 200, reopened.text)
  const again = findRow(reopened, entry.id)
  assert.equal(again.sourceFrom, 12, "the range survives the restart")
  assert.equal(again.sourceTo, 15)
  assert.equal(again.text, "出处会跟着接口走")
})

test("a row written without a turn has no provenance fields at all", async () => {
  const created = await send("POST", "/api/memories", { kind: "fact", text: "没有出处的记忆" })
  assert.equal(created.status, 201, created.text)
  const id = String(created.json.memory.id)
  assert.equal(created.json.memory.sourceFrom, undefined, "absent, not zero")
  assert.equal(created.json.memory.sourceTo, undefined)

  const listed = await send("GET", "/api/memories")
  const row = findRow(listed, id)
  assert.equal(row.sourceFrom, undefined)
  assert.equal(row.sourceTo, undefined)
})
