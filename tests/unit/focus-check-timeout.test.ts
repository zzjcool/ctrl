import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  MAX_FOCUS_CHECK_TIMEOUT_MS,
  MIN_FOCUS_CHECK_TIMEOUT_MS,
  focusCheckProblem,
  focusChecksJson,
  focusChecksRefusal,
  normalizeFocusCheck,
  parseFocusChecksJson,
  type FocusCheck,
} from "../../src/kernel/focus/checks.ts"
import { DEFAULT_CHECK_HTTP_TIMEOUT_MS, DEFAULT_CHECK_TIMEOUT_MS, runFocusCheck } from "../../src/server/focus-verify.ts"
import type { CommandResult, RunCommandFn } from "../../src/selfedit/git.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface RecordedCall {
  command: string
  timeoutMs: number | undefined
}

function commandOk(): CommandResult {
  return { ok: true, code: 0, signal: null, stdout: "", stderr: "", timedOut: false }
}

function recorder(sink: RecordedCall[], result: CommandResult = commandOk()): RunCommandFn {
  return async (command, _args, opts) => {
    sink.push({ command, timeoutMs: opts.timeoutMs })
    return result
  }
}

function answeringFetch(): typeof fetch {
  return (async () => new Response("timeline", { status: 200 })) as unknown as typeof fetch
}

function spyAborts(): { seen: number[]; restore: () => void } {
  const original = AbortSignal.timeout
  const seen: number[] = []
  AbortSignal.timeout = (delay?: number): AbortSignal => {
    seen.push(delay ?? 0)
    return original.call(AbortSignal, 1)
  }
  return {
    seen,
    restore: () => {
      AbortSignal.timeout = original
    },
  }
}

test("an optional timeoutMs is accepted only as a whole millisecond count inside the bounds", () => {
  assert.equal(focusCheckProblem({ kind: "command", run: "npm test" }), undefined, "no timeout stays legal")
  assert.equal(focusCheckProblem({ kind: "command", run: "npm test", timeoutMs: MIN_FOCUS_CHECK_TIMEOUT_MS }), undefined)
  assert.equal(focusCheckProblem({ kind: "command", run: "npm test", timeoutMs: MAX_FOCUS_CHECK_TIMEOUT_MS }), undefined)
  assert.equal(focusCheckProblem({ kind: "command", run: "npm test", timeoutMs: 120_000 }), undefined)
  for (const bad of [0, -1, -5_000, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5000", null, MIN_FOCUS_CHECK_TIMEOUT_MS - 1, MAX_FOCUS_CHECK_TIMEOUT_MS + 1]) {
    const problem = focusCheckProblem({ kind: "command", run: "npm test", timeoutMs: bad })
    assert.match(String(problem), /^timeoutMs 当前 .*，必须是 1000 到 600000 之间的整数毫秒/u, `refused for ${String(bad)}`)
    assert.match(String(problem), /got .*range 1000–600000/u, `range for ${String(bad)}`)
    assert.match(String(problem), /120000/u, `fix hint for ${String(bad)}`)
  }
  assert.equal(normalizeFocusCheck({ kind: "command", run: "npm test", timeoutMs: 0 }), undefined, "a refused check is never normalized")
})

test("a refusal names the check index and keeps the every-kind default untouched", () => {
  const refusal = focusChecksRefusal([
    { kind: "command", run: "npm test", timeoutMs: 90_000 },
    { kind: "url", url: "http://127.0.0.1:7333/app.js", timeoutMs: MAX_FOCUS_CHECK_TIMEOUT_MS + 1 },
  ])
  assert.match(String(refusal), /^checks\[1\]（第 2 项）：timeoutMs /u, String(refusal))
  assert.match(String(refusal), /600001/u, String(refusal))
  assert.match(String(refusal), /range 1000–600000/u, String(refusal))
  assert.equal(focusChecksRefusal([{ kind: "command", run: "npm test", timeoutMs: 240_000 }]), undefined)
})

test("timeoutMs survives the checks column round trip and is dropped when it was never given", () => {
  const checks: FocusCheck[] = [
    { kind: "command", run: "npm test", timeoutMs: 240_000 },
    { kind: "url", url: "http://127.0.0.1:7333/app.js", expect: "timeline", timeoutMs: MIN_FOCUS_CHECK_TIMEOUT_MS },
    { kind: "file", path: "dist/app.js" },
  ]
  const raw = focusChecksJson(checks)
  assert.deepEqual(parseFocusChecksJson(raw), checks, "the declared budget is written and read back")
  assert.equal(normalizeFocusCheck({ kind: "file", path: "dist/app.js" })?.timeoutMs, undefined)
  assert.deepEqual(Object.keys(normalizeFocusCheck({ kind: "file", path: "dist/app.js" }) ?? {}), ["kind", "path"], "no timeout key appears out of nowhere")
})

test("a command check runs on its own timeoutMs and falls back to opts and the default", async () => {
  const sink: RecordedCall[] = []
  const own = await runFocusCheck(
    { kind: "command", run: "npm test", timeoutMs: 240_000 },
    { cwd: tmpdir(), run: recorder(sink), timeoutMs: 10_000 },
  )
  assert.equal(own.met, true, own.detail)
  assert.deepEqual(sink, [{ command: "npm test", timeoutMs: 240_000 }], "the check beats the option")
  const fromOpts = await runFocusCheck({ kind: "command", run: "npm test" }, { cwd: tmpdir(), run: recorder(sink), timeoutMs: 10_000 })
  assert.equal(fromOpts.met, true, fromOpts.detail)
  assert.equal(sink.at(-1)?.timeoutMs, 10_000, "with no check budget the option decides")
  const fromDefault = await runFocusCheck({ kind: "command", run: "npm test" }, { cwd: tmpdir(), run: recorder(sink) })
  assert.equal(fromDefault.met, true, fromDefault.detail)
  assert.equal(sink.at(-1)?.timeoutMs, DEFAULT_CHECK_TIMEOUT_MS, "the old 30s default still applies when nothing says otherwise")
})

test("a timed out command names the budget it used, so a too-small timeout is visible", async () => {
  const sink: RecordedCall[] = []
  const outcome = await runFocusCheck(
    { kind: "command", run: "npm test", timeoutMs: 240_000 },
    { cwd: tmpdir(), run: recorder(sink, { ...commandOk(), ok: false, code: null, timedOut: true }) },
  )
  assert.equal(outcome.met, false)
  assert.equal(outcome.detail, "超时 240000ms", "the detail names the check budget, not the default")
})

test("a git check hands its timeoutMs to the git command and falls back to opts", async () => {
  const sink: RecordedCall[] = []
  const own = await runFocusCheck(
    { kind: "git", sha: "abc1234", path: "repo", timeoutMs: MIN_FOCUS_CHECK_TIMEOUT_MS },
    { cwd: tmpdir(), run: recorder(sink), timeoutMs: 10_000 },
  )
  assert.equal(own.met, true, own.detail)
  assert.deepEqual(sink, [{ command: "git", timeoutMs: MIN_FOCUS_CHECK_TIMEOUT_MS }])
  const fallback = await runFocusCheck({ kind: "git", sha: "abc1234" }, { cwd: tmpdir(), run: recorder(sink), timeoutMs: 10_000 })
  assert.equal(fallback.met, true, fallback.detail)
  assert.equal(sink.at(-1)?.timeoutMs, 10_000)
  const bare = await runFocusCheck({ kind: "git", sha: "abc1234" }, { cwd: tmpdir(), run: recorder(sink) })
  assert.equal(bare.met, true, bare.detail)
  assert.equal(sink.at(-1)?.timeoutMs, DEFAULT_CHECK_TIMEOUT_MS)
})

test("a url check owns its abort budget and falls back to the http option and its default", async () => {
  const spy = spyAborts()
  try {
    const own = await runFocusCheck(
      { kind: "url", url: "http://127.0.0.1:7333/app.js", expect: "timeline", timeoutMs: 20_000 },
      { cwd: tmpdir(), httpTimeoutMs: 3_000, fetchImpl: answeringFetch() },
    )
    assert.equal(own.met, true, own.detail)
    assert.deepEqual(spy.seen, [20_000], "the check budget beats the http option")
    const fromOpts = await runFocusCheck(
      { kind: "url", url: "http://127.0.0.1:7333/app.js", expect: "timeline" },
      { cwd: tmpdir(), httpTimeoutMs: 3_000, fetchImpl: answeringFetch() },
    )
    assert.equal(fromOpts.met, true, fromOpts.detail)
    assert.equal(spy.seen.at(-1), 3_000)
    const fromDefault = await runFocusCheck(
      { kind: "url", url: "http://127.0.0.1:7333/app.js", expect: "timeline" },
      { cwd: tmpdir(), fetchImpl: answeringFetch() },
    )
    assert.equal(fromDefault.met, true, fromDefault.detail)
    assert.equal(spy.seen.at(-1), DEFAULT_CHECK_HTTP_TIMEOUT_MS, "the 5s http default is untouched")
  } finally {
    spy.restore()
  }
})

test("a deploy check hands its own timeoutMs to both the git and the url half", async () => {
  const home = mkdtempSync(join(tmpdir(), "focus-check-timeout-"))
  const spy = spyAborts()
  try {
    const sink: RecordedCall[] = []
    const outcome = await runFocusCheck(
      {
        kind: "deploy",
        sha: "abc1234",
        path: "repo",
        url: "http://127.0.0.1:7333/app.js",
        expect: "timeline",
        timeoutMs: 45_000,
      },
      { cwd: home, run: recorder(sink), fetchImpl: answeringFetch(), timeoutMs: 10_000, httpTimeoutMs: 3_000 },
    )
    assert.equal(outcome.met, true, outcome.detail)
    assert.deepEqual(sink.map((call) => call.timeoutMs), [45_000], "the commit half uses the check budget")
    assert.deepEqual(spy.seen, [45_000], "the live half uses the same check budget")
    const fallback = await runFocusCheck(
      { kind: "deploy", sha: "abc1234", path: "repo", url: "http://127.0.0.1:7333/app.js", expect: "timeline" },
      { cwd: home, run: recorder(sink), fetchImpl: answeringFetch(), timeoutMs: 10_000, httpTimeoutMs: 3_000 },
    )
    assert.equal(fallback.met, true, fallback.detail)
    assert.equal(sink.at(-1)?.timeoutMs, 10_000, "a deploy check without a budget keeps the old options")
    assert.equal(spy.seen.at(-1), 3_000)
  } finally {
    spy.restore()
    rmTreeSync(home)
  }
})
