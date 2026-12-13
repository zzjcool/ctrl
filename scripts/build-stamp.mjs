import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const outDir = process.env.CTRL_BUILD_OUTDIR ?? "dist"

function gitSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  } catch {
    return ""
  }
}

const sha = gitSha()
if (sha === "") {
  process.stderr.write("ctrl: no git commit to stamp the build with — skipping dist/build-stamp.json\n")
  process.exit(0)
}

mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, "build-stamp.json"), `${JSON.stringify({ sha, builtAt: new Date().toISOString() }, null, 2)}\n`, "utf8")
process.stdout.write(`ctrl: dist/build-stamp.json -> ${sha.slice(0, 12)}\n`)
