import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

const JOB_ID = "20261126T100000Z-aaaaaa"

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const start = at >= 6 && appJs.slice(at - 6, at) === "async " ? at - 6 : at
  const open = appJs.indexOf("{", at)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

class FakeEl {
  textContent = ""
  title = ""
  disabled = false
  placeholder = ""
  readonly classes: string[] = []
  readonly classList = {
    toggle: (name: string, on: boolean) => {
      const at = this.classes.indexOf(name)
      if (on && at < 0) this.classes.push(name)
      if (!on && at >= 0) this.classes.splice(at, 1)
    },
  }
}

interface ComposerState {
  turn: { running: boolean }
  runningJobId: string | null
  aborting: boolean
  sending: boolean
}

function composerSandbox(): {
  updateComposer: () => void
  state: ComposerState
  els: { send: FakeEl; input: FakeEl; hint: FakeEl }
} {
  const build = new Function(
    "state",
    "els",
    "narrowViewport",
    [functionSource("updateComposer"), "return { updateComposer }"].join("\n\n"),
  ) as (
    state: ComposerState,
    els: { send: FakeEl; input: FakeEl; hint: FakeEl },
    viewport: { matches: boolean },
  ) => { updateComposer: () => void }
  const state: ComposerState = { turn: { running: false }, runningJobId: null, aborting: false, sending: false }
  const els = { send: new FakeEl(), input: new FakeEl(), hint: new FakeEl() }
  const built = build(state, els, { matches: false })
  return { updateComposer: built.updateComposer, state, els }
}

interface StopSandbox {
  stopWork: () => Promise<void>
  calls: string[]
  toasts: string[]
  state: ComposerState
}

function stopSandbox(opts: { turnRunning: boolean; runningJobId: string | null }): StopSandbox {
  const calls: string[] = []
  const toasts: string[] = []
  const source = [
    functionSource("abortTurn"),
    functionSource("stopRunningJob"),
    functionSource("stopWork"),
    "return { stopWork }",
  ].join("\n\n")
  const build = new Function(
    "state",
    "api",
    "toast",
    "schedulePoll",
    "updateComposer",
    "messageOf",
    "POLL_RUNNING_MS",
    source,
  ) as (...args: unknown[]) => { stopWork: () => Promise<void> }
  const state: ComposerState = {
    turn: { running: opts.turnRunning },
    runningJobId: opts.runningJobId,
    aborting: false,
    sending: false,
  }
  const api = async (pathname: string, options: { method: string }) => {
    calls.push(`${options.method} ${pathname}`)
    return pathname === "/abort" ? { aborted: true } : { stopped: true, id: opts.runningJobId }
  }
  const built = build(
    state,
    api,
    (message: string) => {
      toasts.push(message)
    },
    () => undefined,
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
    700,
  )
  return { stopWork: built.stopWork, calls, toasts, state }
}

test("the stop button stays visible while a job is still running", () => {
  const sandbox = composerSandbox()
  sandbox.state.turn = { running: false }
  sandbox.state.runningJobId = JOB_ID
  sandbox.updateComposer()
  assert.equal(sandbox.els.send.textContent, "停止", "a running worker keeps the button in stop shape")
  assert.deepEqual(sandbox.els.send.classes, ["is-stop"])
  assert.equal(sandbox.els.send.disabled, false, "the button must be pressable while the worker runs")
  assert.equal(sandbox.els.send.title, "停掉还在跑的 worker")
  assert.match(sandbox.els.hint.textContent, /worker 还在跑/)
})

test("the stop button goes back to send when nothing runs at all", () => {
  const sandbox = composerSandbox()
  sandbox.state.turn = { running: false }
  sandbox.state.runningJobId = null
  sandbox.updateComposer()
  assert.equal(sandbox.els.send.textContent, "发送")
  assert.deepEqual(sandbox.els.send.classes, [])
  assert.equal(sandbox.els.send.title, "发送（Enter）")
})

test("the submit handler stops the job when no turn is running", async () => {
  const sandbox = stopSandbox({ turnRunning: false, runningJobId: JOB_ID })
  await sandbox.stopWork()
  assert.deepEqual(sandbox.calls, [`POST /jobs/${JOB_ID}/stop`], "the click must reach the kill route, not the abort route")
})

test("a click with both running stops the turn first and the job after", async () => {
  const sandbox = stopSandbox({ turnRunning: true, runningJobId: JOB_ID })
  await sandbox.stopWork()
  assert.deepEqual(sandbox.calls, ["POST /abort", `POST /jobs/${JOB_ID}/stop`])
  assert.equal(sandbox.state.aborting, false, "the button unlocks once both stops have been sent")
})

test("the composer submits into the stop path while a worker runs", () => {
  const start = appJs.indexOf('els.composer.addEventListener("submit"')
  assert.ok(start >= 0, "app.js has no composer submit handler")
  const block = appJs.slice(start, appJs.indexOf("\n  })", start))
  assert.match(block, /state\.turn\.running/, "a running turn still wins the click")
  assert.match(block, /state\.runningJobId/, "a running worker must keep the click on the stop path")
  assert.match(block, /stopWork\(\)/)
  assert.doesNotMatch(block, /abortTurn\(\)/, "the handler must not bypass the worker stop")
})
