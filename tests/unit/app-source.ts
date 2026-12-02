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

export function webModuleSource(name: string): string {
  const source = readFileSync(path.join(webDir, name), "utf8")
  return source.replace(/^export /gm, "")
}
