import assert from "node:assert/strict"
import { test } from "node:test"
import { runningWorkers, runningWorkersReading } from "../../src/server/agent-routes.ts"
import type { AppContext } from "../../src/server/route-shared.ts"

function context(jobs: () => Iterable<string>, live: () => Iterable<string>): AppContext {
  return {
    jobs: { liveJobIds: jobs },
    liveJobs: { jobs: live },
  } as unknown as AppContext
}

function boom(message: string): () => never {
  return () => {
    throw new Error(message)
  }
}

function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  return { lines, restore: () => (process.stderr.write = original) }
}

test("a swallowed live-job read still yields a count and says why on stderr", () => {
  const captured = captureStderr()
  try {
    const reading = runningWorkersReading(context(boom("EACCES: locked"), () => ["a", "b"]))
    assert.deepEqual(reading, { count: 2, known: true })
  } finally {
    captured.restore()
  }
  const said = captured.lines.join("")
  assert.match(said, /ctrl: live job ids unavailable: EACCES: locked/)
})

test("both reads failing stays unknown and both failures reach stderr", () => {
  const captured = captureStderr()
  try {
    assert.equal(runningWorkers(context(boom("first"), boom("second"))), 0)
  } finally {
    captured.restore()
  }
  const said = captured.lines.join("")
  assert.match(said, /unavailable: first/)
  assert.match(said, /unavailable: second/)
})

test("a healthy read writes nothing to stderr", () => {
  const captured = captureStderr()
  try {
    assert.equal(runningWorkers(context(() => ["x"], () => ["x", "y"])), 2)
  } finally {
    captured.restore()
  }
  assert.deepEqual(captured.lines, [])
})
