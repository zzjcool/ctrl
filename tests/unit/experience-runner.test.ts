import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { CommandOptions, CommandResult } from "../../src/selfedit/git.ts"
import { createExperienceRunner } from "../../src/server/experience-runner.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function workspace(): Promise<{ repoRoot: string; agentHome: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-experience-runner-"))
  dirs.push(root)
  const repoRoot = path.join(root, "repo")
  const agentHome = path.join(root, "agents", "scout")
  await mkdir(repoRoot, { recursive: true })
  await mkdir(agentHome, { recursive: true })
  return { repoRoot, agentHome }
}

async function writeConfig(agentHome: string, body: string): Promise<void> {
  await writeFile(path.join(path.dirname(path.dirname(agentHome)), "config.json"), body, "utf8")
}

const passing: CommandResult = {
  ok: true,
  code: 0,
  signal: null,
  stdout: "experience done: 0 failing",
  stderr: "",
  timedOut: false,
}

interface RecordedCall {
  command: string
  args: string[]
  opts: CommandOptions
}

function recorder(result: CommandResult | (() => Promise<CommandResult>)) {
  const calls: RecordedCall[] = []
  const run = async (command: string, args: string[], opts: CommandOptions): Promise<CommandResult> => {
    calls.push({ command, args, opts })
    return typeof result === "function" ? result() : result
  }
  return { run, calls }
}

const url = "http://127.0.0.1:7333/"

test("without a configured url the runner refuses and names both keys", async () => {
  const { repoRoot, agentHome } = await workspace()
  const { run, calls } = recorder(passing)
  const result = await createExperienceRunner(repoRoot, agentHome, {}, { run })()

  assert.equal(result.ok, false)
  assert.match(result.reason ?? "", /CTRL_EXPERIENCE_URL/)
  assert.match(result.reason ?? "", /experienceUrl/)
  assert.equal(calls.length, 0)
})

test("a url from the config file is enough to run the script", async () => {
  const { repoRoot, agentHome } = await workspace()
  await writeConfig(agentHome, JSON.stringify({ experienceUrl: url }))
  const { run, calls } = recorder(passing)
  const result = await createExperienceRunner(repoRoot, agentHome, {}, { run })()

  assert.deepEqual(result, { ok: true })
  assert.equal(calls.length, 1)
  const args = calls[0]?.args ?? []
  assert.equal(calls[0]?.command, process.execPath)
  assert.equal(args.length, 5)
  assert.equal(args[0], path.join(repoRoot, "scripts/experience.mjs"))
  assert.equal(args[1], "--url")
  assert.equal(args[2], url)
  assert.equal(args[3], "--out")
  assert.equal(path.basename(args[4] ?? "").startsWith("ctrl-experience-"), true)
  assert.equal(calls[0]?.opts.cwd, repoRoot)
  assert.equal(calls[0]?.opts.timeoutMs, 180_000)
})

test("a failing count above zero fails the run", async () => {
  const { repoRoot, agentHome } = await workspace()
  const { run } = recorder({ ...passing, stdout: "checked 6 widths, 2 failing: 320 phone" })
  const result = await createExperienceRunner(repoRoot, agentHome, { CTRL_EXPERIENCE_URL: url }, { run })()

  assert.equal(result.ok, false)
  assert.match(result.reason ?? "", /2 failing/)
})

test("zero failing means the run is green", async () => {
  const { repoRoot, agentHome } = await workspace()
  const { run } = recorder({ ...passing, stdout: "0 failing", stderr: "" })
  const result = await createExperienceRunner(repoRoot, agentHome, { CTRL_EXPERIENCE_URL: url }, { run })()

  assert.deepEqual(result, { ok: true })
})

test("output without a failing count fails closed", async () => {
  const { repoRoot, agentHome } = await workspace()
  const { run } = recorder({ ...passing, stdout: "experience crashed early" })
  const result = await createExperienceRunner(repoRoot, agentHome, { CTRL_EXPERIENCE_URL: url }, { run })()

  assert.equal(result.ok, false)
  assert.match(result.reason ?? "", /no failing count/)
})

test("a thrown command error never escapes the runner", async () => {
  const { repoRoot, agentHome } = await workspace()
  const run = async (): Promise<CommandResult> => {
    throw new Error("chrome never started")
  }
  const runner = createExperienceRunner(repoRoot, agentHome, { CTRL_EXPERIENCE_URL: url }, { run })

  await assert.doesNotReject(async () => {
    const result = await runner()
    assert.equal(result.ok, false)
    assert.match(result.reason ?? "", /chrome never started/)
  })
})

test("a failed command carries the error output", async () => {
  const { repoRoot, agentHome } = await workspace()
  const { run } = recorder({ ok: false, code: 1, signal: null, stdout: "", stderr: "browser launch failed", timedOut: false })
  const result = await createExperienceRunner(repoRoot, agentHome, { CTRL_EXPERIENCE_URL: url }, { run })()

  assert.equal(result.ok, false)
  assert.match(result.reason ?? "", /browser launch failed/)
})

test("a failed command without output still says why", async () => {
  const { repoRoot, agentHome } = await workspace()
  const { run } = recorder({ ok: false, code: 2, signal: null, stdout: "", stderr: "", timedOut: false })
  const result = await createExperienceRunner(repoRoot, agentHome, { CTRL_EXPERIENCE_URL: url }, { run })()

  assert.equal(result.ok, false)
  assert.match(result.reason ?? "", /exit 2/)
})

test("a timed out command says timeout", async () => {
  const { repoRoot, agentHome } = await workspace()
  const { run } = recorder({ ok: false, code: null, signal: "SIGKILL", stdout: "", stderr: "", timedOut: true })
  const result = await createExperienceRunner(repoRoot, agentHome, { CTRL_EXPERIENCE_URL: url }, { run })()

  assert.equal(result.ok, false)
  assert.match(result.reason ?? "", /timeout/)
})

test("the temporary output dir is removed after the run", async () => {
  const { repoRoot, agentHome } = await workspace()
  const { run, calls } = recorder(passing)
  const result = await createExperienceRunner(repoRoot, agentHome, { CTRL_EXPERIENCE_URL: url }, { run })()

  assert.deepEqual(result, { ok: true })
  const out = calls[0]?.args.at(-1) as string
  assert.equal(path.basename(out).startsWith("ctrl-experience-"), true)
  assert.equal(existsSync(out), false)
})
