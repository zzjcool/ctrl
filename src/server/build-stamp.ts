import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const VERSION_PATH = "/api/version"

export const BUILD_STAMP_FILE = "build-stamp.json"

export interface BuildInfo {
  build: string
  builtAt: string
}

const EMPTY: BuildInfo = { build: "", builtAt: "" }

const SAFE_BUILD_TAG = /^[0-9a-zA-Z._-]{1,80}$/

export function buildStampPath(): string {
  const override = process.env.CTRL_BUILD_STAMP_PATH
  if (typeof override === "string" && override.trim() !== "") return override
  return fileURLToPath(new URL("../../dist/build-stamp.json", import.meta.url))
}

export function buildTagOf(value: string): string {
  return SAFE_BUILD_TAG.test(value) ? value : ""
}

export function readBuildInfo(): BuildInfo {
  try {
    const parsed = JSON.parse(readFileSync(buildStampPath(), "utf8")) as { sha?: unknown; builtAt?: unknown }
    const build = typeof parsed.sha === "string" ? parsed.sha.trim() : ""
    const builtAt = typeof parsed.builtAt === "string" ? parsed.builtAt.trim() : ""
    if (build === "" && builtAt === "") return EMPTY
    return { build, builtAt }
  } catch {
    return EMPTY
  }
}

export function injectBuildMeta(html: string, build: string): string {
  if (html.includes('name="ctrl-build"')) return html
  const head = /<head[^>]*>/i.exec(html)
  if (head === null) return html
  const at = head.index + head[0].length
  const tag = `<meta name="ctrl-build" content="${buildTagOf(build)}" />`
  return `${html.slice(0, at)}\n    ${tag}${html.slice(at)}`
}
