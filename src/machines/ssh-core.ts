import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import net from "node:net"
import path from "node:path"
import type { Machine, MachineErrorCode } from "../shared/machine-types.ts"
import { knownHostsAlias, knownHostsFile } from "./secrets.ts"
import { encryptedPrivateKey, looksLikePrivateKey } from "./ssh-config.ts"
import { runTool } from "./ssh-tool.ts"

export const SSH_CONNECT_TIMEOUT_SEC = 15
export const MAX_PRIVATE_KEY_BYTES = 128 * 1024

export interface MachineFailure extends Error {
  code: MachineErrorCode
}

export function machineFailure(code: MachineErrorCode, message: string): MachineFailure {
  const error = new Error(`${code}: ${message}`) as MachineFailure
  error.name = "MachineFailure"
  error.code = code
  return error
}

export function isMachineFailure(error: unknown): error is MachineFailure {
  return error instanceof Error && error.name === "MachineFailure" && typeof (error as MachineFailure).code === "string"
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function base64Text(value: string): string {
  return Buffer.from(value, "utf8").toString("base64")
}

export function knownHostsEntryName(machine: Pick<Machine, "id">): string {
  return knownHostsAlias(machine.id)
}

export interface HostKeyCandidate {
  algo: string
  key: string
  fingerprint: string
}

export function fingerprintOfKeyBlob(blobBase64: string): string {
  const digest = createHash("sha256").update(Buffer.from(blobBase64, "base64")).digest("base64")
  return `SHA256:${digest.replace(/=+$/u, "")}`
}

export const KEY_TYPE_RANK = new Map<string, number>([
  ["ssh-ed25519", 0],
  ["ecdsa-sha2-nistp256", 1],
  ["ecdsa-sha2-nistp384", 2],
  ["ecdsa-sha2-nistp521", 3],
  ["ssh-rsa", 4],
])

export function tcpReach(host: string, port: number, timeoutMs = 5_000): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const started = Date.now()
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean, error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ ok, latencyMs: Math.max(0, Date.now() - started), ...(error === undefined ? {} : { error }) })
    }
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => finish(false, "connect timeout"), timeoutMs)
    timer.unref?.()
    socket.once("connect", () => finish(true))
    socket.once("error", (error) => finish(false, error.message))
  })
}

export function validateSshPrivateKey(privateKey: string): string | undefined {
  if (typeof privateKey !== "string" || privateKey.trim() === "") return "private key credential is empty; re-import the private key"
  if (Buffer.byteLength(privateKey, "utf8") > MAX_PRIVATE_KEY_BYTES) return "private key is too large; import a private key within 128 KiB"
  if (!looksLikePrivateKey(privateKey)) return "private key is not a valid OpenSSH or PEM private key; re-import a valid unencrypted private key"
  if (encryptedPrivateKey(privateKey)) return "encrypted private keys are not supported; decrypt the key or use ssh-agent"
  return undefined
}

export function isAuthFailureCode(code: MachineErrorCode | undefined): boolean {
  return code === "AUTH_FAILED" || code === "AUTH_AGENT_UNAVAILABLE" || code === "AUTH_KEY_INVALID" || code === "AUTH_LOCAL_UNAVAILABLE"
}

export async function scanHostKeys(host: string, port: number, timeoutMs = 8_000): Promise<HostKeyCandidate[]> {
  const result = await runTool(
    "ssh-keyscan",
    ["-T", "5", "-p", String(port), "-t", "ed25519,ecdsa,rsa", host],
    timeoutMs,
  )
  if (result.timedOut) throw machineFailure("MACHINE_OFFLINE", `host key scan timed out for ${host}:${port}`)
  const text = result.stdout.toString("utf8")
  const byKey = new Map<string, HostKeyCandidate>()
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const parts = trimmed.split(/\s+/u)
    if (parts.length < 3) continue
    const algo = parts[1] as string
    const key = parts[2] as string
    if (!KEY_TYPE_RANK.has(algo)) continue
    if (!/^[A-Za-z0-9+/=]+$/u.test(key)) continue
    try {
      const fingerprint = fingerprintOfKeyBlob(key)
      byKey.set(`${algo}:${key}`, { algo, key, fingerprint })
    } catch {
      continue
    }
  }
  const candidates = [...byKey.values()]
  candidates.sort((left, right) => (KEY_TYPE_RANK.get(left.algo) ?? 99) - (KEY_TYPE_RANK.get(right.algo) ?? 99))
  if (candidates.length === 0) {
    const detail = result.stderr.toString("utf8").trim() || `ssh-keyscan exited with ${String(result.code)}`
    throw machineFailure("MACHINE_OFFLINE", `could not read host key for ${host}:${port}: ${detail}`)
  }
  return candidates
}

export interface PinnedHostKey {
  name: string
  algo: string
  key: string
  fingerprint: string
}

export function readPinnedHostKey(ctrlRoot: string, machine: Pick<Machine, "id" | "port">): PinnedHostKey | undefined {
  let text: string
  try {
    text = readFileSync(knownHostsFile(ctrlRoot), "utf8")
  } catch {
    return undefined
  }
  const alias = knownHostsAlias(machine.id)
  const entryName = knownHostsEntryName(machine)
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const parts = trimmed.split(/\s+/u)
    if (parts.length < 3) continue
    const name = parts[0] as string
    if (name !== entryName && name !== alias) continue
    const algo = parts[1] as string
    const key = parts[2] as string
    return { name, algo, key, fingerprint: fingerprintOfKeyBlob(key) }
  }
  return undefined
}

export function formatKnownHostsLine(machine: Pick<Machine, "id">, candidate: { algo: string; key: string }): string {
  return `${knownHostsEntryName(machine)} ${candidate.algo} ${candidate.key}\n`
}

export interface WriteKnownHostResult {
  previous?: PinnedHostKey
  line: string
}

export function writeKnownHostsEntry(
  ctrlRoot: string,
  machine: Pick<Machine, "id">,
  candidate: { algo: string; key: string },
): WriteKnownHostResult {
  const file = knownHostsFile(ctrlRoot)
  const alias = knownHostsAlias(machine.id)
  const entryName = knownHostsEntryName(machine)
  let existing = ""
  try {
    existing = readFileSync(file, "utf8")
  } catch {
    existing = ""
  }
  const previous = readPinnedHostKey(ctrlRoot, machine)
  const kept = existing
    .split(/\r?\n/u)
    .filter((line) => {
      const trimmed = line.trim()
      if (trimmed === "" || trimmed.startsWith("#")) return false
      const parts = trimmed.split(/\s+/u)
      if (parts.length < 3) return false
      return parts[0] !== entryName && parts[0] !== alias
    })
  const line = formatKnownHostsLine(machine, candidate).trimEnd()
  const next = [...kept, line, ""].join("\n")
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  writeFileSync(file, next, { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch {}
  return { previous, line }
}

export function ensureKnownHostsDir(ctrlRoot: string): void {
  const dir = path.dirname(knownHostsFile(ctrlRoot))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
}
