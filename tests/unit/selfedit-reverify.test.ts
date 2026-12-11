import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { ServerResponse } from "node:http"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal, getProposal, parseProposalTests, updateProposal } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import { GateError, SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitRevParse } from "../../src/selfedit/git.ts"
import { handleProposalRoutes } from "../../src/server/proposal-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) await rmTree(dir)
})

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-reverify-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "reverify@example.com"])
  await mustGit(repo, ["config", "user.name", "reverify"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# reverify\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-reverify-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const NOW = new Date(2026, 10, 26, 9, 30, 0)

function fakeRunner(id = "20261126T093000Z-rv01"): SelfEditRunner {
  return { delegate: () => ({ ok: true, output: "started", id }) }
}

function makeGate(opts: { repo: string; db: DatabaseSync; commands: string[] }): SelfEditGate {
  return new SelfEditGate({
    repoRoot: opts.repo,
    runner: fakeRunner(),
    db: opts.db,
    verifyCommands: opts.commands,
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
}

async function seedBranch(repo: string, branch: string, file: string, body: string): Promise<string> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, file), body, "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  const sha = (await mustGit(repo, ["rev-parse", "HEAD"])).trim()
  await mustGit(repo, ["checkout", "-q", "main"])
  return sha
}

const GREEN: ProposalTests = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

const RED: ProposalTests = { ...GREEN, unit: { ok: false, output: "boom" } }

test("a retry that turns green records flaky:true and the first error, a first pass records neither", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const side = await scratch("ctrl-reverify-flaky-")
  const marker = path.join(side, "marker")
  const flaky = `if [ -f ${marker} ]; then true; else touch ${marker}; false; fi`
  const gate = makeGate({ repo, db, commands: ["true", flaky, "true", "true"] })
  const started = await gate.start("flaky suite")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(repo, "answer.txt"), "42\n", "utf8")
  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal)
  const unit = proposal.tests?.unit
  assert.ok(unit !== undefined)
  assert.equal(unit.ok, true)
  assert.equal(unit.attempts, 2)
  assert.equal(unit.flaky, true)
  assert.equal(typeof unit.firstError, "string")
  assert.equal(proposal.tests?.typecheck?.flaky, undefined, "a first-pass slot never records flaky:false")

  const stored = getProposal(db, proposal.id)
  assert.equal(stored?.tests?.unit?.flaky, true, "the flaky flag survives the read back")
  assert.equal(stored?.tests?.typecheck?.flaky, undefined)

  const readBack = parseProposalTests(JSON.stringify({ typecheck: { ok: true, attempts: 1 } }))
  assert.deepEqual(readBack, { typecheck: { ok: true, attempts: 1 } })
  const falseRead = parseProposalTests(JSON.stringify({ unit: { ok: true, flaky: false } }))
  assert.deepEqual(falseRead, { unit: { ok: true } }, "a stored flaky:false is not replayed")
})

test("reverify rebuilds a worktree for a failed proposal and turns it open again", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const head = await seedBranch(repo, "self/flaked", "answer.txt", "42\n")
  createProposal(db, {
    id: "flaked",
    branch: "self/flaked",
    base: "main",
    task: "add the answer file",
    status: "failed",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests: RED,
    error: "verification did not pass",
  })
  updateProposal(db, "flaked", { endedAt: "2026-01-02T00:00:00.000Z" })
  assert.equal(getProposal(db, "flaked")?.endedAt, "2026-01-02T00:00:00.000Z")
  const gate = makeGate({ repo, db, commands: ["true", "true", "true", "true"] })

  const reverified = await gate.reverify("flaked")
  assert.equal(reverified.status, "open")
  assert.equal(reverified.reason, "green")
  assert.equal(reverified.error, undefined)
  assert.equal(reverified.endedAt, undefined)
  assert.deepEqual(Object.keys(reverified.tests ?? {}).sort(), ["contract", "e2e", "typecheck", "unit"])
  assert.equal(reverified.tests?.unit?.ok, true)
  assert.equal(reverified.verifiedHeadSha, head)
  assert.equal(getProposal(db, "flaked")?.status, "open")
  assert.equal((await mustGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), "main", "reverify never leaves main")
  assert.equal(await gitRevParse(repo, "self/flaked"), head, "reverify never rewrites the branch")
})

test("reverify records a still red run as failed and names the slot", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await seedBranch(repo, "self/stillred", "answer.txt", "42\n")
  createProposal(db, {
    id: "stillred",
    branch: "self/stillred",
    base: "main",
    task: "add the answer file",
    status: "open",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests: GREEN,
  })
  const gate = makeGate({ repo, db, commands: ["true", "false", "true", "true"] })

  const reverified = await gate.reverify("stillred")
  assert.equal(reverified.status, "failed")
  assert.equal(reverified.reason, "verification_failed")
  assert.match(String(reverified.error), /reverify failed: unit/)
  assert.equal(reverified.tests?.unit?.ok, false)
  assert.equal(reverified.verifiedHeadSha, undefined)
})

test("reverify refuses unknown, applied, discarded and missing branches through GateError", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await seedBranch(repo, "self/done", "answer.txt", "42\n")
  createProposal(db, {
    id: "done",
    branch: "self/done",
    base: "main",
    task: "done",
    status: "applied",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests: GREEN,
  })
  createProposal(db, {
    id: "gone",
    branch: "self/gone",
    base: "main",
    task: "gone",
    status: "discarded",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests: GREEN,
  })
  createProposal(db, {
    id: "empty",
    branch: "self/empty",
    base: "main",
    task: "empty",
    status: "failed",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests: RED,
  })
  const gate = makeGate({ repo, db, commands: ["true", "true", "true", "true"] })

  const cases: Array<[string, number, RegExp]> = [
    ["missing", 404, /no such proposal: missing/],
    ["done", 409, /is already applied/],
    ["gone", 409, /is discarded/],
    ["empty", 409, /branch self\/empty no longer exists/],
  ]
  for (const [id, status, pattern] of cases) {
    await assert.rejects(
      () => gate.reverify(id),
      (error: unknown) => {
        assert.ok(error instanceof GateError)
        assert.equal((error as GateError).status, status)
        assert.match((error as Error).message, pattern)
        return true
      },
    )
  }
})

test("POST /api/proposals/:id/reverify runs gate.reverify, returns 200 with refreshed proposal and wakes scheduler", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await seedBranch(repo, "self/http-rev", "note.txt", "reverified via http\n")
  createProposal(db, {
    id: "http-rev",
    branch: "self/http-rev",
    base: "main",
    task: "reverify over http",
    status: "failed",
    reason: "verification_failed",
    error: "transient flake",
    createdAt: "2026-01-01T00:00:00.000Z",
    tests: RED,
  })
  const gate = makeGate({ repo, db, commands: ["true", "true", "true", "true"] })
  const schedulerEvents: string[] = []
  let statusCode = 0
  let body = ""
  const response = {
    writeHead(code: number) {
      statusCode = code
    },
    end(chunk?: string) {
      if (typeof chunk === "string") body += chunk
    },
  } as unknown as ServerResponse
  const ctx = {
    selfEdit: gate,
    memory: { handle: () => db },
    scheduler: {
      notify(source: string) {
        schedulerEvents.push(source)
      },
    },
  } as unknown as AppContext

  await handleProposalRoutes(response, ctx, "POST", ["api", "proposals", "http-rev", "reverify"])

  assert.equal(statusCode, 200)
  const parsed = JSON.parse(body) as { proposal: { id: string; status: string; reason: string; verifiedHeadSha?: string } }
  assert.equal(parsed.proposal.id, "http-rev")
  assert.equal(parsed.proposal.status, "open")
  assert.equal(parsed.proposal.reason, "green")
  assert.ok(typeof parsed.proposal.verifiedHeadSha === "string" && parsed.proposal.verifiedHeadSha.length === 40)
  assert.deepEqual(schedulerEvents, ["proposal"])
  const endedRow = db.prepare("SELECT ended_at FROM proposals WHERE id = ?").get("http-rev") as Record<string, unknown>
  assert.equal(endedRow.ended_at, null, "reverify green clears ended_at to SQL NULL")

  const tool = readFileSync(
    path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."), "src/tools/index.ts"),
    "utf8",
  )
  assert.match(tool, /createReverifyProposalTool/)
  assert.match(tool, /startedJobIdFor\?\.\(task\) \?\? deps\.gate\.activeJobId\(\)/)
})
