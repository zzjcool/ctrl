import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { futimesSync } from "node:fs"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath } from "node:url"
import { errorMessage } from "../shared/strings.ts"

export const LOG_FILTER_MODULE = fileURLToPath(new URL(import.meta.url))

export const DROPPED_LOG_EVENT_TYPES: readonly string[] = ["message_update"]

export const LOG_HEARTBEAT_MS = 1_000

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"]

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : undefined
}

export function logEventType(line: string): string | undefined {
  const text = line.trim()
  if (!text.startsWith("{")) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  const record = asRecord(parsed)
  if (record === undefined) return undefined
  return typeof record.type === "string" ? record.type : undefined
}

export function isDroppedLogLine(line: string): boolean {
  const type = logEventType(line)
  return type !== undefined && DROPPED_LOG_EVENT_TYPES.includes(type)
}

interface FilteredText {
  text: string
  dropped: number
}

function filterChunk(text: string): FilteredText {
  const lines = text.split("\n")
  const kept: string[] = []
  let dropped = 0
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string
    const terminated = index < lines.length - 1
    if (terminated && isDroppedLogLine(line)) {
      dropped += 1
      continue
    }
    kept.push(line)
  }
  return { text: kept.join("\n"), dropped }
}

export function filterLogText(text: string): string {
  return filterChunk(text).text
}

export function logFilterArgv(binary: string, args: readonly string[]): string[] {
  return [LOG_FILTER_MODULE, binary, ...args]
}

export class LogFilter {
  private pending = ""
  private droppedCount = 0

  get dropped(): number {
    return this.droppedCount
  }

  push(chunk: string): string {
    this.pending += chunk
    const cut = this.pending.lastIndexOf("\n")
    if (cut < 0) return ""
    const complete = this.pending.slice(0, cut + 1)
    this.pending = this.pending.slice(cut + 1)
    const filtered = filterChunk(complete)
    this.droppedCount += filtered.dropped
    return filtered.text
  }

  flush(): string {
    const rest = this.pending
    this.pending = ""
    return rest
  }
}

export function startLogHeartbeat(onBeat: () => void, intervalMs: number = LOG_HEARTBEAT_MS): () => void {
  const timer = setInterval(onBeat, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

export function touchLogFile(fd: number, now: number = Date.now()): void {
  try {
    const stamp = new Date(now)
    futimesSync(fd, stamp, stamp)
  } catch {

  }
}

function emit(text: string): void {
  if (text === "") return
  try {
    process.stdout.write(text)
  } catch {

  }
}

function note(text: string): void {
  try {
    process.stderr.write(`${text}\n`)
  } catch {

  }
}

function propagate(code: number | null, signal: NodeJS.Signals | null): void {
  if (signal !== null) {
    for (const forwarded of FORWARDED_SIGNALS) process.removeAllListeners(forwarded)
    try {
      process.kill(process.pid, signal)
      return
    } catch {

    }
  }
  process.exit(code ?? 0)
}

function main(): void {
  const [binary, ...args] = process.argv.slice(2)
  if (binary === undefined) {
    note("ctrl: the log filter needs a command to run")
    process.exit(2)
  }

  const filter = new LogFilter()
  const decoder = new StringDecoder("utf8")
  let lastTouch = 0
  let settled = false
  let stopHeartbeat: (() => void) | undefined

  const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return
    settled = true
    if (stopHeartbeat !== undefined) {
      stopHeartbeat()
      stopHeartbeat = undefined
    }
    propagate(code, signal)
  }

  const heartbeat = (force: boolean = false): void => {
    const now = Date.now()
    if (!force && now - lastTouch < LOG_HEARTBEAT_MS) return
    lastTouch = now
    touchLogFile(1, now)
  }

  let child: ChildProcess
  try {
    child = spawn(binary, args, { stdio: ["ignore", "pipe", "inherit"] })
  } catch (error) {
    note(`ctrl: could not start ${binary}: ${errorMessage(error)}`)
    finish(127, null)
    return
  }

  for (const signal of FORWARDED_SIGNALS) {
    process.on(signal, () => {
      const pid = child.pid ?? 0
      if (pid <= 0) return
      try {
        process.kill(pid, signal)
      } catch {

      }
    })
  }

  child.stdout?.on("data", (chunk: Buffer) => {
    const before = filter.dropped
    emit(filter.push(decoder.write(chunk)))
    if (filter.dropped > before) heartbeat()
  })

  stopHeartbeat = startLogHeartbeat(() => {
    if (settled) return
    heartbeat(true)
  })

  child.on("error", (error) => {
    note(`ctrl: could not start ${binary}: ${error.message}`)
    finish(127, null)
  })

  child.on("exit", (code, signal) => {
    emit(filter.push(decoder.end()))
    emit(filter.flush())
    finish(code, signal)
  })
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === LOG_FILTER_MODULE) main()
