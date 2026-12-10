import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

let cached: string | undefined

function read(): string {
  try {
    const file = fileURLToPath(new URL("../../package.json", import.meta.url))
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : "unknown"
  } catch {
    return "unknown"
  }
}

export function ctrlVersion(): string {
  cached ??= read()
  return cached
}
