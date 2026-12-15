import { closeSync, futimesSync, openSync, writeSync } from "node:fs"
import type { EventFrame, Frame } from "../ports/worker.ts"
import { argsSummary, collapse, logBlock, resultSummary } from "./format.ts"

export const V1_LOG_FLUSH_CHARS = 2_000

export interface WorkerLog {
  frame(frame: Frame): void
  touch(): void
  close(): void
}

type PendingKind = "text" | "thinking" | ""

interface LogState {
  fd: number
  pending: string
  pendingKind: PendingKind
  closed: boolean
}

export function openWorkerLog(file: string): WorkerLog {
  const state: LogState = { fd: openSync(file, "a"), pending: "", pendingKind: "", closed: false }
  return {
    frame(frame: Frame): void {
      applyFrame(state, frame)
    },
    touch(): void {
      if (state.closed) return
      const stamp = new Date()
      try {
        futimesSync(state.fd, stamp, stamp)
      } catch {

      }
    },
    close(): void {
      if (state.closed) return
      flushPending(state)
      state.closed = true
      try {
        closeSync(state.fd)
      } catch {

      }
    },
  }
}

function applyFrame(state: LogState, frame: Frame): void {
  if (state.closed || frame.type !== "event") return
  switch (frame.kind) {
    case "text": {
      const text = frame.data.text
      if (text === undefined || text === "") return
      appendPending(state, "text", text)
      return
    }
    case "thinking": {
      const text = frame.data.text
      if (text === undefined || text === "") return
      appendPending(state, "thinking", text)
      return
    }
    case "tool_call": {
      flushPending(state)
      const name = frame.data.toolName === undefined || frame.data.toolName === "" ? "tool" : frame.data.toolName
      const summary = argsSummary(frame.data.args)
      writeLog(state, summary === "" ? `→ ${name}\n` : `→ ${name}: ${summary}\n`)
      return
    }
    case "tool_result": {
      flushPending(state)
      const summary = resultSummary(frame.data.result)
      writeLog(state, summary === "" ? "← (no output)\n" : `← ${summary}\n`)
      return
    }
    case "steer": {
      flushPending(state)
      const text = collapse(frame.data.text ?? "")
      const mode = frame.data.mode === "follow_up" ? "follow-up" : "steer"
      writeLog(state, text === "" ? `↪ ${mode}\n` : `↪ ${mode}: ${text}\n`)
      return
    }
    case "turn_end": {
      flushPending(state)
      return
    }
    case "session":
    case "turn_start":
    case "usage":
    case "heartbeat":
      return
    case "log": {
      flushPending(state)
      writeLog(state, logLine(frame))
      return
    }
    case "error": {
      flushPending(state)
      writeLog(state, `ctrl: ${collapse(frame.data.text ?? "worker error")}\n`)
      return
    }
    default:
      return
  }
}

function logLine(frame: EventFrame): string {
  const text = frame.data.text
  if (text === undefined || text === "") return ""
  return text.endsWith("\n") ? text : `${text}\n`
}

function appendPending(state: LogState, kind: Exclude<PendingKind, "">, text: string): void {
  if (state.pendingKind !== "" && state.pendingKind !== kind) flushPending(state)
  state.pendingKind = kind
  state.pending += text
  if (state.pending.length >= V1_LOG_FLUSH_CHARS) flushPending(state)
}

function flushPending(state: LogState): void {
  const kind = state.pendingKind === "thinking" ? "thinking" : "assistant"
  const raw = state.pending
  state.pending = ""
  state.pendingKind = ""
  const body = kind === "assistant" ? logBlock(raw) : collapse(raw)
  if (body !== "") writeLog(state, `${kind}: ${body}\n`)
}

function writeLog(state: LogState, text: string): void {
  if (text === "" || state.closed) return
  try {
    writeSync(state.fd, text)
  } catch {

  }
}
