import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { WORKER_PROTOCOL_VERSION } from "../../src/ports/worker.ts"
import type { WorkerHandle, WorkerSpawnSpec } from "../../src/ports/worker.ts"
import {
  LEAF_SUBAGENT_EXCLUDED_TOOLS,
  embeddedPiCommand,
  resolveEmbeddedPiRpcEntry,
  resolvePiAgentDir,
} from "../../src/workers/embedded-pi.ts"
import { startWorker } from "../../src/workers/supervisor.ts"
import { rmTreeSync } from "../support/scratch.ts"

const GROUP_SCRIPT = [
  'const { spawn } = require("node:child_process")',
  'const { writeFileSync } = require("node:fs")',
  "const [mode, parentFile, childFile] = process.argv.slice(2)",
  'if (mode === "grandchild") {',
  '  process.on("SIGTERM", () => {})',
  "  setInterval(() => {}, 1000)",
  "  writeFileSync(childFile, String(process.pid))",
  "} else {",
  "  spawn(process.execPath, [__filename, \"grandchild\", parentFile, childFile], { stdio: \"ignore\" })",
  "  writeFileSync(parentFile, String(process.pid))",
  "  setInterval(() => {}, 1000)",
  "}",
].join("\n")

test("resolveEmbeddedPiRpcEntry locates the bundled rpc-entry", () => {
  const entry = resolveEmbeddedPiRpcEntry()
  assert.equal(existsSync(entry), true, entry)
  assert.equal(
    entry.split(path.sep).join("/").endsWith("node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js"),
    true,
    entry,
  )
})

test("embeddedPiCommand uses node plus the embedded rpc entry without PATH pi", () => {
  const saved = process.env.PATH
  process.env.PATH = ""
  try {
    const command = embeddedPiCommand(["--mode", "rpc", "--session-dir", "/tmp/sessions"])
    assert.equal(command.bin, process.execPath)
    assert.equal(command.argv[0], resolveEmbeddedPiRpcEntry())
    assert.deepEqual(command.argv.slice(1, 4), ["--no-mcp", "--mode", "rpc"])
    assert.equal(command.argv.includes("--no-mcp"), true)
    assert.equal(command.argv.includes("--exclude-tools"), false)
  } finally {
    if (saved === undefined) delete process.env.PATH
    else process.env.PATH = saved
  }
})

test("embeddedPiCommand honours overrides and exclusion flags", () => {
  const command = embeddedPiCommand(["--mode", "rpc"], {
    nodeBin: "/usr/bin/node",
    rpcEntry: "/tmp/rpc-entry.js",
    noMcp: false,
    excludeTools: ["delegate", "focus_open", "  "],
  })
  assert.equal(command.bin, "/usr/bin/node")
  assert.deepEqual(command.argv, ["/tmp/rpc-entry.js", "--exclude-tools", "delegate,focus_open", "--mode", "rpc"])
})

test("JobRunner defaults to the embedded rpc entry with an empty PATH", async () => {
  const saved = process.env.PATH
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-embedded-home-"))
  const cwd = mkdtempSync(path.join(tmpdir(), "ctrl-embedded-work-"))
  const captured: WorkerSpawnSpec[] = []
  const runner = new JobRunner({
    agentHome: home,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    workerFactory: (spec) => {
      captured.push(spec)
      return captureHandle()
    },
  })
  try {
    process.env.PATH = ""
    const reply = runner.delegate({ task: "run embedded", cwd }, cwd)
    assert.equal(reply.ok, true, reply.output)
    assert.equal(captured.length, 1)
    const spec = captured[0] as WorkerSpawnSpec
    assert.equal(spec.file, process.execPath)
    assert.equal(spec.args[0], resolveEmbeddedPiRpcEntry())
    assert.equal(spec.args.includes("--no-mcp"), true)
    assert.equal(spec.args.includes("--mode"), true)
    const index = spec.args.indexOf("--exclude-tools")
    assert.equal(index >= 0, true)
    const excluded = String(spec.args[index + 1]).split(",")
    for (const tool of LEAF_SUBAGENT_EXCLUDED_TOOLS) assert.equal(excluded.includes(tool), true, tool)
    await new Promise((resolve) => setImmediate(resolve))
  } finally {
    runner.detachAll()
    if (saved === undefined) delete process.env.PATH
    else process.env.PATH = saved
    rmTreeSync(home)
    rmTreeSync(cwd)
  }
})

test("resolvePiAgentDir always points at the ctrl-owned agent directory", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-embedded-agentdir-"))
  try {
    const expected = path.resolve(path.join(home, ".ctrl", "pi-agent"))
    assert.equal(resolvePiAgentDir({ env: {}, homeDir: home }), expected)
    assert.equal(
      resolvePiAgentDir({ env: { PI_CODING_AGENT_DIR: "/custom/agent" }, homeDir: home }),
      expected,
    )
    assert.equal(
      resolvePiAgentDir({ env: { CTRL_ROOT: path.join(home, "root") }, homeDir: home }),
      path.resolve(path.join(home, "root", "pi-agent")),
    )
    assert.equal(
      resolvePiAgentDir({ ctrlRoot: path.join(home, "explicit"), env: {}, homeDir: home }),
      path.resolve(path.join(home, "explicit", "pi-agent")),
    )
  } finally {
    rmTreeSync(home)
  }
})

test("embeddedPiCommand carries agent-dir and extension isolation flags", () => {
  const command = embeddedPiCommand(["--mode", "rpc"], {
    nodeBin: "/usr/bin/node",
    rpcEntry: "/tmp/rpc-entry.js",
    noMcp: false,
    noExtensions: true,
    noSkills: true,
    agentDir: "/tmp/ctrl/pi-agent",
    extensions: ["/tmp/memory.ts", "/tmp/provider.ts", "builtin:codemode"],
  })
  assert.deepEqual(command.argv, [
    "/tmp/rpc-entry.js",
    "-ne",
    "-ns",
    "--agent-dir",
    "/tmp/ctrl/pi-agent",
    "--extension",
    "/tmp/memory.ts",
    "--extension",
    "/tmp/provider.ts",
    "--extension",
    "builtin:codemode",
    "--mode",
    "rpc",
  ])
})

test("cancel kills the whole process group including a SIGTERM-ignoring grandchild", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-embedded-group-"))
  const script = path.join(dir, "worker.cjs")
  const parentFile = path.join(dir, "parent.pid")
  const grandFile = path.join(dir, "grandchild.pid")
  writeFileSync(script, GROUP_SCRIPT)
  const handle = startWorker(
    { file: process.execPath, args: [script, "parent", parentFile, grandFile] },
    { jobId: "pg-regression", killGraceMs: 150, rpc: false },
  )
  let parentPid = 0
  let grandPid = 0
  try {
    await waitForFile(parentFile)
    await waitForFile(grandFile)
    parentPid = Number(readFileSync(parentFile, "utf8"))
    grandPid = Number(readFileSync(grandFile, "utf8"))
    assert.equal(isAlive(parentPid), true)
    assert.equal(isAlive(grandPid), true)
    handle.control({
      v: WORKER_PROTOCOL_VERSION,
      type: "control",
      jobId: "pg-regression",
      seq: 1,
      action: "cancel",
      reason: "regression",
    })
    await waitUntil(() => !isAlive(parentPid) && !isAlive(grandPid), 5_000)
    assert.equal(isAlive(parentPid), false)
    assert.equal(isAlive(grandPid), false)
    assert.throws(
      () => process.kill(grandPid, 0),
      (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH",
    )
  } finally {
    forceKill(parentPid)
    forceKill(grandPid)
    await handle.close()
    rmTreeSync(dir)
  }
})

function captureHandle(): WorkerHandle {
  return {
    jobId: "captured",
    pid: process.pid,
    steerable: false,
    submit: () => undefined,
    control: () => undefined,
    steer: async () => ({ ok: false, reason: "not-steerable" }),
    abort: async () => ({ ok: false, reason: "not-steerable" }),
    onFrame: () => () => undefined,
    close: async () => undefined,
  }
}

function isAlive(pid: number): boolean {
  if (pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function forceKill(pid: number): void {
  if (pid <= 0) return
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL")
    } catch {

    }
  }
}

async function waitForFile(file: string): Promise<void> {
  await waitUntil(() => existsSync(file) && readFileSync(file, "utf8").trim() !== "", 5_000)
}

async function waitUntil(done: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition never became true")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
