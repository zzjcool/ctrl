import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { mkdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isNewerVersion, parseVersion } from "./version.ts"
import { errorMessage } from "../shared/strings.ts"

const DEFAULT_REPO = "zzjcool/ctrl"
export const UPDATE_API_PATH = "/api/update"
export const SERVICE_RESTART_ENV = "CTRL_SERVICE_RESTART"

const CHECK_TIMEOUT_MS = 8_000
const DOWNLOAD_TIMEOUT_MS = 120_000

export const UPDATE_CACHE_TTL_MS = 5 * 60_000

export const UPDATE_ERROR_CACHE_TTL_MS = 30_000

const UPDATE_CACHE_MAX = 64

export class UpdateError extends Error {
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = "UpdateError"
    this.status = status
  }
}

interface ReleaseAsset {
  name: string
  browser_download_url: string
  size?: number
}

export interface GithubRelease {
  tag_name?: string
  html_url?: string
  body?: string | null
  assets?: ReleaseAsset[]
}

export interface UpdateStatus {
  current: string
  latest: string | null
  updateAvailable: boolean
  installed: boolean
  repo: string
  url: string | null
  notes: string
  error?: string
}

interface CachedUpdate {
  status: UpdateStatus
  expiresAt: number
}

interface PendingUpdate {
  id: number
  promise: Promise<UpdateStatus>
}

const updateCache = new Map<string, CachedUpdate>()

const updatePending = new Map<string, PendingUpdate>()

const updateFetchIds = new WeakMap<typeof fetch, number>()

let nextUpdateFetchId = 1

let pendingUpdateId = 0

let updateCacheEpoch = 0

interface UpdateApplyResult {
  from: string
  to: string
  restarted: boolean
  home: string
}

interface ReleaseLayout {
  root: string
  installed: boolean
  home: string
  version: string
}

function releaseRepo(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CTRL_RELEASE_REPO?.trim()
  if (raw === undefined || raw === "") return DEFAULT_REPO
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    throw new UpdateError(`invalid CTRL_RELEASE_REPO: ${raw}`)
  }
  return raw
}

function installHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CTRL_HOME?.trim()
  if (raw !== undefined && raw !== "") return expandHome(raw)
  return path.join(homedir(), ".ctrl")
}

function versionsDir(home: string): string {
  return path.join(home, "versions")
}

function currentLink(home: string): string {
  return path.join(home, "current")
}

export async function readInstalledLayout(env: NodeJS.ProcessEnv = process.env): Promise<ReleaseLayout> {
  const root = await packageRoot()
  const home = installHome(env)
  const version = await readPackageVersion(root)
  let installed = false
  try {
    const link = await readlink(currentLink(home))
    const target = path.resolve(path.dirname(currentLink(home)), link)
    installed = path.resolve(root) === target
  } catch {
    installed = false
  }
  return { root, installed, home, version }
}

export function selectReleaseAsset(assets: readonly ReleaseAsset[], version: string): ReleaseAsset | undefined {
  const names = [`ctrl-${version}.tar.gz`, `ctrl-v${version}.tar.gz`]
  return assets.find((asset) => names.includes(asset.name))
}

export function checksumFor(name: string, checksums: string): string | undefined {
  for (const line of checksums.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(\S+)\s*$/.exec(line.trim())
    if (match !== null && match[2] === name) return match[1]?.toLowerCase()
  }
  return undefined
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function statusFromRelease(current: string, installed: boolean, repo: string, release: GithubRelease | null, error?: string): UpdateStatus {
  const latest = release === null ? null : (parseVersion(release.tag_name ?? "")?.join(".") ?? null)
  return {
    current,
    latest,
    updateAvailable: latest !== null && isNewerVersion(latest, current),
    installed,
    repo,
    url: release?.html_url ?? null,
    notes: typeof release?.body === "string" ? release.body.slice(0, 2_000) : "",
    ...(error !== undefined ? { error } : {}),
  }
}

export async function checkForUpdate(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<UpdateStatus> {
  const layout = await readInstalledLayout(env)
  const repo = releaseRepo(env)
  const key = updateCacheKey(env, fetchImpl, repo, layout)
  const cached = updateCache.get(key)
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) return { ...cached.status }
    updateCache.delete(key)
  }
  const pending = updatePending.get(key)
  if (pending !== undefined) return { ...(await pending.promise) }
  const epoch = updateCacheEpoch
  const id = ++pendingUpdateId
  const promise = (async (): Promise<UpdateStatus> => {
    try {
      const status = await loadUpdateStatus(env, repo, layout, fetchImpl)
      if (epoch === updateCacheEpoch) {
        storeCachedUpdate(key, status, status.error === undefined ? UPDATE_CACHE_TTL_MS : UPDATE_ERROR_CACHE_TTL_MS)
      }
      return status
    } finally {
      if (updatePending.get(key)?.id === id) updatePending.delete(key)
    }
  })()
  updatePending.set(key, { id, promise })
  return { ...(await promise) }
}

async function loadUpdateStatus(
  env: NodeJS.ProcessEnv,
  repo: string,
  layout: ReleaseLayout,
  fetchImpl: typeof fetch,
): Promise<UpdateStatus> {
  try {
    const release = await fetchLatestRelease(repo, env, fetchImpl)
    return statusFromRelease(layout.version, layout.installed, repo, release)
  } catch (error) {
    const message = errorMessage(error)
    return statusFromRelease(layout.version, layout.installed, repo, null, message)
  }
}

function updateCacheKey(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  repo: string,
  layout: ReleaseLayout,
): string {
  const fetchId = fetchIdentity(fetchImpl)
  const githubToken = env.GITHUB_TOKEN?.trim() || ""
  const ghToken = env.GH_TOKEN?.trim() || ""
  const parts = [String(fetchId), repo, layout.home, layout.version, layout.installed ? "1" : "0", githubToken, ghToken]
  return parts.join("\u0000")
}

function fetchIdentity(fetchImpl: typeof fetch): number {
  const known = updateFetchIds.get(fetchImpl)
  if (known !== undefined) return known
  const id = nextUpdateFetchId
  nextUpdateFetchId += 1
  updateFetchIds.set(fetchImpl, id)
  return id
}

function storeCachedUpdate(key: string, status: UpdateStatus, ttlMs: number): void {
  updateCache.delete(key)
  while (updateCache.size >= UPDATE_CACHE_MAX) {
    const oldest = updateCache.keys().next()
    if (oldest.done === true) break
    updateCache.delete(oldest.value)
  }
  updateCache.set(key, { status: { ...status }, expiresAt: Date.now() + ttlMs })
}

export function invalidateUpdateCache(): void {
  updateCacheEpoch += 1
  updateCache.clear()
  updatePending.clear()
}

export function __resetUpdateCacheForTests(): void {
  invalidateUpdateCache()
}

export function __expireUpdateCacheForTests(): void {
  for (const [key, entry] of updateCache) {
    updateCache.set(key, { ...entry, expiresAt: 0 })
  }
}

export async function applyUpdate(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<UpdateApplyResult> {
  const layout = await readInstalledLayout(env)
  if (!layout.installed) {
    throw new UpdateError("this checkout is not an installed release; updates only run from ~/.ctrl/current", 409)
  }
  const repo = releaseRepo(env)
  const release = await fetchLatestRelease(repo, env, fetchImpl)
  const latest = parseVersion(release.tag_name ?? "")?.join(".")
  if (latest === undefined) throw new UpdateError("latest release has no semver tag", 502)
  if (!isNewerVersion(latest, layout.version)) {
    throw new UpdateError(`already on ${layout.version}`, 409)
  }
  const asset = selectReleaseAsset(release.assets ?? [], latest)
  if (asset === undefined) throw new UpdateError(`release v${latest} has no ctrl-${latest}.tar.gz asset`, 502)
  const archive = await downloadBytes(asset.browser_download_url, env, fetchImpl)
  const checksums = await downloadText(checksumUrl(release, asset.name), env, fetchImpl)
  const expected = checksumFor(asset.name, checksums)
  if (expected === undefined) throw new UpdateError(`checksums.txt has no entry for ${asset.name}`, 502)
  const actual = sha256(archive)
  if (actual !== expected) throw new UpdateError(`checksum mismatch for ${asset.name}`, 502)

  const home = layout.home
  const destination = path.join(versionsDir(home), latest)
  const staging = path.join(versionsDir(home), `.${latest}.partial`)
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  await extractArchive(archive, staging)
  const unpacked = await findUnpackedRoot(staging)
  await rm(destination, { recursive: true, force: true })
  await mkdir(path.dirname(destination), { recursive: true })
  await rename(unpacked, destination)
  await rm(staging, { recursive: true, force: true })
  await runNpmCi(destination, env)
  await switchCurrent(home, destination)
  invalidateUpdateCache()
  const restarted = await restartService(env)
  return { from: layout.version, to: latest, restarted, home }
}

async function fetchLatestRelease(repo: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<GithubRelease> {
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: githubHeaders(env),
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  })
  if (response.status === 404) throw new UpdateError("no published release yet", 404)
  if (!response.ok) throw new UpdateError(`github releases answered ${response.status}`, 502)
  const body = (await response.json()) as GithubRelease
  if (typeof body.tag_name !== "string") throw new UpdateError("github release has no tag", 502)
  return body
}

function checksumUrl(release: GithubRelease, assetName: string): string {
  const asset = (release.assets ?? []).find((item) => item.name === "checksums.txt")
  if (asset !== undefined) return asset.browser_download_url
  const sample = (release.assets ?? []).find((item) => item.name === assetName)
  if (sample === undefined) throw new UpdateError("release has no checksums.txt", 502)
  return sample.browser_download_url.replace(/\/[^/]+$/, "/checksums.txt")
}

function githubHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "ctrl-update",
    "x-github-api-version": "2022-11-28",
  }
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim()
  if (token !== undefined && token !== "") headers.authorization = `Bearer ${token}`
  return headers
}

async function downloadBytes(url: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<Buffer> {
  const response = await fetchImpl(url, {
    headers: githubHeaders(env),
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  })
  if (!response.ok) throw new UpdateError(`download failed (${response.status})`, 502)
  return Buffer.from(await response.arrayBuffer())
}

async function downloadText(url: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<string> {
  return (await downloadBytes(url, env, fetchImpl)).toString("utf8")
}

async function extractArchive(archive: Buffer, destination: string): Promise<void> {
  const packed = path.join(destination, "release.tar.gz")
  await writeFile(packed, archive)
  await run("tar", ["-xzf", packed, "-C", destination])
  await rm(packed, { force: true })
}

async function findUnpackedRoot(staging: string): Promise<string> {
  const { readdir } = await import("node:fs/promises")
  const entries = await readdir(staging, { withFileTypes: true })
  const dirs = entries.filter((entry) => entry.isDirectory())
  const only = dirs[0]
  if (dirs.length === 1 && only !== undefined) return path.join(staging, only.name)
  return staging
}

async function runNpmCi(destination: string, env: NodeJS.ProcessEnv): Promise<void> {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm"
  await run(npm, ["ci", "--omit=dev"], { cwd: destination, env })
}

async function switchCurrent(home: string, destination: string): Promise<void> {
  const link = currentLink(home)
  const next = `${link}.next`
  await rm(next, { force: true })
  await symlink(destination, next)
  await rename(next, link)
}

interface RestartDeps {
  platform?: NodeJS.Platform
  runResult?: (command: string, args: string[]) => Promise<number>
}

export async function restartService(env: NodeJS.ProcessEnv = process.env, deps: RestartDeps = {}): Promise<boolean> {
  const run = deps.runResult ?? runResult
  const platform = deps.platform ?? process.platform
  const override = env[SERVICE_RESTART_ENV]?.trim()
  if (override !== undefined && override !== "") {
    const code = platform === "win32" ? await run("cmd", ["/c", override]) : await run("sh", ["-c", override])
    return code === 0
  }
  if (platform === "darwin") {
    const label = `gui/${process.getuid?.() ?? ""}/dev.ctrl.serve`
    return (await run("launchctl", ["kickstart", "-k", label])) === 0
  }
  if (platform === "linux") {
    return (await run("systemctl", ["--user", "restart", "ctrl.service"])) === 0
  }
  return false
}

async function packageRoot(): Promise<string> {
  return path.resolve(fileURLToPath(new URL("../..", import.meta.url)))
}

async function readPackageVersion(root: string): Promise<string> {
  try {
    const parsed = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : "unknown"
  } catch {
    return "unknown"
  }
}

function expandHome(value: string): string {
  if (value === "~") return homedir()
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2))
  return value
}

function run(command: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] })
    let stderr = ""
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new UpdateError(`${command} ${args.join(" ")} failed (${code ?? "signal"}): ${stderr.trim().slice(0, 500)}`))
    })
  })
}

function runResult(command: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore" })
    child.on("error", () => resolve(1))
    child.on("close", (code) => resolve(code ?? 1))
  })
}
