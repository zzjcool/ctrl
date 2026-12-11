export const NEWLINE = 0x0a

export interface RegionParse {
  records: unknown[]
  skipped: number
  bodyBytes: number
  keepBytes: number
  tailRecord: unknown
  hasTail: boolean
  hasTornTail: boolean
}

export function recordLine(record: unknown): string {
  return `${JSON.stringify(record)}\n`
}

function lineEndOffset(buffer: Buffer, lineIndex: number): number {
  if (lineIndex < 0) return 0
  let found = -1
  for (let index = 0; index <= lineIndex; index++) {
    found = buffer.indexOf(NEWLINE, found + 1)
    if (found < 0) return buffer.length
  }
  return found + 1
}

export function parseRegion(buffer: Buffer): RegionParse {
  const bodyBytes = buffer.lastIndexOf(NEWLINE) + 1
  const bodyText = buffer.subarray(0, bodyBytes).toString("utf8")
  const lines = bodyBytes === 0 ? [] : bodyText.slice(0, -1).split("\n")
  const tailText = buffer.subarray(bodyBytes).toString("utf8")

  const values: unknown[] = new Array(lines.length)
  const kinds: number[] = new Array(lines.length).fill(0)
  let lastContent = -1
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (line.trim() === "") continue
    lastContent = index
    try {
      values[index] = JSON.parse(line)
      kinds[index] = 1
    } catch {
      kinds[index] = 2
    }
  }

  let tailRecord: unknown
  let hasTail = false
  const tailBlank = tailText.trim() === ""
  if (tailBlank === false) {
    try {
      tailRecord = JSON.parse(tailText)
      hasTail = true
    } catch {
      hasTail = false
    }
  }

  let lastGood = hasTail ? lines.length : -1
  if (hasTail === false) {
    for (let index = lastContent; index >= 0; index--) {
      if (kinds[index] === 1) {
        lastGood = index
        break
      }
    }
  }

  const records: unknown[] = []
  let skipped = 0
  let keepBytes = -1
  let lastGoodLine = -1
  for (let index = 0; index <= lastContent; index++) {
    const kind = kinds[index]
    if (kind === 0) continue
    if (kind === 1) {
      records.push(values[index])
      lastGoodLine = index
      continue
    }
    if (index > lastGood && tailBlank) {
      keepBytes = lineEndOffset(buffer, lastGoodLine)
      break
    }
    skipped++
  }

  return { records, skipped, bodyBytes, keepBytes, tailRecord, hasTail, hasTornTail: !tailBlank && !hasTail }
}

export function maxTableSeqOf(rows: ReadonlyArray<unknown>, afterSeq: number | undefined): number | undefined {
  if (rows.length === 0) return afterSeq
  const last = rows[rows.length - 1]
  const seq = Number(typeof last === "object" && last !== null ? (last as { seq?: unknown }).seq : undefined)
  return Number.isFinite(seq) ? seq : undefined
}
