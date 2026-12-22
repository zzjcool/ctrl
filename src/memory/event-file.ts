import { closeSync, openSync, readSync } from "node:fs"
import { asInteger } from "./values.ts"
import { isRecord } from "../shared/strings.ts"

export interface LogFileEvent {
  seq: number
  ts: string
  type: string
  data: Record<string, unknown>
}

const EVENT_READ_CHUNK = 64 * 1024

export function readEventAtSeq(file: string, target: number): LogFileEvent | undefined {
  let fd: number
  try {
    fd = openSync(file, "r")
  } catch {
    return undefined
  }
  try {
    const chunk = Buffer.allocUnsafe(EVENT_READ_CHUNK)
    let leftover = Buffer.alloc(0)
    let position = 0
    let slot = 0
    const inspect = (raw: Buffer): LogFileEvent | undefined => {
      const line = raw.toString("utf8")
      if (line.trim() === "") return undefined
      const lineSlot = slot
      slot += 1
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return undefined
      }
      const record = isRecord(parsed) ? parsed : undefined
      const type = record !== undefined && typeof record.type === "string" ? record.type : undefined
      const data = record !== undefined && isRecord(record.data) ? record.data : undefined
      if (type === undefined || data === undefined) return undefined
      const explicit = record !== undefined ? asInteger(record.seq) : undefined
      const seq = explicit !== undefined && explicit >= 0 ? explicit : lineSlot
      if (seq !== target) return undefined
      return { seq, ts: typeof record?.ts === "string" ? record.ts : "", type, data }
    }
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, position)
      if (read <= 0) break
      position += read
      let data = read === chunk.length ? chunk : chunk.subarray(0, read)
      if (leftover.length > 0) data = Buffer.concat([leftover, data])
      let start = 0
      for (;;) {
        const newline = data.indexOf(0x0a, start)
        if (newline < 0) break
        const found = inspect(data.subarray(start, newline))
        if (found !== undefined) return found
        start = newline + 1
      }
      leftover = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0)
    }
    if (leftover.length > 0) {
      const found = inspect(leftover)
      if (found !== undefined) return found
    }
    return undefined
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}
