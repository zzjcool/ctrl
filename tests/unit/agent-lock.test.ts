import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import {
  AgentBusyError,
  agentLockPath,
  acquireAgentLock,
  isProcessAlive,
  readAgentLock,
  releaseAgentLock,
} from "../../src/server/agent-lock.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs.splice(0)) await rmTree(dir)
})

async function home(prefix = "ctrl-agent-lock-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""])
  assert.equal(child.status, 0)
  assert.equal(typeof child.pid, "number")
  return child.pid as number
}

function lockText(pid: number, owner: string): string {
  return `${JSON.stringify({ pid, startedAt: "2026-01-01T00:00:00.000Z", owner })}\n`
}

test("an acquired lock names its writer, sits at <home>/lock and is the only file acquire writes", async () => {
  const dir = await home()
  const record = acquireAgentLock(dir, "server")
  assert.equal(record.pid, process.pid)
  assert.equal(record.owner, "server")
  assert.match(record.startedAt, /^\d{4}-\d\d-\d\dT/u)
  assert.deepEqual(readAgentLock(dir), record)
  assert.deepEqual(JSON.parse(await readFile(agentLockPath(dir), "utf8")), record)
  assert.deepEqual(await readdir(dir), ["lock"])
  assert.equal(releaseAgentLock(dir), true)
  assert.equal(readAgentLock(dir), undefined)
  assert.deepEqual(await readdir(dir), [])
})

test("a second writer on the same home is refused and the error names the pid and the start", async () => {
  const dir = await home()
  const first = acquireAgentLock(dir, "server")
  assert.throws(
    () => acquireAgentLock(dir, "compaction"),
    (error: unknown) => {
      assert.ok(error instanceof AgentBusyError)
      assert.equal(error.pid, process.pid)
      assert.equal(error.owner, "server")
      assert.equal(error.home, dir)
      assert.equal(error.startedAt, first.startedAt)
      assert.match(error.message, new RegExp(`another writer holds ${dir}`, "u"))
      assert.match(error.message, new RegExp(`pid ${process.pid}`, "u"))
      assert.match(error.message, /started \d{4}-\d\d-\d\dT/u)
      return true
    },
  )
  assert.deepEqual(readAgentLock(dir), first, "the refused writer leaves the first lock untouched")
  assert.equal(releaseAgentLock(dir), true)
  assert.equal(acquireAgentLock(dir, "compaction").owner, "compaction")
  releaseAgentLock(dir)
})

test("a lock whose pid is gone is stale and the next writer takes it over", async () => {
  const dir = await home()
  const gone = deadPid()
  await writeFile(agentLockPath(dir), lockText(gone, "server"))
  const stale = readAgentLock(dir)
  assert.equal(stale?.pid, gone)
  assert.equal(isProcessAlive(gone), false)
  const taken = acquireAgentLock(dir, "compaction")
  assert.equal(taken.pid, process.pid)
  assert.equal(taken.owner, "compaction")
  assert.deepEqual(readAgentLock(dir), taken)
  releaseAgentLock(dir)
})

test("release deletes only a lock this process wrote", async () => {
  const dir = await home()
  await writeFile(agentLockPath(dir), lockText(process.ppid, "compaction"))
  assert.equal(isProcessAlive(process.ppid), true)
  assert.equal(releaseAgentLock(dir), false)
  assert.equal(readAgentLock(dir)?.pid, process.ppid)
  await writeFile(agentLockPath(dir), lockText(deadPid(), "server"))
  assert.equal(releaseAgentLock(dir), false, "a stale lock is not this process's to release either")
  assert.notEqual(readAgentLock(dir), undefined)
})

test("a corrupt lock file does not wedge the home", async () => {
  const dir = await home()
  await writeFile(agentLockPath(dir), "{not json")
  assert.equal(readAgentLock(dir), undefined)
  const taken = acquireAgentLock(dir, "server")
  assert.equal(taken.pid, process.pid)
  releaseAgentLock(dir)
})

test("isProcessAlive knows this process, a finished child and nonsense pids", () => {
  assert.equal(isProcessAlive(process.pid), true)
  assert.equal(isProcessAlive(deadPid()), false)
  assert.equal(isProcessAlive(0), false)
  assert.equal(isProcessAlive(-1), false)
  assert.equal(isProcessAlive(1.5), false)
})
