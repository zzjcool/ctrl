import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { SelfEditGate, type SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitBranch, gitBranchExists } from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {

    }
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
  const repo = await scratch("ctrl-worktree-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "self-edit@example.com"])
  await mustGit(repo, ["config", "user.name", "self edit"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# temp\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-worktree-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function fakeRunner(): SelfEditRunner & { calls: Array<{ task: string; cwd?: string }> } {
  const calls: Array<{ task: string; cwd?: string }> = []
  return {
    calls,
    delegate(input) {
      calls.push(input)
      return { ok: true, output: "started job", id: "20261120T174930Z-job001" }
    },
  }
}

const NOW = new Date(2026, 10, 20, 17, 49, 30)

function makeGate(opts: { repo: string; db: DatabaseSync; runner?: SelfEditRunner; agentHome?: string }): SelfEditGate {
  return new SelfEditGate({
    repoRoot: opts.repo,
    runner: opts.runner ?? fakeRunner(),
    db: opts.db,
    ...(opts.agentHome !== undefined ? { agentHome: opts.agentHome } : {}),
    verifyCommands: ["true"],
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
}

test("a self-edit runs in its own worktree so the live repo stays on the base branch", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-worktree-agent-")
  const runner = fakeRunner()
  const gate = makeGate({ repo, db, runner, agentHome: home })

  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  const work = started.worktree
  assert.ok(work !== undefined, "the start result must name the worktree")
  assert.equal(await gitBranch(repo), "main", "the live repo must never leave main")
  assert.equal(await gitBranch(work), "self/20261120-174930", "the worktree carries the self branch")
  assert.equal(runner.calls[0]?.cwd, work, "the worker is handed the worktree, not the live repo")

  await writeFile(path.join(work, "answer.txt"), "42\n", "utf8")
  assert.equal(existsSync(path.join(repo, "answer.txt")), false, "work must not leak into the live repo")

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(await gitBranch(repo), "main")
  assert.equal(existsSync(path.join(repo, "answer.txt")), false)
  const shown = await git(repo, ["show", `${proposal.branch}:answer.txt`])
  assert.equal(shown.stdout.trim(), "42", "the change is committed on the branch")

  await gate.discard(proposal.id)
  assert.equal(existsSync(work), false, "discarding removes the worktree")
  assert.equal(await gitBranchExists(repo, proposal.branch), false)
})

test("the live repo keeps serving the base branch while the worker edits", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-worktree-agent-")
  const gate = makeGate({ repo, db, agentHome: home })

  const started = await gate.start("touch nothing")
  assert.equal(started.ok, true, started.output)
  const readme = await readFile(path.join(repo, "README.md"), "utf8")
  assert.equal(readme, "# temp\n", "the live checkout is untouched by the worker")
  assert.equal(await gitBranch(repo), "main")
})

test("the support link is never committed into the branch", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const home = await scratch("ctrl-worktree-agent-")
  await mkdir(path.join(repo, "node_modules"), { recursive: true })
  await writeFile(path.join(repo, "node_modules", "marker.txt"), "deps\n", "utf8")
  await writeFile(path.join(repo, ".gitignore"), "node_modules/\n", "utf8")
  await mustGit(repo, ["add", ".gitignore"])
  await mustGit(repo, ["commit", "-q", "-m", "ignore deps"])
  const gate = makeGate({ repo, db, agentHome: home })

  const started = await gate.start("add the answer file")
  assert.equal(started.ok, true, started.output)
  const work = started.worktree
  assert.ok(work !== undefined)
  assert.equal(existsSync(path.join(work, "node_modules", "marker.txt")), true, "the worktree can resolve dependencies")
  await writeFile(path.join(work, "answer.txt"), "42\n", "utf8")

  const proposal = await gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  const diff = await git(repo, ["diff", "--name-only", `${proposal.base}..${proposal.branch}`])
  assert.deepEqual(diff.stdout.trim().split("\n").filter((line) => line !== ""), ["answer.txt"], "only the real change is on the branch")
})
