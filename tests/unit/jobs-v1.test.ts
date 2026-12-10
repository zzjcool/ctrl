import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { after, afterEach, before, beforeEach, test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { JobRunner, resolveWorkerProtocol } from "../../src/jobs/runner.ts"
import type { RunnerConfig } from "../../src/jobs/runner.ts"
import {
  jobPaths,
  readJob,
  readJobLog,
  readJobMeta,
  writeJobMeta,
} from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { renderJobStatus } from "../../src/jobs/tools.ts"
import { DEFAULT_WORKER_PROTOCOL } from "../../src/jobs/limits.ts"
import { settingSpec } from "../../src/settings/registry.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { startWorker } from "../../src/workers/supervisor.ts"
import type { WorkerSupervisorOptions } from "../../src/workers/supervisor.ts"
import type { ControlFrame, WorkerHandle, WorkerSpawnSpec } from "../../src/ports/worker.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const v1Source = path.join(here, "fixtures", "fake-v1-worker.mjs")

const PI_JSON_SOURCE = `#!/bin/sh
printf 'args: %s\\n' "$*"
exit 0
`

const scratch: string[] = []

let fakeV1 = ""
let fakePiJson = ""

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

before(async () => {
  const dir = await scratchDir("ctrl-jobs-v1-bin-")
  fakeV1 = path.join(dir, "fake-v1-worker.mjs")
  await writeFile(fakeV1, await readFile(v1Source, "utf8"), { mode: 0o755 })
  fakePiJson = path.join(dir, "pi")
  await writeFile(fakePiJson, PI_JSON_SOURCE, { mode: 0o755 })
})

beforeEach(() => {
  clearSettingsCache()
  delete process.env.CTRL_WORKER_PROTOCOL
})

afterEach(() => {
  clearSettingsCache()
  delete process.env.CTRL_WORKER_PROTOCOL
  delete process.env.FAKE_V1_MODE
  delete process.env.FAKE_V1_MARKER
})

after(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

function seedWorkerProtocol(value: string): void {
  const db = openMemoryDb(":memory:")
  try {
    setSettings(db, { workerProtocol: value })
  } finally {
    db.close()
  }
}

function makeRunner(home: string, opts: Partial<RunnerConfig> = {}): JobRunner {
  return new JobRunner({
    agentHome: home,
    piBin: fakeV1,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    ...opts,
  })
}

function terminal(job: JobView | undefined): boolean {
  if (job === undefined) return false
  return job.state === "exited" || job.state === "failed" || job.state === "killed"
}

async function waitForJob(
  home: string,
  id: string,
  done: (job: JobView) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<JobView> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = readJob(home, id)
    if (job !== undefined && done(job)) return job
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(job)})`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function logOf(home: string, id: string): string {
  return readJobLog(home, id, { full: true }).text
}

function delegate(runner: JobRunner, cwd: string): string {
  const reply = runner.delegate({ task: "列出仓库顶层目录", cwd }, cwd)
  assert.equal(reply.ok, true, reply.output)
  assert.equal(typeof reply.id, "string")
  return reply.id as string
}

interface Spied {
  controls: ControlFrame[]
  factory: (spec: WorkerSpawnSpec, options: WorkerSupervisorOptions) => WorkerHandle
}

function spyFactory(): Spied {
  const controls: ControlFrame[] = []
  return {
    controls,
    factory: (spec: WorkerSpawnSpec, options: WorkerSupervisorOptions): WorkerHandle => {
      const handle = startWorker(spec, options)
      return {
        jobId: handle.jobId,
        get pid(): number | undefined {
          return handle.pid
        },
        submit: (frame) => handle.submit(frame),
        control: (frame) => {
          controls.push(frame)
          handle.control(frame)
        },
        onFrame: (listener) => handle.onFrame(listener),
        close: () => handle.close(),
      }
    },
  }
}

test("the worker protocol defaults to v1 and a default job runs the v1 path", async () => {
  assert.equal(DEFAULT_WORKER_PROTOCOL, "v1")
  assert.equal(settingSpec("workerProtocol")?.fallback(), "v1")
  assert.deepEqual(settingSpec("workerProtocol")?.options, ["pi-json", "v1"])
  assert.equal(settingSpec("workerProtocol")?.restartRequired, true)
  assert.equal(resolveWorkerProtocol({}), "v1")
  assert.equal(resolveWorkerProtocol({ CTRL_WORKER_PROTOCOL: "nonsense" }), "v1")

  const home = await scratchDir("ctrl-jobs-v1-default-")
  const cwd = await scratchDir("ctrl-jobs-v1-default-work-")
  const runner = makeRunner(home)
  assert.equal(runner.protocol, "v1")
  const id = delegate(runner, cwd)
  const job = await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the default job never finished")

  assert.equal(job.protocol, "v1", "the default path is the v1 one")
  assert.equal(job.state, "exited")
  assert.equal(job.settleOutcome, "exited")
  assert.match(String(job.settledAt), /^\d{4}-\d{2}-\d{2}T/u, "the v1 path records a settled frame")
  const log = logOf(home, id)
  assert.match(log, /args: -p 列出仓库顶层目录 --provider any-endpoint --model test-model --thinking max --mode json --session-dir/u)
  assert.match(log, /^→ bash: ls$/mu)
  assert.match(log, /^assistant: 顶层有 README\.md 和 src。$/mu)
  assert.equal(runner.livePids().size, 0)
})

test("CTRL_WORKER_PROTOCOL=pi-json still runs the old path", async () => {
  process.env.CTRL_WORKER_PROTOCOL = "pi-json"
  assert.equal(resolveWorkerProtocol(), "pi-json")

  const home = await scratchDir("ctrl-jobs-v1-override-")
  const cwd = await scratchDir("ctrl-jobs-v1-override-work-")
  const runner = makeRunner(home, { piBin: fakePiJson })
  assert.equal(runner.protocol, "pi-json")
  const id = delegate(runner, cwd)
  const job = await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the pi-json job never finished")

  assert.equal(job.protocol, "pi-json", "the env override still lands on the old path")
  assert.equal(job.settledAt, undefined, "only the v1 path records a settled frame")
  assert.match(logOf(home, id), /args: -p 列出仓库顶层目录 --provider any-endpoint --model test-model --thinking max --mode json --session-dir/u)
  assert.equal(runner.livePids().size, 0)
})

test("CTRL_WORKER_PROTOCOL wins over the stored setting and a bad value is ignored", () => {
  seedWorkerProtocol("v1")
  assert.equal(resolveWorkerProtocol({}), "v1")
  assert.equal(resolveWorkerProtocol({ CTRL_WORKER_PROTOCOL: "pi-json" }), "pi-json")
  assert.equal(resolveWorkerProtocol({ CTRL_WORKER_PROTOCOL: "v1" }), "v1")
  assert.equal(resolveWorkerProtocol({ CTRL_WORKER_PROTOCOL: "v2" }), "v1", "an unknown env value falls back to the setting")
  delete process.env.CTRL_WORKER_PROTOCOL
})

test("a v1 job renders its frames into out.log, records the settled frame and books usage", async () => {
  process.env.CTRL_WORKER_PROTOCOL = "v1"
  process.env.FAKE_V1_MODE = "frames"
  const home = await scratchDir("ctrl-jobs-v1-run-")
  const cwd = await scratchDir("ctrl-jobs-v1-run-work-")
  const runner = makeRunner(home)
  assert.equal(runner.protocol, "v1")

  const id = delegate(runner, cwd)
  const job = await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the v1 job never finished")

  assert.equal(job.protocol, "v1")
  assert.equal(job.state, "exited")
  assert.equal(job.settleOutcome, "exited")
  assert.equal(job.code, 0)
  assert.equal(job.signal, null)
  assert.match(String(job.settledAt), /^\d{4}-\d{2}-\d{2}T/u)

  const log = logOf(home, id)
  assert.match(log, /args: -p 列出仓库顶层目录 --provider any-endpoint --model test-model --thinking max --mode json --session-dir/u)
  assert.match(log, /^→ bash: ls$/mu)
  assert.match(log, /^← README\.md src$/mu)
  assert.match(log, /^assistant: 顶层有 README\.md 和 src。$/mu)
  assert.equal(log.includes('"type":"event"'), false, "the raw JSONL never leaks into out.log")
  assert.equal(log.includes("先看目录"), false, "thinking stays out of out.log, exactly like the pi-json path")

  assert.deepEqual(job.usage, {
    calls: 2,
    promptTokens: 130,
    completionTokens: 39,
    cachedTokens: 64,
    model: "workbuddy/deepseek-v4.1-flash",
  })

  const status = renderJobStatus(home, job)
  assert.match(status, /state: exited/u)
  assert.match(status, /→ bash: ls/u)
  assert.match(status, /assistant: 顶层有 README\.md 和 src。/u)
  assert.equal(runner.livePids().size, 0)
  assert.equal(runner.liveJobIds().size, 0)
})

test("a settled frame that carries usage replaces what the usage frames added up", async () => {
  process.env.CTRL_WORKER_PROTOCOL = "v1"
  process.env.FAKE_V1_MODE = "settled-usage"
  const home = await scratchDir("ctrl-jobs-v1-usage-")
  const cwd = await scratchDir("ctrl-jobs-v1-usage-work-")
  const runner = makeRunner(home)
  const id = delegate(runner, cwd)
  const job = await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the v1 job never finished")

  assert.deepEqual(job.usage, {
    calls: 2,
    promptTokens: 300,
    completionTokens: 40,
    cachedTokens: 128,
    model: "workbuddy/deepseek-v4.1-flash",
  })
  assert.match(logOf(home, id), /^assistant: 一句话。$/mu)
})

test("a v1 role frame carries the same tools and role prompt the pi-json argv gets", async () => {
  process.env.CTRL_WORKER_PROTOCOL = "v1"
  process.env.FAKE_V1_MODE = "frames"
  const home = await scratchDir("ctrl-jobs-v1-role-")
  const cwd = await scratchDir("ctrl-jobs-v1-role-work-")
  const runner = makeRunner(home)
  const reply = runner.delegate({ task: "只读侦察一遍", cwd, role: "scout" }, cwd)
  assert.equal(reply.ok, true, reply.output)
  const id = reply.id as string
  await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the scout job never finished")

  const log = logOf(home, id)
  assert.match(log, /--tools read,grep,find,ls/u)
  assert.match(log, /--append-system-prompt scout 角色纪律：只读侦察。/u)
  assert.equal(readJobMeta(home, id)?.role, "scout")
})

test("an exit without a settled frame still collects the body", async () => {
  process.env.CTRL_WORKER_PROTOCOL = "v1"
  process.env.FAKE_V1_MODE = "no-settled"
  const home = await scratchDir("ctrl-jobs-v1-exit-")
  const cwd = await scratchDir("ctrl-jobs-v1-exit-work-")
  const runner = makeRunner(home)
  const id = delegate(runner, cwd)
  const job = await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the v1 job never finished")

  assert.equal(job.state, "failed")
  assert.equal(job.settleOutcome, "failed")
  assert.equal(job.code, 4)
  assert.match(String(job.settledAt), /^\d{4}-\d{2}-\d{2}T/u)
  assert.match(logOf(home, id), /^assistant: 我要走了。$/mu)
})

test("a settled frame is finalized once and the later exit status never overwrites it", async () => {
  process.env.CTRL_WORKER_PROTOCOL = "v1"
  process.env.FAKE_V1_MODE = "settled-then-fail"
  const home = await scratchDir("ctrl-jobs-v1-once-")
  const cwd = await scratchDir("ctrl-jobs-v1-once-work-")
  const runner = makeRunner(home)
  const id = delegate(runner, cwd)
  const job = await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the v1 job never finished")

  assert.equal(job.state, "exited")
  assert.equal(job.settleOutcome, "exited")
  assert.equal(job.code, 0, "the exit code 3 of the process must not replace the settled frame")
  assert.equal(readJobMeta(home, id)?.settledAt, job.settledAt)
  assert.match(logOf(home, id), /^assistant: 先说完成。$/mu)
})

test("stop drives a v1 worker through a control cancel frame", async () => {
  process.env.CTRL_WORKER_PROTOCOL = "v1"
  process.env.FAKE_V1_MODE = "quiet"
  const home = await scratchDir("ctrl-jobs-v1-stop-")
  const cwd = await scratchDir("ctrl-jobs-v1-stop-work-")
  const marker = path.join(home, "sigterm.txt")
  process.env.FAKE_V1_MARKER = marker
  const spy = spyFactory()
  const runner = makeRunner(home, { workerFactory: spy.factory })
  const id = delegate(runner, cwd)
  await waitForJob(home, id, (item) => item.state === "running" && item.pid > 0, "the v1 job never started")
  await new Promise((resolve) => setTimeout(resolve, 200))

  const reply = await runner.stop(id)
  assert.equal(reply.ok, true, reply.output)
  assert.equal(spy.controls.length, 1)
  assert.equal(spy.controls[0]?.action, "cancel")
  assert.equal(spy.controls[0]?.jobId, id)
  assert.match(readFileSync(marker, "utf8"), /SIGTERM/u, "the worker itself received the signal")

  const job = await waitForJob(home, id, (item) => item.exitedAt !== undefined, "the stopped job never finished")
  assert.equal(job.state, "exited")
  assert.equal(runner.liveJobIds().size, 0)
})

test("protocol, settledAt and settleOutcome survive the meta whitelist and drive the state", async () => {
  const home = await scratchDir("ctrl-jobs-v1-meta-")
  const id = "20261206T070000Z-abcdef"
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: "记一条 settled",
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: "2026-12-06T07:00:00.000Z",
    pid: 0,
    protocol: "v1",
    settledAt: "2026-12-06T07:05:00.000Z",
    settleOutcome: "cancelled",
  })

  const meta = readJobMeta(home, id)
  assert.equal(meta?.protocol, "v1")
  assert.equal(meta?.settledAt, "2026-12-06T07:05:00.000Z")
  assert.equal(meta?.settleOutcome, "cancelled")
  assert.equal(readJob(home, id)?.state, "killed")

  const exitedId = "20261206T070001Z-abcdef"
  await mkdir(jobPaths(home, exitedId).dir, { recursive: true })
  writeJobMeta(home, {
    id: exitedId,
    task: "正常退出",
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: "2026-12-06T07:00:00.000Z",
    pid: 0,
    protocol: "v1",
    settledAt: "2026-12-06T07:02:00.000Z",
    settleOutcome: "exited",
    code: 0,
  })
  assert.equal(readJob(home, exitedId)?.state, "exited")

  const junkId = "20261206T070002Z-abcdef"
  await mkdir(jobPaths(home, junkId).dir, { recursive: true })
  writeJobMeta(home, {
    id: junkId,
    task: "写坏了的值",
    cwd: home,
    model: "",
    thinking: "",
    startedAt: "2026-12-06T07:00:00.000Z",
    pid: 0,
    protocol: "v2" as "v1",
    settleOutcome: "exploded" as "exited",
  })
  const junk = readJobMeta(home, junkId)
  assert.equal(junk?.protocol, undefined, "an unknown protocol is dropped instead of stored")
  assert.equal(junk?.settleOutcome, undefined, "an unknown settled outcome is dropped instead of stored")
})
