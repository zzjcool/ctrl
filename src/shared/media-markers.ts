export const IMAGE_MARKER = /\[image:([^\[\]\r\n]+)\]/g

export function imageMarker(file: string): string {
  return `[image:${file}]`
}

export function imageMarkerPaths(text: string): string[] {
  const paths: string[] = []
  for (const match of text.matchAll(IMAGE_MARKER)) {
    const raw = (match[1] ?? "").trim()
    if (raw !== "") paths.push(raw)
  }
  return paths
}

export const VIEW_IMAGE_KIND = "view_image"

export const VIEW_IMAGE_TOOL = "view_image"

export const VIEW_IMAGE_LEAD =
  "[view_image] You (the assistant) called view_image yourself — this picture was not sent by the user:"

export const VIEW_IMAGE_RECEIPT = /^attached ([^\r\n]+?) — you will see it/

export function viewImageNote(file: string): string {
  return `${VIEW_IMAGE_LEAD}\n${imageMarker(file)}`
}

export function isViewImageNote(text: string): boolean {
  return text.startsWith(VIEW_IMAGE_LEAD)
}

export interface LoggedEventShape {
  seq: number
  type: string
  data?: unknown
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function isViewImageMessage(event: { type?: unknown; data?: unknown }): boolean {
  if (event.type !== "user_message") return false
  return recordOf(event.data).kind === VIEW_IMAGE_KIND
}

export function receiptImagePath(output: unknown): string {
  const hit = VIEW_IMAGE_RECEIPT.exec(typeof output === "string" ? output : "")
  return hit === null ? "" : (hit[1] ?? "").trim()
}

export function legacyViewImageNotes(events: readonly LoggedEventShape[]): Map<number, string> {
  const notes = new Map<number, string>()
  let receipt = ""
  for (const event of events) {
    const data = recordOf(event.data)
    if (event.type === "tool_result") {
      receipt = data.name === VIEW_IMAGE_TOOL && data.ok !== false ? receiptImagePath(data.output) : ""
      continue
    }
    if (event.type === "user_message") {
      const text = typeof data.text === "string" ? data.text.trim() : ""
      const kind = typeof data.kind === "string" ? data.kind : ""
      if (receipt !== "" && kind === "" && text === imageMarker(receipt)) notes.set(event.seq, viewImageNote(receipt))
      receipt = ""
      continue
    }
    if (event.type === "assistant_pending" || event.type === "assistant_message") continue
    receipt = ""
  }
  return notes
}

export function withViewImageNotes<E extends LoggedEventShape>(events: readonly E[]): E[] {
  const legacy = legacyViewImageNotes(events)
  if (legacy.size === 0) return [...events]
  return events.map((event) => {
    const note = legacy.get(event.seq)
    if (note === undefined) return event
    return { ...event, data: { ...recordOf(event.data), text: note, kind: VIEW_IMAGE_KIND } }
  })
}
