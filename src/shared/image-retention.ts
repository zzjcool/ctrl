export const IMAGE_KEEP_RECENT_ENV = "IMAGE_KEEP_RECENT"

export const DEFAULT_IMAGE_KEEP_RECENT = 2

export interface RetentionImage {
  currentTurn: boolean
}

export function parseImageKeepRecent(raw: string | undefined): number {
  const trimmed = (raw ?? "").trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_IMAGE_KEEP_RECENT
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return DEFAULT_IMAGE_KEEP_RECENT
  return parsed
}

export function resolveImageKeepRecent(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[IMAGE_KEEP_RECENT_ENV]
  if (raw === undefined) return DEFAULT_IMAGE_KEEP_RECENT
  return parseImageKeepRecent(raw)
}

export function selectRetainedImages(images: readonly RetentionImage[], keepRecent: number): boolean[] {
  const kept = new Array<boolean>(images.length).fill(false)
  const limit = Number.isFinite(keepRecent) ? Math.max(0, Math.floor(keepRecent)) : 0
  let count = 0
  for (let index = images.length - 1; index >= 0; index -= 1) {
    const image = images[index]
    const current = image?.currentTurn === true
    if (current || count < limit) {
      kept[index] = true
      count += 1
    }
  }
  return kept
}

export function imageOmittedPlaceholder(label: string, reread: "view_image" | "read" = "view_image"): string {
  const target = label.trim()
  const action =
    reread === "view_image"
      ? "call view_image on this path if you need to see it again"
      : "call read on this path again if you need to see it again"
  return target === ""
    ? `[image omitted: older image not re-sent; ${action}]`
    : `[image omitted: ${target} — older image not re-sent; ${action}]`
}

export function withoutAttachmentMarkers(text: string): string {
  return text
    .replace(/\[image:([^\[\]\r\n]+)\]/g, (_match, raw: string) => imageOmittedPlaceholder(raw.trim(), "view_image"))
    .replace(/\[file:([^\[\]\r\n]+)\]/g, (_match, raw: string) => {
      const target = raw.trim()
      return target === "" ? "[file omitted]" : `[file omitted: ${target}]`
    })
}
