import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

export const webDir = path.join(repoRoot, "src/web/public")

function moduleNames(): string[] {
  return readdirSync(webDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => entry.name)
    .sort()
}

export function appSources(): string {
  const names = moduleNames()
  if (names.length === 0) throw new Error("src/web/public holds no .js module")
  const joined = names.map((name) => readFileSync(path.join(webDir, name), "utf8")).join("\n")
  if (joined.indexOf("function ") < 0) {
    throw new Error(`the web modules hold no function: ${names.join(", ")}`)
  }
  return joined
}

export function moduleText(name: string): string {
  return readFileSync(path.join(webDir, name), "utf8")
}

export function moduleSlice(name: string, marker: string, until: string): string {
  const source = moduleText(name)
  const start = source.indexOf(marker)
  if (start < 0) throw new Error(`${name} is missing ${marker}`)
  const end = source.indexOf(until, start)
  if (end <= start) throw new Error(`${name} is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

export function webModuleSource(name: string): string {
  return moduleText(name).replace(/^export /gm, "")
}

export const MOVED_PROJECTIONS: readonly string[] = [
  "normalizeJobState",
  "lastOutputLine",
  "normalizeTurn",
  "normalizeProposalStatus",
  "normalizeProposalReason",
  "readTestResult",
  "readProposalTests",
  "proposalTime",
  "compareProposals",
  "proposalsSignature",
  "focusTime",
  "compareFocus",
]

export function movedProjectionsStillInWeb(): string[] {
  const sources = appSources()
  return MOVED_PROJECTIONS.filter((name) => new RegExp(`function ${name}\\(`, "u").test(sources))
}

export function composerHintText(): string {
  const html = readFileSync(path.join(webDir, "index.html"), "utf8")
  const text = /<span class="composer-hint"[^>]*>([\s\S]*?)<\/span>/.exec(html)?.[1]
  if (text === undefined) throw new Error("index.html is missing .composer-hint")
  return text
}
