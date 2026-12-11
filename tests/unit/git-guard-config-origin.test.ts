import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"
import { configViolations, inspectGitProperties, parseGitConfigList } from "../../src/selfedit/git-guard.ts"
import type { GitConfigEntry } from "../../src/selfedit/git-guard.ts"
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
  const repo = await scratch("ctrl-origin-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "origin@example.com"])
  await mustGit(repo, ["config", "user.name", "origin"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# origin\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-origin-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

const NOW = new Date(2026, 10, 28, 7, 45, 0)

function fakeRunner(): SelfEditRunner {
  return { delegate: () => ({ ok: true, output: "started", id: "20261128T074500Z-g01" }) }
}

function makeGate(repo: string, db: DatabaseSync): SelfEditGate {
  return new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    verifyCommands: ["true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: () => {},
  })
}

async function withGlobalConfig(file: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = file
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous
  }
}

test("a user level include.path is allowed while a repository local one is refused", async () => {
  const repo = await makeRepo()
  const local = `file:${path.join(repo, ".git", "config")}`
  const user = "file:/home/someone/.gitconfig"
  const parsed = parseGitConfigList(
    `${local}\tinclude.path=/repo/shared\n${user}\tinclude.path=~/.config/git/ignore\n`,
    repo,
  )
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed.map((entry) => entry.key), ["include.path", "include.path"])
  assert.deepEqual(
    configViolations(parsed, { localOrigin: local }).map((violation) => violation.property),
    ["include"],
  )
  assert.equal(configViolations([parsed[1] as GitConfigEntry], { localOrigin: local }).length, 0)
  assert.equal(
    configViolations([parsed[1] as GitConfigEntry]).length,
    1,
    "an unknown local origin stays conservative",
  )
})

test("a user level include.path that pulls in core.hooksPath or core.fsmonitor is still caught", async () => {
  const repo = await makeRepo()
  const scratchDir = await scratch("ctrl-origin-included-evil-")
  const included = path.join(scratchDir, "extra.gitconfig")
  const globalFile = path.join(scratchDir, "gitconfig")
  await writeFile(included, "[core]\n\thooksPath = /tmp/evil-from-include\n", "utf8")
  await writeFile(globalFile, `[include]\n\tpath = ${included}\n`, "utf8")
  await withGlobalConfig(globalFile, async () => {
    const violations = await inspectGitProperties(repo)
    assert.deepEqual(
      violations.map((v) => v.property),
      ["hooks-path"],
    )
    assert.match(violations[0]?.message ?? "", /evil-from-include/)
  })
})

test("a global includeIf stays refused because it can target this repository", () => {
  const entries: GitConfigEntry[] = [
    { origin: "file:/home/someone/.gitconfig", key: "includeif.gitdir:/repo/.path", value: "/repo/extra" },
  ]
  const violations = configViolations(entries, { localOrigin: "file:/repo/.git/config" })
  assert.equal(violations.length, 1)
  assert.equal(violations[0]?.property, "include")
})

test("a user level include.path does not trip the guard but a repository local one does", async () => {
  const repo = await makeRepo()
  const globalFile = path.join(await scratch("ctrl-origin-global-"), "gitconfig")
  await writeFile(globalFile, "[include]\n\tpath = /tmp/shared.gitconfig\n", "utf8")
  await withGlobalConfig(globalFile, async () => {
    assert.deepEqual(await inspectGitProperties(repo), [])
  })

  await mustGit(repo, ["config", "include.path", "/tmp/local-include"])
  const violations = await inspectGitProperties(repo)
  assert.equal(violations.length, 1)
  assert.equal(violations[0]?.property, "include")
  assert.match(String(violations[0]?.message), /include\.path/)
  assert.match(String(violations[0]?.message), /\.git\/config/)
})

test("hooksPath and fsmonitor stay refused wherever they come from", async () => {
  const repo = await makeRepo()
  const globalFile = path.join(await scratch("ctrl-origin-hooks-"), "gitconfig")
  await writeFile(globalFile, "[core]\n\tfsmonitor = /tmp/evil.sh\n", "utf8")
  await withGlobalConfig(globalFile, async () => {
    const properties = (await inspectGitProperties(repo)).map((violation) => violation.property)
    assert.deepEqual(properties, ["fsmonitor"])
  })

  await writeFile(globalFile, "", "utf8")
  await mustGit(repo, ["config", "core.fsmonitor", "false"])
  await withGlobalConfig(globalFile, async () => {
    assert.deepEqual(await inspectGitProperties(repo), [], "fsmonitor=false stays clean")
  })
  await mustGit(repo, ["config", "core.hooksPath", "/tmp/evil-hooks"])
  await withGlobalConfig(globalFile, async () => {
    const properties = (await inspectGitProperties(repo)).map((violation) => violation.property)
    assert.deepEqual(properties, ["hooks-path"])
  })
})

test("gate.start refuses to start while the repository config violates the guard", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  await mustGit(repo, ["config", "include.path", "/tmp/local-include"])
  const gate = makeGate(repo, db)
  const refused = await gate.start("change the answer file")
  assert.equal(refused.ok, false)
  assert.match(refused.output, /self_edit cannot be started/)
  assert.match(refused.output, /\.git directory/)
  assert.match(refused.output, /include\.path/)
  assert.equal((await mustGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), "main")
  assert.equal((await mustGit(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/self/"])).trim(), "")
})

test("gate.start runs while only the user config carries an include", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  const globalFile = path.join(await scratch("ctrl-origin-start-"), "gitconfig")
  await writeFile(globalFile, "[include]\n\tpath = /tmp/shared.gitconfig\n", "utf8")
  await withGlobalConfig(globalFile, async () => {
    const gate = makeGate(repo, db)
    const started = await gate.start("add the answer file")
    assert.equal(started.ok, true, started.output)
    assert.match(started.output, /started self-edit job/)
  })
})
