import { execFile } from "node:child_process"

export const NOTIFY_TITLE = "ctrl 有问题等你"

export const DELIVERY_TITLE = "ctrl 干完了"

export const NOTIFY_TIMEOUT_MS = 4000

export const NOTIFY_SOUND = "Ping"

export interface NotifyDeps {
  platform?: NodeJS.Platform
  exec?: (file: string, args: string[], timeoutMs: number) => void
}

export const NOTIFY_SCRIPT = [
  "on run argv",
  `display notification (item 2 of argv) with title (item 1 of argv) sound name "${NOTIFY_SOUND}"`,
  "end run",
]

export function questionNotification(text: string, extra?: string): { title: string; body: string } {
  const body = extra === undefined || extra.trim() === "" ? text : `${text}\n${extra}`
  return { title: NOTIFY_TITLE, body: clip(body, 220) }
}

export function deliveryNotification(title: string, summary: string): { title: string; body: string } {
  const head = clip(title, 80) || DELIVERY_TITLE
  const body = summary.trim() === "" ? head : `${head}\n${summary}`
  return { title: DELIVERY_TITLE, body: clip(body, 220) }
}

export function notifyQuestion(
  input: { title: string; body: string },
  deps: NotifyDeps = {},
): boolean {
  return notify(input, deps)
}

export function notifyDelivery(
  input: { title: string; body: string },
  deps: NotifyDeps = {},
): boolean {
  return notify(input, deps)
}

function notify(input: { title: string; body: string }, deps: NotifyDeps): boolean {
  const platform = deps.platform ?? process.platform
  if (platform !== "darwin") return false
  const run = deps.exec ?? defaultExec
  try {
    run(
      "osascript",
      [
        ...NOTIFY_SCRIPT.flatMap((line) => ["-e", line]),
        clip(input.title, 80),
        clip(input.body, 400),
      ],
      NOTIFY_TIMEOUT_MS,
    )
    return true
  } catch {
    return false
  }
}

function defaultExec(file: string, args: string[], timeoutMs: number): void {
  execFile(file, args, { timeout: timeoutMs, windowsHide: true }, () => {})
}

function clip(text: string, max: number): string {
  const flat = String(text ?? "").replace(/\s+/gu, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`
}
