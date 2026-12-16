import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { jobPaths, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import {
  BUILDER_SYSTEM_PROMPT,
  READ_ONLY_ROLE_TOOLS,
  REVIEWER_SYSTEM_PROMPT,
  SCOUT_SYSTEM_PROMPT,
  WORKER_ROLES,
  isReadOnlyRole,
  isWorkerRole,
  roleArgv,
  roleSpec,
  workerRole,
} from "../../src/jobs/roles.ts"
import { checkDelegateDeclaration, delegateWorkKind } from "../../src/jobs/write-guard.ts"
import { ctrlPiAgentDir, piProviderExtensionPath } from "../../src/shared/ctrl-pi.ts"
import { memoryExtensionPath } from "../../src/workers/embedded-pi.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const JOB_ID = "20261120T080102Z-a1b2c3"

function runner(home: string): JobRunner {
  return new JobRunner({
    agentHome: home,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
  })
}

test("the frozen worker argv is byte-identical when no role is passed", async () => {
  const home = await scratch("ctrl-roles-home-")
  const jobRunner = runner(home)
  const frozen = [
    "--provider",
    "any-endpoint",
    "--model",
    "test-model",
    "--thinking",
    "max",
    "--mode",
    "rpc",
    "--session-dir",
    jobPaths(home, JOB_ID).piDir,
    "-ne",
    "-ns",
    "--agent-dir",
    ctrlPiAgentDir({ env: process.env }),
    "--extension",
    memoryExtensionPath(),
    "--extension",
    piProviderExtensionPath(),
    "--extension",
    "builtin:codemode",
  ]
  assert.deepEqual(jobRunner.workerArgv({ id: JOB_ID, task: "count the .ts files" }), frozen)
  assert.deepEqual(jobRunner.workerArgv({ id: JOB_ID, task: "count the .ts files", role: undefined }), frozen)
  for (const role of WORKER_ROLES) {
    assert.notDeepEqual(jobRunner.workerArgv({ id: JOB_ID, task: "t", role }), frozen)
  }
})

test("scout and reviewer are physically read-only and never opt out of sessions", async () => {
  const home = await scratch("ctrl-roles-home-")
  const jobRunner = runner(home)
  for (const role of ["scout", "reviewer"] as const) {
    const argv = jobRunner.workerArgv({ id: JOB_ID, task: "t", role })
    assert.ok(isReadOnlyRole(role))
    assert.equal(argv[argv.indexOf("--tools") + 1], READ_ONLY_ROLE_TOOLS)
    assert.equal(argv.filter((entry) => entry === "--tools").length, 1)
    assert.equal(
      argv[argv.indexOf("--append-system-prompt") + 1],
      role === "scout" ? SCOUT_SYSTEM_PROMPT : REVIEWER_SYSTEM_PROMPT,
    )
    assert.ok(!argv.includes("--no-session"), "a role card never drops the session")
    assert.ok(argv.includes("-ne"))
    assert.ok(argv.includes("-ns"))
    assert.equal(argv[argv.indexOf("--agent-dir") + 1], ctrlPiAgentDir({ env: process.env }))
    assert.ok(!argv.includes("--no-extensions"))
    assert.ok(!argv.includes("--exclude-tools"))
    assert.ok(roleSpec(role).readOnly)
  }
  assert.match(SCOUT_SYSTEM_PROMPT, /只读/u)
  assert.match(SCOUT_SYSTEM_PROMPT, /file:line/u)
  assert.match(REVIEWER_SYSTEM_PROMPT, /"verdict":"PASS"\|"REQUEST_CHANGES"/u)
  assert.match(REVIEWER_SYSTEM_PROMPT, /blockers/u)
})

test("builder keeps the full toolset and only appends its discipline", async () => {
  const home = await scratch("ctrl-roles-home-")
  const argv = runner(home).workerArgv({ id: JOB_ID, task: "t", role: "builder" })
  assert.ok(!argv.includes("--tools"))
  assert.equal(argv[argv.indexOf("--append-system-prompt") + 1], BUILDER_SYSTEM_PROMPT)
  assert.ok(!argv.includes("--no-session"))
  assert.equal(roleSpec("builder").readOnly, false)
  assert.match(BUILDER_SYSTEM_PROMPT, /当前工作目录/u)
  assert.match(BUILDER_SYSTEM_PROMPT, /零注释/u)
  assert.match(BUILDER_SYSTEM_PROMPT, /typecheck/u)
})

test("role flags are appended once and keep their fixed order", () => {
  assert.deepEqual(roleArgv(undefined), [])
  const argv = roleArgv("reviewer")
  assert.deepEqual(argv.slice(0, 2), ["--tools", READ_ONLY_ROLE_TOOLS])
  assert.equal(argv[2], "--append-system-prompt")
  assert.equal(argv.length, 4)
  assert.deepEqual(roleArgv("builder").slice(0, 1), ["--append-system-prompt"])
})

test("an unknown role is refused instead of silently degrading to a plain worker", async () => {
  assert.equal(workerRole("hacker"), undefined)
  assert.equal(workerRole(""), undefined)
  assert.equal(workerRole(3), undefined)
  assert.equal(workerRole("  reviewer  "), "reviewer")
  assert.equal(isWorkerRole("builder"), true)
  assert.equal(isWorkerRole("hacker"), false)
  assert.throws(() => roleSpec("hacker" as never), /unknown worker role/u)
  assert.throws(() => roleArgv("hacker" as never), /unknown worker role/u)

  const home = await scratch("ctrl-roles-home-")
  const tools = createJobTools({
    runner: {
      maxWorkers: 3,
      queueSize: () => 0,
      queuePosition: () => undefined,
      delegate: () => ({ ok: false, output: "should not be reached" }),
      stop: async () => ({ ok: false, output: "not running" }),
    } as unknown as JobRunner,
    agentHome: home,
  })
  const delegate = tools.find((tool) => tool.name === "delegate")
  assert.ok(delegate !== undefined)
  const rejected = await delegate.execute(
    { task: "deploy the release", role: "hacker" },
    { cwd: home, allowBash: false, timeoutMs: 1_000, maxOutputChars: 1_000 },
  )
  assert.equal(rejected.ok, false)
  assert.match(rejected.output, /unknown worker role: hacker/u)
  assert.match(rejected.output, /scout \/ builder \/ reviewer/u)
})

test("the read-only role cards admit a task without the 只读 wording", () => {
  const task = "go through the job runner and report every timeout branch"
  assert.equal(checkDelegateDeclaration(task).ok, false)
  assert.deepEqual(checkDelegateDeclaration(task, "scout"), { ok: true, kind: "read-only" })
  assert.deepEqual(checkDelegateDeclaration(task, "reviewer"), { ok: true, kind: "read-only" })
  assert.equal(checkDelegateDeclaration(task, "builder").ok, false)
  assert.equal(delegateWorkKind(task, "scout"), "read-only")
  assert.equal(delegateWorkKind(task, "builder"), "code")
  assert.equal(delegateWorkKind("只读：count the files", "builder"), "read-only")
})

test("the job meta keeps a valid role and drops an unknown one", async () => {
  const home = await scratch("ctrl-roles-home-")
  writeJobMeta(home, {
    id: JOB_ID,
    task: "t",
    cwd: home,
    model: "",
    thinking: "",
    role: "reviewer",
    pid: 0,
    startedAt: new Date().toISOString(),
  })
  assert.equal(readJobMeta(home, JOB_ID)?.role, "reviewer")

  const raw = {
    id: JOB_ID,
    task: "t",
    cwd: home,
    model: "",
    thinking: "",
    role: "hacker",
    pid: 0,
    startedAt: new Date().toISOString(),
  }
  await writeFile(jobPaths(home, JOB_ID).metaPath, `${JSON.stringify(raw)}\n`, "utf8")
  assert.equal(readJobMeta(home, JOB_ID)?.role, undefined)
})
