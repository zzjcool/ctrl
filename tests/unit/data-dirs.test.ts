import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  DATA_DIR_ENV,
  LAYOUT_MARKER,
  LAYOUT_VERSION,
  LEGACY_HOME_ENV,
  LEGACY_ROOT_ENV,
  ensureDataLayoutDirs,
  focusDaemonLogPath,
  mediaThumbsDirForAgent,
  resolveDataDir,
  resolveDataLayout,
  resolveTmpDir,
} from "../../src/shared/data-dirs.ts"
import { inspectDataLayout } from "../../src/server/data-layout.ts"
import { readToken, writeAuthToken } from "../../src/cli/http.ts"
import { USAGE, UsageError, parseArgs, runCommand } from "../../src/cli/index.ts"
import { rmTreeSync } from "../support/scratch.ts"

const scratch: string[] = []

function freshDir(prefix = "ctrl-data-dirs-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function cleanup(): void {
  for (const dir of scratch.splice(0)) rmTreeSync(dir)
}

test("data root precedence is flag, CTRL_DATA_DIR, CTRL_ROOT, CTRL_HOME, then ~/.ctrl", () => {
  const home = freshDir()
  try {
    assert.deepEqual(resolveDataDir({ root: "/flag/root", env: { [DATA_DIR_ENV]: "/data", [LEGACY_ROOT_ENV]: "/root", [LEGACY_HOME_ENV]: "/home" }, home }), {
      root: "/flag/root",
      source: "flag",
    })
    assert.deepEqual(resolveDataDir({ env: { [DATA_DIR_ENV]: "/data", [LEGACY_ROOT_ENV]: "/root", [LEGACY_HOME_ENV]: "/home" }, home }), {
      root: "/data",
      source: DATA_DIR_ENV,
    })
    assert.deepEqual(resolveDataDir({ env: { [LEGACY_ROOT_ENV]: "/root", [LEGACY_HOME_ENV]: "/home" }, home }), {
      root: "/root",
      source: LEGACY_ROOT_ENV,
    })
    assert.deepEqual(resolveDataDir({ env: { [LEGACY_HOME_ENV]: "/legacy-home" }, home }), {
      root: "/legacy-home",
      source: LEGACY_HOME_ENV,
    })
    assert.deepEqual(resolveDataDir({ env: {}, home }), { root: path.join(home, ".ctrl"), source: "default" })
    assert.equal(resolveDataDir({ root: "   ", env: { [DATA_DIR_ENV]: "  " }, home }).root, path.join(home, ".ctrl"))
  } finally {
    cleanup()
  }
})

test("data root accepts relative paths and ~ expansion", () => {
  const home = freshDir()
  const cwd = freshDir()
  try {
    assert.equal(resolveDataDir({ env: { [DATA_DIR_ENV]: "data-root" }, home, cwd }).root, path.join(cwd, "data-root"))
    assert.equal(resolveDataDir({ env: { [DATA_DIR_ENV]: "~/ctrl-data" }, home, cwd }).root, path.join(home, "ctrl-data"))
    assert.equal(resolveDataDir({ env: { [DATA_DIR_ENV]: "~" }, home, cwd }).root, home)
    assert.equal(resolveDataDir({ env: { [DATA_DIR_ENV]: "/abs/../data" }, home, cwd }).root, "/data")
  } finally {
    cleanup()
  }
})

test("layout derives subdirectories and honors cache, log and tmp overrides", () => {
  const home = freshDir()
  const cwd = freshDir()
  try {
    const root = path.join(home, "root")
    const layout = resolveDataLayout({ root, env: { TMPDIR: "/tmp/ignored" }, home, cwd })
    assert.equal(layout.agentsDir, path.join(root, "agents"))
    assert.equal(layout.configFile, path.join(root, "config.json"))
    assert.equal(layout.providersFile, path.join(root, "providers.json"))
    assert.equal(layout.authTokenFile, path.join(root, "auth-token"))
    assert.equal(layout.piAgentDir, path.join(root, "pi-agent"))
    assert.equal(layout.secretsDir, path.join(root, "secrets"))
    assert.equal(layout.capabilitiesDir, path.join(root, "capabilities"))
    assert.equal(layout.backupsDir, path.join(root, "backups"))
    assert.equal(layout.previewDir, path.join(root, "preview"))
    assert.equal(layout.trashDir, path.join(root, "trash"))
    assert.equal(layout.cacheDir, path.join(root, "cache"))
    assert.equal(layout.logsDir, path.join(root, "logs"))
    assert.equal(layout.tmpDir, "/tmp/ignored")
    assert.equal(layout.markerFile, path.join(root, LAYOUT_MARKER))

    const overridden = resolveDataLayout({
      root,
      env: { CTRL_CACHE_DIR: "~/cache-x", CTRL_LOG_DIR: "/var/log/ctrl-x", CTRL_TMP_DIR: "tmp-x" },
      home,
      cwd,
    })
    assert.equal(overridden.cacheDir, path.join(home, "cache-x"))
    assert.equal(overridden.logsDir, "/var/log/ctrl-x")
    assert.equal(overridden.tmpDir, path.join(cwd, "tmp-x"))
    assert.equal(resolveTmpDir({ CTRL_TMP_DIR: "/custom/tmp" }), "/custom/tmp")
  } finally {
    cleanup()
  }
})

test("layout directories are created and tightened to private permissions", () => {
  const home = freshDir()
  try {
    const root = path.join(home, "new-root")
    const layout = resolveDataLayout({ root, env: {} })
    ensureDataLayoutDirs(layout)
    for (const dir of [layout.root, layout.agentsDir, layout.cacheDir, layout.logsDir]) {
      assert.equal(existsSync(dir), true, dir)
      assert.equal(statSync(dir).mode & 0o777, 0o700, dir)
    }
    chmodSync(layout.cacheDir, 0o755)
    assert.equal(statSync(layout.cacheDir).mode & 0o777, 0o755)
    ensureDataLayoutDirs(layout)
    assert.equal(statSync(layout.cacheDir).mode & 0o777, 0o700)
    const existing = path.join(home, "existing-root")
    mkdirSync(existing, { mode: 0o755 })
    ensureDataLayoutDirs(resolveDataLayout({ root: existing, env: {} }))
    assert.equal(statSync(existing).mode & 0o777, 0o700)
  } finally {
    cleanup()
  }
})

test("agent cache and daemon log paths stay under the data root and support env overrides", () => {
  const home = freshDir()
  try {
    const root = path.join(home, "data")
    const agentHome = path.join(root, "agents", "main")
    assert.equal(mediaThumbsDirForAgent(agentHome, {}, home), path.join(root, "cache", "media-thumbs", "main"))
    assert.equal(focusDaemonLogPath(agentHome, {}, home), path.join(root, "logs", "main-focus-daemon.log"))
    assert.equal(
      mediaThumbsDirForAgent(agentHome, { CTRL_CACHE_DIR: "/var/cache/ctrl" }, home),
      path.join("/var/cache/ctrl", "media-thumbs", "main"),
    )
    assert.equal(
      focusDaemonLogPath(agentHome, { CTRL_LOG_DIR: "/var/log/ctrl" }, home),
      path.join("/var/log/ctrl", "main-focus-daemon.log"),
    )
    const isolated = path.join(home, "custom-agent")
    assert.equal(mediaThumbsDirForAgent(isolated, {}, home), path.join(isolated, "media-thumbs"))
    assert.equal(focusDaemonLogPath(isolated, {}, home), path.join(isolated, "focus-daemon.log"))
  } finally {
    cleanup()
  }
})

test("the CLI token path follows the resolved data root", () => {
  const home = freshDir()
  try {
    const dataRoot = path.join(home, "volume")
    const written = writeAuthToken("test-token-value", home, { [DATA_DIR_ENV]: dataRoot })
    assert.equal(written, path.join(dataRoot, "auth-token"))
    assert.equal(readFileSync(written, "utf8"), "test-token-value\n")
    assert.equal(statSync(written).mode & 0o777, 0o600)
    assert.equal(readToken({ [DATA_DIR_ENV]: dataRoot }, home), "test-token-value")
    assert.equal(readToken({ [LEGACY_ROOT_ENV]: dataRoot }, home), "test-token-value")
    assert.equal(readToken({}, home), undefined)
    const legacy = path.join(home, ".ctrl")
    mkdirSync(legacy, { recursive: true })
    writeFileSync(path.join(legacy, "token"), "legacy-token\n")
    assert.equal(readToken({}, home), "legacy-token")
  } finally {
    cleanup()
  }
})

test("inspectDataLayout classifies entries, reports legacy files and warns about an empty custom root", () => {
  const home = freshDir()
  try {
    const defaultRoot = path.join(home, ".ctrl")
    const main = path.join(defaultRoot, "agents", "main")
    mkdirSync(path.join(main, "media-thumbs"), { recursive: true })
    writeFileSync(path.join(main, "focus-daemon.log"), "log\n")
    const defaultInspection = inspectDataLayout({ env: {}, home })
    assert.equal(defaultInspection.layout.root, defaultRoot)
    assert.deepEqual(defaultInspection.agents, ["main"])
    assert.deepEqual(defaultInspection.legacy, { thumbs: ["main"], logs: ["main"] })
    const cache = defaultInspection.entries.find((entry) => entry.key === "cache")
    assert.equal(cache?.kind, "cache")
    const tmp = defaultInspection.entries.find((entry) => entry.key === "tmp")
    assert.equal(tmp?.kind, "ephemeral")
    const custom = path.join(home, "volume")
    const customInspection = inspectDataLayout({ root: custom, env: {}, home })
    assert.match(customInspection.hint ?? "", /legacy data exists/u)
    assert.deepEqual(customInspection.agents, [])
  } finally {
    cleanup()
  }
})

test("ctrl data commands parse, advertise usage and render status", async () => {
  const home = freshDir()
  try {
    assert.equal(parseArgs(["data", "status"]).mode, "data-status")
    assert.equal(parseArgs(["data", "migrate"]).mode, "data-migrate")
    assert.equal(parseArgs(["data", "migrate", "--dry-run"]).dryRun, true)
    assert.ok(USAGE.includes("ctrl data status"))
    assert.ok(USAGE.includes("ctrl data migrate"))
    assert.throws(
      () => parseArgs(["status", "--dry-run"]),
      (error: unknown) => error instanceof UsageError && /--dry-run is only for ctrl data migrate/u.test(error.message),
    )
    const root = path.join(home, "data-root")
    const out: string[] = []
    const code = await runCommand(parseArgs(["data", "status", "--json", "--root", root]), {
      env: {},
      out: (line) => out.push(line),
      err: () => {},
    })
    assert.equal(code, 0)
    const payload = JSON.parse(out.join("\n")) as { root: string; paths: { cache: string; tmp: string }; advice: string[] }
    assert.equal(payload.root, root)
    assert.equal(payload.paths.cache, path.join(root, "cache"))
    assert.ok(payload.paths.tmp.length > 0)
    assert.ok(payload.advice.some((line) => line.startsWith("mount:")))
    const marker = inspectDataLayout({ root, env: {}, home })
    assert.equal(marker.marker.exists, false)
    assert.equal(existsSync(path.join(root, LAYOUT_MARKER)), false)
    assert.equal(LAYOUT_VERSION, 1)
  } finally {
    cleanup()
  }
})
