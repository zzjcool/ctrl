import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function source(name: string): string {
  return readFileSync(path.join(repoRoot, name), "utf8")
}

test("Dockerfile pins the base image and runs non-root with one data volume", () => {
  const dockerfile = source("Dockerfile")
  assert.match(dockerfile, /^FROM node:22\.22\.3-bookworm-slim@sha256:[0-9a-f]{64} AS build$/m)
  assert.match(dockerfile, /^FROM node:22\.22\.3-bookworm-slim@sha256:[0-9a-f]{64} AS runtime$/m)
  assert.match(dockerfile, /^USER node$/m)
  assert.match(dockerfile, /^VOLUME \["\/data"\]$/m)
  assert.match(dockerfile, /^EXPOSE 7333$/m)
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m)
  assert.match(dockerfile, /^HEALTHCHECK --interval=30s/m)
  assert.match(dockerfile, /CMD \["\/usr\/local\/bin\/ctrl-healthcheck\.sh"\]/)
  assert.match(dockerfile, /^ENTRYPOINT \["\/usr\/bin\/tini", "--", "\/usr\/local\/bin\/ctrl-entrypoint\.sh"\]$/m)
  assert.match(dockerfile, /CTRL_DATA_DIR=\/data/)
  assert.match(dockerfile, /CTRL_BIND_HOST=0\.0\.0\.0/)
  assert.doesNotMatch(dockerfile, /^COPY \. /m)
})

test("ghcr workflow publishes multi-arch images with package write permission", () => {
  const workflow = source(".github/workflows/ghcr.yml")
  assert.match(workflow, /packages: write/)
  assert.match(workflow, /contents: read/)
  assert.match(workflow, /images: ghcr\.io\/zzjcool\/ctrl/)
  assert.match(workflow, /platforms: linux\/amd64,linux\/arm64/)
  assert.match(workflow, /registry: ghcr\.io/)
  assert.match(workflow, /username: \$\{\{ github\.actor \}\}/)
  assert.match(workflow, /secrets\.GITHUB_TOKEN/)
  assert.match(workflow, /CTRL_BUILD_SHA=\$\{\{ github\.sha \}\}/)
  assert.match(workflow, /visibility=public/)
})

test("compose example pulls the published image and mounts a single data volume", () => {
  const compose = source("docker-compose.yml")
  assert.match(compose, /image: ghcr\.io\/zzjcool\/ctrl:latest/)
  assert.match(compose, /- "7333:7333"/)
  assert.match(compose, /ctrl-data:\/data/)
  assert.match(compose, /stop_grace_period: 30s/)
})

test("container entrypoint and healthcheck scripts are valid and entrypoint defaults to serve", () => {
  for (const file of ["docker/entrypoint.sh", "docker/healthcheck.sh"]) {
    const result = spawnSync("sh", ["-n", path.join(repoRoot, file)], { encoding: "utf8" })
    assert.equal(result.status, 0, `${file}: ${result.stderr}`)
  }
  const entrypoint = source("docker/entrypoint.sh")
  assert.match(entrypoint, /^#!\/bin\/sh$/m)
  assert.match(entrypoint, /export CTRL_DATA_DIR="\$\{CTRL_DATA_DIR:-\/data\}"/)
  assert.match(entrypoint, /data migrate/)
  assert.match(entrypoint, /exec node "\$CLI"/)
  const mode = statSync(path.join(repoRoot, "docker/entrypoint.sh")).mode
  assert.notEqual(mode & 0o111, 0)
})

test("build stamp falls back to CTRL_BUILD_SHA and SOURCE_DATE_EPOCH without git", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-container-stamp-"))
  try {
    const out = path.join(dir, "dist")
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CTRL_BUILD_OUTDIR: out,
      CTRL_BUILD_SHA: "abcdef1234567890",
      SOURCE_DATE_EPOCH: "1700000000",
    }
    const first = spawnSync(process.execPath, [path.join(repoRoot, "scripts/build-stamp.mjs")], {
      cwd: dir,
      env,
      encoding: "utf8",
    })
    assert.equal(first.status, 0, first.stderr)
    const stamp = JSON.parse(readFileSync(path.join(out, "build-stamp.json"), "utf8")) as { sha: string; builtAt: string }
    assert.equal(stamp.sha, "abcdef1234567890")
    assert.equal(stamp.builtAt, "2023-11-14T22:13:20.000Z")

    const out2 = path.join(dir, "dist2")
    const env2: NodeJS.ProcessEnv = { ...process.env, CTRL_BUILD_OUTDIR: out2 }
    delete env2.CTRL_BUILD_SHA
    delete env2.SOURCE_DATE_EPOCH
    const second = spawnSync(process.execPath, [path.join(repoRoot, "scripts/build-stamp.mjs")], {
      cwd: dir,
      env: env2,
      encoding: "utf8",
    })
    assert.equal(second.status, 0, second.stderr)
    assert.equal(existsSync(path.join(out2, "build-stamp.json")), false)
  } finally {
    rmTreeSync(dir)
  }
})
