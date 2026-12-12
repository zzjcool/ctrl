import { appendFileSync, readFileSync } from "node:fs"
import { encodeFrame, parseFrame, splitFrames } from "./worker.ts"
import { WORKER_PROTOCOL_VERSION } from "./worker.ts"
import type { ControlFrame, Frame, SettledFrame, SettledOutcome, SubmitFrame } from "./worker.ts"

export const FAKE_WORKER_SCRIPT_FLAG = "--script"
export const FAKE_WORKER_STALL_ENV = "FAKE_WORKER_STALL"
export const FAKE_WORKER_NO_SETTLED_ENV = "FAKE_WORKER_NO_SETTLED"
export const FAKE_WORKER_EXIT_ENV = "FAKE_WORKER_EXIT"
export const FAKE_WORKER_RPC_ENV = "FAKE_WORKER_RPC"
export const FAKE_WORKER_NO_RESPONSE_ENV = "FAKE_WORKER_NO_RESPONSE"
export const FAKE_WORKER_CRASH_AFTER_ENV = "FAKE_WORKER_CRASH_AFTER"
export const FAKE_WORKER_ECHO_STEER_ENV = "FAKE_WORKER_ECHO_STEER"
export const FAKE_WORKER_SETTLE_ENV = "FAKE_WORKER_SETTLE"
export const FAKE_WORKER_PROMPT_TEXT_ENV = "FAKE_WORKER_PROMPT_TEXT"
export const FAKE_WORKER_MARKER_ENV = "FAKE_WORKER_MARKER"
export const FAKE_WORKER_FIRST_SETTLE_MS_ENV = "FAKE_WORKER_FIRST_SETTLE_MS"
export const FAKE_WORKER_STEER_DELAY_MS_ENV = "FAKE_WORKER_STEER_DELAY_MS"
export const FAKE_WORKER_RUN_SETTLE_MS_ENV = "FAKE_WORKER_RUN_SETTLE_MS"

interface FakeWorkerOptions {
  script?: string
}

interface FakeWorkerState {
  replay: Frame[]
  stall: boolean
  noSettled: boolean
  exitCode: number | undefined
  submitted: SubmitFrame | undefined
}

interface RpcState {
  silent: boolean
  echoSteer: boolean
  promptText: string
  steerDelayMs: number
  firstSettleMs: number | undefined
  runSettleMs: number
  runs: number
  idle: boolean
}

function main(argv: string[]): void {
  if (rpcMode() || argv.includes("--rpc")) {
    const settleOnPrompt = enabled(FAKE_WORKER_SETTLE_ENV)
    runRpc({
      silent: enabled(FAKE_WORKER_NO_RESPONSE_ENV),
      echoSteer: enabled(FAKE_WORKER_ECHO_STEER_ENV),
      promptText: process.env[FAKE_WORKER_PROMPT_TEXT_ENV] ?? "ready",
      steerDelayMs: numberEnv(FAKE_WORKER_STEER_DELAY_MS_ENV, 0),
      firstSettleMs: settleOnPrompt ? 0 : numberOrUndefined(process.env[FAKE_WORKER_FIRST_SETTLE_MS_ENV]),
      runSettleMs: numberEnv(FAKE_WORKER_RUN_SETTLE_MS_ENV, 40),
      runs: 0,
      idle: true,
    })
    return
  }
  const options = readOptions(argv)
  let replay: Frame[]
  try {
    replay = options.script === undefined ? [] : readScript(options.script)
  } catch (error) {
    note(`fake-worker: cannot read script ${options.script}: ${errorText(error)}`)
    process.exitCode = 2
    return
  }
  const state: FakeWorkerState = {
    replay,
    stall: enabled(FAKE_WORKER_STALL_ENV),
    noSettled: enabled(FAKE_WORKER_NO_SETTLED_ENV),
    exitCode: parseExitCode(process.env[FAKE_WORKER_EXIT_ENV]),
    submitted: undefined,
  }
  let buffered = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk: string) => {
    const split = splitFrames(buffered + chunk)
    buffered = split.rest
    for (const line of split.frames) onLine(state, line)
  })
  process.stdin.on("end", () => {
    finish(state)
  })
}

function rpcMode(): boolean {
  return enabled(FAKE_WORKER_RPC_ENV)
}

function runRpc(state: RpcState): void {
  scheduleCrash()
  let buffered = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk: string) => {
    const split = splitFrames(buffered + chunk)
    buffered = split.rest
    for (const line of split.frames) onRpcLine(state, line)
  })
  process.stdin.on("end", () => {
    process.stdin.pause()
    process.stdin.destroy()
    process.exitCode = 0
  })
}

function onRpcLine(state: RpcState, line: string): void {
  let record: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object")
    record = parsed as Record<string, unknown>
  } catch {
    note(`fake-worker: dropped unparseable rpc line ${line.slice(0, 80)}`)
    return
  }
  const type = typeof record.type === "string" ? record.type : ""
  const id = typeof record.id === "string" ? record.id : undefined
  const behavior = typeof record.streamingBehavior === "string" ? record.streamingBehavior : undefined
  mark(behavior === undefined ? type : `${type}:${behavior}`)
  switch (type) {
    case "prompt":
      handlePrompt(
        state,
        id,
        typeof record.message === "string" ? record.message : "",
        behavior === "steer" || behavior === "followUp" ? behavior : undefined,
      )
      return
    case "clear_queue":
      respond(id, "clear_queue", { steering: [], followUp: [] })
      return
    case "abort":
      respond(id, "abort", undefined)
      endRun(state)
      return
    case "get_state":
      respond(id, "get_state", { isStreaming: !state.idle })
      return
    default:
      respond(id, type === "" ? "unknown" : type, undefined, `Unknown command: ${type}`)
  }
}

function handlePrompt(
  state: RpcState,
  id: string | undefined,
  message: string,
  behavior?: "steer" | "followUp",
): void {
  if (behavior !== undefined) {
    scheduleQueuedPrompt(state, id, message, behavior)
    return
  }
  respond(id, "prompt", { disposition: "started" })
  startRun(state, message)
}

function scheduleQueuedPrompt(
  state: RpcState,
  id: string | undefined,
  message: string,
  behavior: "steer" | "followUp",
): void {
  const apply = (): void => {
    if (state.idle) {
      respond(id, "prompt", { disposition: "started" })
      echoSteer(state, behavior, message)
      startRun(state, message)
      return
    }
    respond(id, "prompt", { disposition: "queued" })
    echoSteer(state, behavior, message)
  }
  if (state.steerDelayMs <= 0) {
    apply()
    return
  }
  const timer = setTimeout(apply, state.steerDelayMs)
  timer.unref?.()
}

function echoSteer(state: RpcState, behavior: "steer" | "followUp", message: string): void {
  if (!state.echoSteer) return
  const label = behavior === "followUp" ? "follow_up" : "steer"
  emitPiEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `${label}:${message}` } })
}

function startRun(state: RpcState, message: string): void {
  state.idle = false
  state.runs += 1
  emitPiEvent({ type: "agent_start" })
  emitPiEvent({ type: "turn_start" })
  emitPiEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: state.promptText } })
  emitPiEvent({ type: "message_end", message: { role: "assistant", content: message } })
  const delay = state.runs === 1 ? state.firstSettleMs : state.runSettleMs
  if (delay === undefined) return
  const timer = setTimeout(() => endRun(state), delay)
  timer.unref?.()
}

function endRun(state: RpcState): void {
  if (state.idle) return
  state.idle = true
  emitPiEvent({ type: "agent_settled", aborted: false })
}

function respond(id: string | undefined, command: string, data?: unknown, error?: string): void {
  if (enabled(FAKE_WORKER_NO_RESPONSE_ENV)) {
    note(`fake-worker: swallowed the ${command} command`)
    return
  }
  const record: Record<string, unknown> = {
    ...(id === undefined ? {} : { id }),
    type: "response",
    command,
    success: error === undefined,
  }
  if (error !== undefined) record.error = error
  else if (data !== undefined) record.data = data
  process.stdout.write(`${JSON.stringify(record)}\n`)
}

function emitPiEvent(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

function scheduleCrash(): void {
  const raw = process.env[FAKE_WORKER_CRASH_AFTER_ENV]
  if (raw === undefined) return
  const ms = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(ms) || ms < 0) return
  const timer = setTimeout(() => process.exit(9), ms)
  timer.unref?.()
}

function onLine(state: FakeWorkerState, line: string): void {
  const frame = parseFrame(line)
  if (frame === undefined) {
    note(`fake-worker: dropped unparseable line ${line.slice(0, 80)}`)
    return
  }
  if (frame.type === "submit") {
    handleSubmit(state, frame)
    return
  }
  if (frame.type === "control") {
    handleControl(state, frame)
    return
  }
  note(`fake-worker: ${frame.type} frame ignored on stdin`)
}

function handleSubmit(state: FakeWorkerState, frame: SubmitFrame): void {
  if (state.submitted !== undefined) {
    note(`fake-worker: second submit for ${frame.jobId} ignored`)
    return
  }
  state.submitted = frame
  note(`fake-worker: submit ${frame.jobId} in ${frame.cwd}`)
  if (state.stall) {
    note("fake-worker: stalling on purpose")
    return
  }
  play(state, frame)
}

function handleControl(state: FakeWorkerState, frame: ControlFrame): void {
  if (frame.action === "ping") return
  const jobId = state.submitted?.jobId ?? frame.jobId
  const outcome: SettledOutcome = frame.action === "interrupt" ? "killed" : "cancelled"
  settle(state, jobId, outcome, null, frame.reason)
  finish(state)
}

function play(state: FakeWorkerState, submit: SubmitFrame): void {
  let replayedSettled = false
  for (const frame of state.replay) {
    if (frame.type === "submit" || frame.type === "control") continue
    if (frame.type === "settled") {
      if (state.noSettled) continue
      replayedSettled = true
    }
    emit({ ...frame, jobId: submit.jobId })
  }
  if (!replayedSettled && !state.noSettled) {
    emit(settledFrame(submit.jobId, exitOutcome(state.exitCode), state.exitCode ?? 0))
  }
  finish(state)
}

function settle(
  state: FakeWorkerState,
  jobId: string,
  outcome: SettledOutcome,
  code: number | null,
  reason?: string,
): void {
  if (state.noSettled) return
  emit(settledFrame(jobId, outcome, code, reason))
}

function settledFrame(jobId: string, outcome: SettledOutcome, code: number | null, reason?: string): SettledFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "settled",
    jobId,
    outcome,
    code,
    ...(reason === undefined ? {} : { reason }),
    at: new Date().toISOString(),
  }
}

function emit(frame: Frame): void {
  process.stdout.write(encodeFrame(frame))
}

function finish(state: FakeWorkerState): void {
  if (state.exitCode !== undefined) process.exitCode = state.exitCode
  process.stdin.pause()
  process.stdin.destroy()
}

function readOptions(argv: string[]): FakeWorkerOptions {
  const options: FakeWorkerOptions = {}
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item === undefined) continue
    if (item === FAKE_WORKER_SCRIPT_FLAG) {
      const next = argv[index + 1]
      if (next !== undefined) {
        options.script = next
        index += 1
      }
      continue
    }
    if (item.startsWith(`${FAKE_WORKER_SCRIPT_FLAG}=`)) {
      options.script = item.slice(FAKE_WORKER_SCRIPT_FLAG.length + 1)
    }
  }
  return options
}

function readScript(file: string): Frame[] {
  const frames: Frame[] = []
  const split = splitFrames(readFileSync(file, "utf8"))
  for (const line of split.frames) {
    const frame = parseFrame(line)
    if (frame === undefined) {
      note(`fake-worker: script line is not a frame ${line.slice(0, 80)}`)
      continue
    }
    frames.push(frame)
  }
  return frames
}

function exitOutcome(code: number | undefined): SettledOutcome {
  return code === undefined || code === 0 ? "exited" : "failed"
}

function enabled(name: string): boolean {
  const value = process.env[name]
  return value !== undefined && value !== "" && value !== "0" && value !== "false"
}

function parseExitCode(value: string | undefined): number | undefined {
  if (value === undefined || !/^-?\d+$/.test(value.trim())) return undefined
  return Number.parseInt(value.trim(), 10)
}

function numberEnv(name: string, fallback: number): number {
  const parsed = numberOrUndefined(process.env[name])
  return parsed === undefined ? fallback : parsed
}

function numberOrUndefined(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined
  return Number.parseInt(value.trim(), 10)
}

function note(message: string): void {
  process.stderr.write(`${message}\n`)
}

function mark(command: string): void {
  const file = process.env[FAKE_WORKER_MARKER_ENV]
  if (file === undefined || file === "") return
  try {
    appendFileSync(file, `${command}\n`)
  } catch {

  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

main(process.argv.slice(2))
