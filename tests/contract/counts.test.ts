import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { createProposal } from "../../src/memory/proposals.ts"
import { createQuestion, ensureQuestionsTable } from "../../src/memory/questions.ts"
import { git } from "../../src/selfedit/git.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

interface Reply {
  status: number
  text: string
  json: any
}

function request(port: number, method: string, requestPath: string, body?: unknown): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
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
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

const AGENT = "counts"

const KEYS = ["inbox", "focus", "workers", "changes", "memories"]

let running: RunningServer

let root = ""

let workspace = ""

let repo = ""

async function mustGit(args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(directory: string): Promise<void> {
  repo = directory
  await mustGit(["init", "-q", "-b", "main"])
  await mustGit(["config", "user.email", "contract@example.com"])
  await mustGit(["config", "user.name", "contract"])
  await mustGit(["config", "commit.gpgsign", "false"])
  await writeFile(path.join(directory, "README.md"), "# counts\n", "utf8")
  await mustGit(["add", "-A"])
  await mustGit(["commit", "-q", "-m", "init"])
}

function seed(work: (db: ReturnType<typeof openMemoryDb>) => void): void {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    work(db)
  } finally {
    db.close()
  }
}

function counts(method = "GET", requestPath = "/api/counts"): Promise<Reply> {
  return request(running.port, method, requestPath)
}

function reading(body: unknown, key: string): { count: number | null; known: boolean } {
  const payload = body as Record<string, Record<string, unknown>>
  return payload[key] as { count: number | null; known: boolean }
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-counts-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-counts-work-"))
  const repoDir = await mkdtemp(path.join(tmpdir(), "ctrl-counts-repo-"))
  await makeRepo(repoDir)
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    maxSteps: 2,
    dream: false,
    scheduler: { enabled: false },
    selfEdit: { repoRoot: repoDir, verifyCommands: ["true"] },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "counts-contract-key",
      PI_DURABLE_BASE_URL: "http://127.0.0.1:9/v1",
      PI_DURABLE_MODEL: "fake-model",
    },
  })
})

after(async () => {
  await running.close()
  await rm(root, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
  await rm(repo, { recursive: true, force: true })
})

test("GET /api/counts answers the five rail numbers in one reply", async () => {
  seed((db) => {
    createQuestion(db, { text: "先做哪一个？" })
    createQuestion(db, { text: "这个要不要合？" })
    upsertFocus(db, { text: "收口侧栏计数", state: "open" })
    upsertFocus(db, { text: "已经放弃的那条", state: "dropped" })
    createProposal(db, { id: "prop-open-1", branch: "b1", base: "main", task: "one", status: "open" })
    createProposal(db, { id: "prop-open-2", branch: "b2", base: "main", task: "two", status: "open" })
    createProposal(db, { id: "prop-applied", branch: "b3", base: "main", task: "three", status: "applied" })
    addMemory(db, { text: "计数要从一个回复里来" })
    addMemory(db, { text: "未知不能写成 0" })
    addMemory(db, { text: "记忆 0 条时按钮留空" })
  })

  const reply = await counts()
  assert.equal(reply.status, 200, reply.text)

  assert.equal(reading(reply.json, "inbox").count, 2, "two questions are open")
  assert.equal(reading(reply.json, "focus").count, 1, "the dropped focus row is not open work")
  assert.equal(reading(reply.json, "workers").count, 0, "no worker is running")
  assert.equal(reading(reply.json, "changes").count, 2, "only the open change proposals are waiting for a decision")
  assert.equal(reading(reply.json, "memories").count, 3)

  for (const key of KEYS) {
    const entry = reading(reply.json, key)
    assert.equal(entry.known, true, `${key} was measured, so it must say so`)
    assert.equal(Number.isInteger(entry.count), true, `${key} carries a number`)
  }
})

test("every number arrives as a reading, never as a bare count", async () => {
  const reply = await counts()
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(Object.keys(reply.json).sort(), [...KEYS].sort(), "the reply carries exactly the five rail numbers")
  for (const key of KEYS) {
    const entry = (reply.json as Record<string, unknown>)[key]
    assert.equal(typeof entry, "object", `${key} must not be a bare number: a number cannot say "I do not know"`)
    assert.deepEqual(
      Object.keys(entry as Record<string, unknown>).sort(),
      ["count", "known"],
      `${key} carries a count and whether that count is real`,
    )
  }
})

test("POST /api/counts is not taken by the GET branch", async () => {
  const reply = await counts("POST")
  assert.equal(reply.status, 405, reply.text)
  assert.equal((reply.json as Record<string, unknown>).inbox, undefined, "a read-only reply must not answer a write")
  assert.match(String((reply.json as Record<string, unknown>).error), /method POST not allowed/)
})

test("a source that cannot be read is unknown while the other four keep their numbers", async () => {
  seed((db) => {
    db.exec("DROP TABLE questions")
  })
  const reply = await counts()
  assert.equal(reply.status, 200, reply.text)
  const inbox = reading(reply.json, "inbox")
  assert.equal(inbox.known, false, "the questions table could not be read, so the inbox count is not known")
  assert.equal(inbox.count, null, "an unknown count carries no number at all, so nothing can paint a 0")
  for (const key of ["focus", "workers", "changes", "memories"]) {
    assert.equal(reading(reply.json, key).known, true, `${key} was still readable and must keep its number`)
  }
  seed((db) => {
    ensureQuestionsTable(db)
  })
})
