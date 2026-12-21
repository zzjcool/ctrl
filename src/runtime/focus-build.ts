import { readFileSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"

let cachedBuildId: string | undefined

export function resolveFocusDaemonBuildId(): string {
  if (cachedBuildId !== undefined) return cachedBuildId
  const env = process.env.CTRL_FOCUS_DAEMON_BUILD_ID?.trim()
  if (env !== undefined && env !== "") {
    cachedBuildId = env
    return cachedBuildId
  }
  try {
    const stampUrl = new URL("../../dist/build-stamp.json", import.meta.url)
    const parsed = JSON.parse(readFileSync(fileURLToPath(stampUrl), "utf8")) as {
      sha?: unknown
      builtAt?: unknown
    }
    const sha = typeof parsed.sha === "string" ? parsed.sha.trim() : ""
    if (sha !== "") {
      const builtAt = typeof parsed.builtAt === "string" ? parsed.builtAt.trim() : ""
      cachedBuildId = builtAt === "" ? sha : `${sha}:${builtAt}`
      return cachedBuildId
    }
  } catch {

  }
  const files = ["focus-daemon.ts", "focus-daemon-support.ts", "focus-session.ts", "focus-client.ts"]
  const fingerprint = files.map((file) => {
    try {
      const stats = statSync(fileURLToPath(new URL(`./${file}`, import.meta.url)))
      return `${file}:${stats.size}:${Math.floor(stats.mtimeMs)}`
    } catch {
      return `${file}:missing`
    }
  })
  cachedBuildId = `dev:${fingerprint.join("|")}`
  return cachedBuildId
}

export function resetFocusDaemonBuildIdCache(): void {
  cachedBuildId = undefined
}
