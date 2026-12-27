import assert from "node:assert/strict"
import { test } from "node:test"
import { setBusy } from "../../src/web/public/web-utils.js"
import { appSources, composerHintText } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const appJs = appSources()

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

function stringConstant(name: string): string {
  const match = new RegExp(`^const ${name} = "([^"]+)"`, "m").exec(appJs)
  assert.ok(match, `app.js is missing the string constant ${name}`)
  return match[1]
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
  readonly attributes: Record<string, string> = {}

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value)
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
  els: { send: FakeEl; input: FakeEl; hint: FakeEl; stopButton: FakeEl }
} {
  const source = [
    functionSource("wideOpen"),
    functionSource("sendTitle"),
    functionSource("updateComposer"),
    "return { updateComposer }",
  ].join("\n\n")
  const build = new Function("state", "els", "narrowViewport", "setBusy", source) as (
    state: ComposerState,
    els: { send: FakeEl; input: FakeEl; hint: FakeEl },
    viewport: { matches: boolean },
    setBusy: (button: unknown, busy: unknown) => void,
  ) => { updateComposer: () => void }
  const state: ComposerState = { turn: { running: false }, runningJobId: null, aborting: false, sending: false }
  const els = { send: new FakeEl(), input: new FakeEl(), hint: new FakeEl(), stopButton: new FakeEl() }
  els.hint.textContent = composerHintText()
  const built = build(state, els, { matches: false }, setBusy)
  return { updateComposer: built.updateComposer, state, els }
}

interface StopSandbox {
  stopWork: () => Promise<void>
  stopRunningJob: (id: string) => Promise<boolean>
  stopWorker: (id: string) => Promise<void>
  urls: string[]
  calls: string[]
  toasts: string[]
  state: ComposerState
  syncs: () => number
}

function stopSandbox(opts: { turnRunning: boolean }): StopSandbox {
  const urls: string[] = []
  const calls: string[] = []
  const toasts: string[] = []
  const source = [
    functionSource("api"),
    functionSource("apiRoot"),
    functionSource("jobStopPath"),
    functionSource("abortTurn"),
    functionSource("stopRunningJob"),
    functionSource("stopWorker"),
    functionSource("stopWork"),
    "return { stopWork, stopRunningJob, stopWorker }",
  ].join("\n\n")
  const build = new Function(
    "request",
    "API",
    "API_ROOT",
    "toast",
    "schedulePoll",
    "messageOf",
    "updateComposer",
    "syncRunPanel",
    "releaseStopHold",
    "POLL_RUNNING_MS",
    "state",
    source,
  ) as (...args: unknown[]) => {
    stopWork: () => Promise<void>
    stopRunningJob: (id: string) => Promise<boolean>
    stopWorker: (id: string) => Promise<void>
  }
  const state: ComposerState = {
    turn: { running: opts.turnRunning },
    runningJobId: JOB_ID,
    aborting: false,
    sending: false,
  }
  let syncs = 0
  const request = async (url: string, options: { method: string }) => {
    urls.push(url)
    calls.push(`${options.method} ${url}`)
    return url.endsWith("/abort") ? { aborted: true } : { stopped: true, id: JOB_ID }
  }
  const built = build(
    request,
    stringConstant("API"),
    stringConstant("API_ROOT"),
    (message: string) => {
      toasts.push(message)
    },
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
    () => undefined,
    () => {
      syncs += 1
    },
    () => undefined,
    700,
    state,
  )
  return { ...built, urls, calls, toasts, state, syncs: () => syncs }
}

function submitSandbox(opts: { turnRunning: boolean; runningJobId: string | null }): {
  submit: (event: { prevented: boolean; preventDefault: () => void }) => void
  log: string[]
} {
  const log: string[] = []
  const source = [functionSource("submitComposer"), "return { submitComposer }"].join("\n\n")
  const build = new Function("state", "stopWork", "sendMessage", source) as (
    state: ComposerState,
    stopWork: () => void,
    sendMessage: () => void,
  ) => { submitComposer: (event: { prevented: boolean; preventDefault: () => void }) => void }
  const state: ComposerState = {
    turn: { running: opts.turnRunning },
    runningJobId: opts.runningJobId,
    aborting: false,
    sending: false,
  }
  const built = build(
    state,
    () => {
      log.push("stop")
    },
    () => {
      log.push("send")
    },
  )
  return { submit: built.submitComposer, log }
}

function pressSubmit(submit: (event: { prevented: boolean; preventDefault: () => void }) => void): {
  prevented: boolean
} {
  const event = {
    prevented: false,
    preventDefault: () => {
      event.prevented = true
    },
  }
  submit(event)
  return event
}

test("a worker stop posts to /api/v1/jobs/<id>/stop, not under the agent prefix", async () => {
  const sandbox = stopSandbox({ turnRunning: false })
  const stopped = await sandbox.stopRunningJob(JOB_ID)
  assert.equal(stopped, true, "the stop reply was { stopped: true }, so the call reports success")
  assert.deepEqual(sandbox.urls, [`/api/v1/jobs/${JOB_ID}/stop`], "the job kill route is POST /api/v1/jobs/<id>/stop")
  assert.equal(sandbox.urls[0].startsWith("/api/v1/agent/"), false, "the agent prefix has no job routes and answered 404")
})

test("the worker row's stop button kills the job it belongs to", async () => {
  const sandbox = stopSandbox({ turnRunning: false })
  await sandbox.stopWorker(JOB_ID)
  assert.deepEqual(sandbox.urls, [`/api/v1/jobs/${JOB_ID}/stop`])
  assert.equal(sandbox.toasts.length, 1, "the user is told which worker stopped")
})

test("no api() call in app.js targets the job routes", () => {
  const calls = [...appJs.matchAll(/\bapi\(([^)]*)/g)].map((match) => match[1])
  assert.ok(calls.length > 0, "app.js should still call api() for the agent routes")
  for (const argument of calls) {
    assert.equal(argument.includes("/jobs"), false, `api() keeps the /api/v1/agent prefix, so this 404s: ${argument}`)
  }
})

test("the job stop request is built from the /api root constant", () => {
  assert.equal(stringConstant("API_ROOT"), "/api/v1")
  assert.equal(stringConstant("API"), "/api/v1/agent")
  assert.match(functionSource("apiRoot"), /request\(API_ROOT \+ path/, "apiRoot() must keep the caller's explicit root")
  assert.match(functionSource("stopRunningJob"), /apiRoot\(jobStopPath\(/, "the job stop must go through apiRoot")
})

test("stopping a turn aborts that turn and touches no job", async () => {
  const sandbox = stopSandbox({ turnRunning: true })
  await sandbox.stopWork()
  assert.deepEqual(sandbox.calls, ["POST /api/v1/agent/abort"], "the composer's stop is the turn's stop, nothing else")
  assert.equal(sandbox.state.aborting, false, "the button unlocks once the abort came back")
})

test("stop shows stopping immediately and repeat calls while aborting stay one request", async () => {
  const sandbox = stopSandbox({ turnRunning: true })
  const first = sandbox.stopWork()
  assert.equal(sandbox.state.aborting, true, "the first click marks the abort busy before awaiting the network")
  assert.equal(sandbox.syncs(), 1, "the panel repaints the stopping label right away")
  const second = sandbox.stopWork()
  await Promise.all([first, second])
  assert.deepEqual(sandbox.calls, ["POST /api/v1/agent/abort"], "a repeat click while aborting sends no second request")
  assert.equal(sandbox.syncs(), 2, "the panel repaints again when the abort finishes")
})

test("a stop with no running turn says so and sends nothing", async () => {
  const sandbox = stopSandbox({ turnRunning: false })
  await sandbox.stopWork()
  assert.deepEqual(sandbox.urls, [], "there is nothing to abort, and a job is not the composer's business")
  assert.deepEqual(sandbox.toasts, ["当前没有正在运行的一轮"])
})

test("a running worker leaves the composer in send shape", () => {
  const sandbox = composerSandbox()
  sandbox.state.turn = { running: false }
  sandbox.state.runningJobId = JOB_ID
  sandbox.els.send.textContent = "发送"
  sandbox.updateComposer()
  assert.equal(sandbox.els.send.textContent, "发送", "updateComposer never repaints the label: it reads 发送 in every state")
  assert.deepEqual(sandbox.els.send.classes, [])
  assert.equal(sandbox.els.send.disabled, false)
  assert.equal(sandbox.els.send.title, "发送（Enter）")
  assert.doesNotMatch(sandbox.els.hint.textContent, /worker/, "the hint must not talk about the background worker")
  assert.doesNotMatch(sandbox.els.hint.textContent, /杀掉/)
  assert.match(sandbox.els.hint.textContent, /Enter 发送/)
  assert.equal(
    sandbox.els.hint.textContent,
    composerHintText(),
    "updateComposer leaves the footnote where index.html wrote it",
  )
})

test("a running turn keeps the send button a send button, because the send never waits", () => {
  const sandbox = composerSandbox()
  sandbox.state.turn = { running: true }
  sandbox.els.send.textContent = "发送"
  sandbox.updateComposer()
  assert.equal(sandbox.els.send.textContent, "发送", "the label never becomes 排队")
  assert.deepEqual(sandbox.els.send.classes, [])
  assert.equal(sandbox.els.send.title, "发送（Enter）")
  assert.equal(sandbox.els.send.disabled, false, "sending stays one click away for the whole turn")
  assert.doesNotMatch(sandbox.els.hint.textContent, /停止会中断/, "the footer stops explaining the stop button — the run panel's own 停止 says it")
  assert.match(sandbox.els.hint.textContent, /Enter 发送/, "a running turn leaves the footer on the keyboard chords")
  assert.equal(
    sandbox.els.hint.textContent,
    composerHintText(),
    "a running turn leaves the footnote where index.html wrote it",
  )
})

test("updateComposer reads no job state at all", () => {
  assert.doesNotMatch(functionSource("updateComposer"), /runningJobId/, "job state must not reach the composer")
  assert.doesNotMatch(functionSource("updateComposer"), /worker/)
})

test("updateComposer paints the stop control busy while an abort is in flight", () => {
  const sandbox = composerSandbox()
  sandbox.state.turn = { running: true }
  sandbox.state.aborting = true
  sandbox.updateComposer()
  assert.deepEqual(sandbox.els.stopButton.classes, ["is-aborting"])
  assert.equal(sandbox.els.stopButton.attributes["aria-busy"], "true")
  sandbox.state.aborting = false
  sandbox.updateComposer()
  assert.deepEqual(sandbox.els.stopButton.classes, [])
  assert.equal(sandbox.els.stopButton.attributes["aria-busy"], "false")
})

test("submit always sends, and sendMessage decides between posting and queueing", () => {
  const idle = submitSandbox({ turnRunning: false, runningJobId: JOB_ID })
  const sentEvent = pressSubmit(idle.submit)
  assert.deepEqual(idle.log, ["send"], "a background worker must not take over the composer's submit")
  assert.equal(sentEvent.prevented, true, "the form still must not navigate")

  const busy = submitSandbox({ turnRunning: true, runningJobId: null })
  pressSubmit(busy.submit)
  assert.deepEqual(busy.log, ["send"], "a running submit is a send the queue layer takes over, never a stop")
})

test("stopping a worker is not wired to any rail or worker page control", () => {
  assert.doesNotMatch(appJs, /worker\.stop/, "the worker page's stop control left with the page")
  assert.doesNotMatch(appJs, /stopWorker\(row\.dataset\.id\)/, "the delegation no longer reads a worker row id")
})
