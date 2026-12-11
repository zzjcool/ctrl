import assert from "node:assert/strict"
import { test } from "node:test"
import {
  PROMPT_TAIL_LOG_ENV,
  PROMPT_TAIL_LOG_EVERY,
  PROMPT_TAIL_LOG_PREFIX,
  __resetPromptTailTurnForTests,
  emitPromptTailLog,
  promptTailMetrics,
} from "../../src/memory/prompt-tail.ts"

interface Captured {
  lines: string[]
  restore: () => void
}

function captureStderr(): Captured {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  return {
    lines,
    restore: () => {
      process.stderr.write = original
    },
  }
}

function tailLines(captured: Captured): string[] {
  return captured.lines.filter((line) => line.startsWith(PROMPT_TAIL_LOG_PREFIX))
}

function fieldOf(line: string, key: string): number {
  const match = new RegExp(`(?:^|[\\s:])${key}=(-?\\d+)`).exec(line)
  assert.ok(match !== null, `missing ${key} in <${line}>`)
  return Number(match[1])
}

test("the tail line is sampled, and every turn that strips is kept", () => {
  const previous = process.env[PROMPT_TAIL_LOG_ENV]
  process.env[PROMPT_TAIL_LOG_ENV] = "1"
  const captured = captureStderr()
  const healthy = promptTailMetrics("---\nfocus\n---", { stripped: 0, bytesRemoved: 0 })
  const broken = promptTailMetrics("---\nfocus\n---", { stripped: 1, bytesRemoved: 461 })
  try {
    __resetPromptTailTurnForTests()
    const turns: number[] = []
    for (let turn = 1; turn <= PROMPT_TAIL_LOG_EVERY * 2; turn += 1) {
      const line = emitPromptTailLog(healthy)
      if (line !== undefined) turns.push(turn)
    }
    assert.deepEqual(turns, [1, PROMPT_TAIL_LOG_EVERY, PROMPT_TAIL_LOG_EVERY * 2], "healthy turns are sampled")
    assert.equal(tailLines(captured).length, 3, JSON.stringify(captured.lines))

    captured.lines.length = 0
    const kept: number[] = []
    for (let turn = 1; turn <= 3; turn += 1) {
      const line = emitPromptTailLog(broken)
      if (line !== undefined) kept.push(turn)
    }
    assert.deepEqual(kept, [1, 2, 3], "a turn that strips is never sampled away")
    assert.equal(tailLines(captured).length, 3, JSON.stringify(captured.lines))
    assert.equal(fieldOf(tailLines(captured)[2] as string, "bytes_removed"), 461)

    delete process.env[PROMPT_TAIL_LOG_ENV]
    captured.lines.length = 0
    assert.equal(emitPromptTailLog(broken), undefined, "the env flag is the first gate")
    assert.equal(tailLines(captured).length, 0)
  } finally {
    captured.restore()
    if (previous === undefined) delete process.env[PROMPT_TAIL_LOG_ENV]
    else process.env[PROMPT_TAIL_LOG_ENV] = previous
  }
})
