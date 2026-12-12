import { closeSync, futimesSync, openSync, writeSync } from "node:fs"
import type { EventFrame, Frame } from "../ports/worker.ts"
import { argsSummary, collapse, resultSummary } from "./stream.ts"

export const V1_LOG_FLUSH_CHARS = 2_000

export interface WorkerLog {
  frame(frame: Frame): void
  touch(): void
  close(): void
}

interface LogState {
  fd: number
  pending: string
  closed: boolean
}

export function openWorkerLog(file: string): WorkerLog {
  const state: LogState = { fd: openSync(file, "a"), pending: "", closed: false }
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
      state.pending += text
      if (state.pending.length >= V1_LOG_FLUSH_CHARS) flushPending(state)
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
    case "thinking":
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

function flushPending(state: LogState): void {
  const body = collapse(state.pending)
  state.pending = ""
  if (body !== "") writeLog(state, `assistant: ${body}\n`)
}

function writeLog(state: LogState, text: string): void {
  if (text === "" || state.closed) return
  try {
    writeSync(state.fd, text)
  } catch {

  }
}
