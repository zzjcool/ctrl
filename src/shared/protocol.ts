import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const API_PREFIX = "/api"

export const API_VERSION = "v1"

export const API_ROOT = `${API_PREFIX}/${API_VERSION}`

export const SUPPORTED_API_VERSIONS: readonly string[] = [API_VERSION]

export const WORKER_PROTOCOL = "ctrl-worker-v1"

export interface UnversionedPath {
  readonly pathname: string
  readonly version?: string
}

const VERSION_HEAD = /^v\d+$/

export function versionedPath(pathAfterApi: string): string {
  const rest = pathAfterApi.replace(/^\/+/, "").replace(/\/+$/, "")
  return rest === "" ? API_ROOT : `${API_ROOT}/${rest}`
}

export function unversion(pathname: string): UnversionedPath {
  if (!pathname.startsWith(`${API_PREFIX}/`)) return { pathname }
  const after = pathname.slice(API_PREFIX.length + 1)
  const slash = after.indexOf("/")
  const head = slash === -1 ? after : after.slice(0, slash)
  if (!VERSION_HEAD.test(head)) return { pathname }
  if (head !== API_VERSION) return { pathname, version: head }
  const tail = slash === -1 ? "" : after.slice(slash)
  if (tail === "" || tail === "/") return { pathname: API_PREFIX, version: head }
  return { pathname: `${API_PREFIX}${tail}`, version: head }
}

let cachedCtrlVersion: string | undefined

function readCtrlVersion(): string {
  try {
    const file = fileURLToPath(new URL("../../package.json", import.meta.url))
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : "unknown"
  } catch {
    return "unknown"
  }
}

export function ctrlVersion(): string {
  cachedCtrlVersion ??= readCtrlVersion()
  return cachedCtrlVersion
}
