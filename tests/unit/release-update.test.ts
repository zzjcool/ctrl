import assert from "node:assert/strict"
import { mkdtemp, readlink, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { compareVersions, isNewerVersion, parseVersion } from "../../src/release/version.ts"
import {
  checksumFor,
  readInstalledLayout,
  restartService,
  selectReleaseAsset,
  sha256,
  statusFromRelease,
  type GithubRelease,
} from "../../src/release/update.ts"

test("parseVersion accepts a tag or a bare triple and rejects the rest", () => {
  assert.deepEqual(parseVersion("v0.1.0"), [0, 1, 0])
  assert.deepEqual(parseVersion("0.1.0"), [0, 1, 0])
  assert.equal(parseVersion("0.1"), undefined)
  assert.equal(parseVersion("v0.1.0-beta"), undefined)
})

test("isNewerVersion only moves forward on semver", () => {
  assert.equal(compareVersions("0.2.0", "0.1.9"), 1)
  assert.equal(isNewerVersion("0.1.0", "0.1.0"), false)
  assert.equal(isNewerVersion("0.0.9", "0.1.0"), false)
  assert.equal(isNewerVersion("1.0.0", "0.9.9"), true)
})

test("selectReleaseAsset prefers the versioned tarball", () => {
  const assets = [
    { name: "checksums.txt", browser_download_url: "https://example.test/checksums.txt" },
    { name: "ctrl-0.1.0.tar.gz", browser_download_url: "https://example.test/ctrl-0.1.0.tar.gz" },
  ]
  assert.equal(selectReleaseAsset(assets, "0.1.0")?.name, "ctrl-0.1.0.tar.gz")
  assert.equal(selectReleaseAsset(assets, "0.2.0"), undefined)
})

test("checksumFor reads a sha256 line for the named asset", () => {
  const text = "abc123  other.tar.gz\n" + "a".repeat(64) + "  ctrl-0.1.0.tar.gz\n"
  assert.equal(checksumFor("ctrl-0.1.0.tar.gz", text), "a".repeat(64))
  assert.equal(checksumFor("missing.tar.gz", text), undefined)
})

test("sha256 is a 64-char hex digest", () => {
  assert.equal(sha256(Buffer.from("ctrl")), sha256(Buffer.from("ctrl")))
  assert.match(sha256(Buffer.from("ctrl")), /^[a-f0-9]{64}$/)
})

test("statusFromRelease marks an update only when the tag is newer", () => {
  const release: GithubRelease = { tag_name: "v0.2.0", html_url: "https://example.test/v0.2.0", body: "notes" }
  const newer = statusFromRelease("0.1.0", true, "zzjcool/ctrl", release)
  assert.equal(newer.updateAvailable, true)
  assert.equal(newer.installed, true)
  assert.equal(newer.latest, "0.2.0")
  const same = statusFromRelease("0.2.0", false, "zzjcool/ctrl", release)
  assert.equal(same.updateAvailable, false)
  assert.equal(same.installed, false)
})

test("a current symlink pointing at this package root counts as installed", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-release-"))
  const root = path.resolve(new URL("../..", import.meta.url).pathname)
  await symlink(root, path.join(home, "current"))
  const layout = await readInstalledLayout({ CTRL_HOME: home })
  assert.equal(layout.installed, true)
  assert.equal(layout.version, "0.1.0")
  assert.equal(layout.home, home)
  assert.equal(await readlink(path.join(home, "current")), root)
  await rm(home, { recursive: true, force: true })
})

test("a checkout that is not ~/.ctrl/current is not installed", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-release-"))
  const layout = await readInstalledLayout({ CTRL_HOME: home })
  assert.equal(layout.installed, false)
  assert.equal(layout.version, "0.1.0")
  await rm(home, { recursive: true, force: true })
})

test("restartService runs CTRL_SERVICE_RESTART through the shell, so a non-systemd launcher can restart itself", async () => {
  const calls: string[][] = []
  const ok = await restartService(
    { CTRL_SERVICE_RESTART: "ctrl-serve respawn" },
    {
      platform: "linux",
      runResult: async (command, args) => {
        calls.push([command, ...args])
        return 0
      },
    },
  )
  assert.equal(ok, true)
  assert.deepEqual(calls, [["sh", "-c", "ctrl-serve respawn"]])
})

test("restartService reports false when the configured restart command fails, instead of claiming a restart", async () => {
  const ok = await restartService({ CTRL_SERVICE_RESTART: "exit 1" }, { platform: "linux", runResult: async () => 1 })
  assert.equal(ok, false)
})

test("restartService keeps the launchd/systemd path when no override is set, and gives up elsewhere", async () => {
  const calls: string[][] = []
  const deps = {
    runResult: async (command: string, args: string[]) => {
      calls.push([command, ...args])
      return 0
    },
  }
  assert.equal(await restartService({}, { ...deps, platform: "linux" }), true)
  assert.deepEqual(calls, [["systemctl", "--user", "restart", "ctrl.service"]])
  calls.length = 0
  assert.equal(await restartService({}, { ...deps, platform: "freebsd" }), false)
  assert.deepEqual(calls, [])
})
