export const SEQ_SEARCH_NOTE =
  "Fetch one logged event verbatim by seq. A replay may replace an old tool result with a pointer line " +
  "that names its seq; pass that seq here (query may stay empty) to read the original output again."

export const OFFSET_SEARCH_NOTE =
  "Character offset into the seq you asked for (default 0). Use it to read one big output in pieces: the tail " +
  "names how much is left and which offset to pass next."

export const SEQ_WINDOW_RESERVE = 96

export function seqWindow(line: string, seq: number, rawOffset: number, cap: number): string {
  const chars = Array.from(line)
  const total = chars.length
  const offset = Math.max(0, Math.trunc(rawOffset))
  if (offset > 0 && offset >= total) return `offset ${offset} is past the end: seq ${seq} has ${total} chars`
  if (offset === 0 && total <= cap) return line
  const remaining = total - offset
  const take = Math.min(remaining, Math.max(1, cap - SEQ_WINDOW_RESERVE))
  const body = chars.slice(offset, offset + take).join("")
  if (take >= remaining) return body
  return `${body}\n…(${total - offset - take} chars left from offset ${offset}; read on with offset=${offset + take})`
}
