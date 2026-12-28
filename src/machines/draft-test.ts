import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Machine, MachineHealth, MachineProxy } from "../shared/machine-types.ts"
import { LOCAL_SSH_AUTH_REF } from "../shared/machine-types.ts"
import { machineProxyPasswordRef, readMachineCredential } from "./secrets.ts"
import { MachineError, isRecord, rejectUnknown } from "./service-store.ts"
import { parseAuthInput, parseHost, parsePort, parseProxy, parseUsername } from "./service-parse.ts"
import {
  formatKnownHostsLine,
  isAuthFailureCode,
  isMachineFailure,
  machineFailure,
  probeSshMachine,
  readPinnedHostKey,
  resolveEffectiveProxy,
  resolveLocalSshHostname,
  scanHostKeys,
  scanHostKeysForMachine,
  tcpReach,
  type ConnectionTestSteps,
  type HostKeyCandidate,
  type PinnedHostKey,
  type SshProbeOutcome,
} from "./ssh.ts"
import { encryptedPrivateKey, importSshConfigIdentity, looksLikePrivateKey, SshConfigImportError } from "./ssh-config.ts"

const MAX_DRAFT_KEY_BYTES = 128 * 1024
const DRAFT_TCP_TIMEOUT_MS = 5_000
const DRAFT_PROBE_TIMEOUT_MS = 15_000

type DraftAuth = { kind: "agent" } | { kind: "local" } | { kind: "key"; privateKey: string; proxy?: MachineProxy } | { kind: "vault"; ref: string }
type DraftCredential = { ok: true; credential?: string } | { ok: false; code: "AUTH_KEY_INVALID"; detail: string }

interface DraftSpec {
  host: string
  port: number
  username: string
  auth: DraftAuth
  proxy?: MachineProxy
  proxyPassword?: string
  hostKeyFingerprint: string
}

export type DraftTestSteps = ConnectionTestSteps

export interface DraftTestOptions {
  ctrlRoot: string
  homeDir: string
  signal?: AbortSignal
}

type HostKeyEvaluation =
  | { ok: true; candidate: HostKeyCandidate; id: string }
  | { ok: false; result: Record<string, unknown> }

function validateDraftKey(privateKey: string): void {
  if (Buffer.byteLength(privateKey, "utf8") > MAX_DRAFT_KEY_BYTES) {
    throw new MachineError(400, "private key is too large", { code: "machines.error-ssh-config-identity-too-large" })
  }
  if (!looksLikePrivateKey(privateKey)) {
    throw new MachineError(400, "private key does not look like a private key", { code: "machines.error-ssh-config-identity-not-key" })
  }
  if (encryptedPrivateKey(privateKey)) {
    throw new MachineError(400, "encrypted private keys are not supported; decrypt the key first", { code: "machines.error-ssh-config-identity-encrypted" })
  }
}

function importDraftSshConfigKey(credentials: { homeDir: string; candidateId: string; identityFileIndex: number }): { privateKey: string; proxy?: MachineProxy } {
  const { homeDir, candidateId, identityFileIndex } = credentials
  try {
    const imported = importSshConfigIdentity({ homeDir, candidateId, identityFileIndex })
    validateDraftKey(imported.privateKey)
    return { privateKey: imported.privateKey, ...(imported.proxy === undefined ? {} : { proxy: imported.proxy }) }
  } catch (error) {
    if (error instanceof SshConfigImportError) {
      const code = `machines.error-${error.code.toLowerCase().replaceAll("_", "-")}`
      throw new MachineError(error.status, error.message, { code })
    }
    throw error
  }
}

function parseDraftSshConfigKey(raw: Record<string, unknown>, homeDir: string): { privateKey: string; proxy?: MachineProxy } {
  const candidateId = typeof raw.candidateId === "string" ? raw.candidateId.trim() : ""
  if (candidateId === "") throw new MachineError(400, "auth.candidateId is required for auth.type=ssh-config-key")
  const rawIndex = raw.identityFileIndex
  const identityFileIndex = rawIndex === undefined ? 0 : rawIndex
  if (typeof identityFileIndex !== "number" || !Number.isInteger(identityFileIndex) || identityFileIndex < 0) {
    throw new MachineError(400, "auth.identityFileIndex must be a non-negative integer")
  }
  return importDraftSshConfigKey({ homeDir, candidateId, identityFileIndex })
}

function resolveDraftAuth(raw: unknown, existing: Machine | undefined, options: DraftTestOptions): DraftAuth {
  if (raw === undefined) {
    if (existing !== undefined && existing.credentialRef === LOCAL_SSH_AUTH_REF) return { kind: "local" }
    if (existing === undefined || existing.credentialRef === undefined || existing.credentialRef === "") return { kind: "agent" }
    return { kind: "vault", ref: existing.credentialRef }
  }
  if (!isRecord(raw)) throw new MachineError(400, "auth must be an object")
  if (raw.type === "ssh-config-key") {
    const imported = parseDraftSshConfigKey(raw, options.homeDir)
    return { kind: "key", privateKey: imported.privateKey, ...(imported.proxy === undefined ? {} : { proxy: imported.proxy }) }
  }
  const parsed = parseAuthInput(raw, true) ?? { type: "agent" as const }
  if (parsed.type === "local") return { kind: "local" }
  if (parsed.type === "agent") return { kind: "agent" }
  if (parsed.type === "secret-ref") return { kind: "vault", ref: parsed.ref as string }
  const privateKey = parsed.privateKey as string
  validateDraftKey(privateKey)
  return { kind: "key", privateKey }
}

function parseDraftSpec(input: Record<string, unknown>, existing: Machine | undefined, options: DraftTestOptions): DraftSpec {
  const host = parseHost(input.host === undefined ? existing?.host ?? "" : input.host)
  const port = parsePort(input.port === undefined ? existing?.port ?? 22 : input.port)
  const username = parseUsername(input.username === undefined ? existing?.username ?? "" : input.username)
  const rawFingerprint = input.hostKeyFingerprint
  if (rawFingerprint !== undefined && (typeof rawFingerprint !== "string" || rawFingerprint.trim() === "")) {
    throw new MachineError(400, "hostKeyFingerprint must be a non-empty string")
  }
  const hostKeyFingerprint = typeof rawFingerprint === "string" ? rawFingerprint.trim() : ""
  const auth = resolveDraftAuth(input.auth, existing, options)
  let proxy: MachineProxy | undefined = existing?.proxy ?? (auth.kind === "key" ? auth.proxy : undefined)
  let proxyPassword = existing?.proxy?.type === "socks5"
    ? readMachineCredential(options.ctrlRoot, machineProxyPasswordRef(existing.id))
    : undefined
  if (input.proxy !== undefined) {
    const parsed = parseProxy(input.proxy)
    proxy = parsed.proxy
    if (proxy?.type !== "socks5") proxyPassword = undefined
    else if (parsed.password !== undefined) proxyPassword = parsed.password
    else if (existing?.proxy?.type !== "socks5") proxyPassword = undefined
  }
  if (proxyPassword === "") proxyPassword = undefined
  return {
    host,
    port,
    username,
    auth,
    ...(proxy === undefined ? {} : { proxy }),
    ...(proxyPassword === undefined ? {} : { proxyPassword }),
    hostKeyFingerprint,
  }
}

function baseSteps(): DraftTestSteps {
  return {
    reach: { ok: false },
    hostKey: { ok: false, state: "error" },
    auth: { ok: false, skipped: true },
    probe: { ok: false, skipped: true },
  }
}

function cancelledResult(steps: DraftTestSteps): Record<string, unknown> {
  steps.hostKey = { ok: false, state: "error", error: "CANCELLED: operation aborted" }
  return { ok: false, state: "offline", needsTrust: false, errorCode: "CANCELLED", error: "CANCELLED: operation aborted", steps }
}

function withHostKeyMeta(result: Record<string, unknown>, steps: DraftTestSteps): Record<string, unknown> {
  const hostKey = steps.hostKey
  return {
    ...result,
    ...(hostKey.fingerprint === undefined ? {} : { fingerprint: hostKey.fingerprint, algo: hostKey.algo }),
    ...(hostKey.pinnedFingerprint === undefined ? {} : { pinnedFingerprint: hostKey.pinnedFingerprint }),
  }
}

function blockedHostKeyResult(
  steps: DraftTestSteps,
  current: HostKeyCandidate,
  pinnedFingerprint: string,
  message: string,
): Record<string, unknown> {
  steps.hostKey = {
    ok: false,
    state: "changed",
    algo: current.algo,
    fingerprint: current.fingerprint,
    pinnedFingerprint,
    error: message,
  }
  return withHostKeyMeta(
    { ok: false, state: "host_key_changed", needsTrust: false, errorCode: "HOST_KEY_CHANGED", error: message, steps },
    steps,
  )
}

async function evaluateHostKey(
  spec: DraftSpec,
  existing: Machine | undefined,
  options: DraftTestOptions,
  steps: DraftTestSteps,
  connectHost: string,
  scannedCandidates?: HostKeyCandidate[],
): Promise<HostKeyEvaluation> {
  let candidates: HostKeyCandidate[]
  if (scannedCandidates !== undefined) {
    candidates = scannedCandidates
  } else {
    try {
      candidates = await scanHostKeys(connectHost, spec.port)
    } catch (error) {
      const failure = isMachineFailure(error) ? error : machineFailure("MACHINE_OFFLINE", error instanceof Error ? error.message : String(error))
      steps.hostKey = { ok: false, state: "error", error: failure.message }
      return {
        ok: false,
        result: withHostKeyMeta({ ok: false, state: "offline", needsTrust: false, errorCode: failure.code, error: failure.message, steps }, steps),
      }
    }
  }
  if (options.signal?.aborted) return { ok: false, result: cancelledResult(steps) }
  const current = candidates[0] as HostKeyCandidate
  const sameEndpoint = existing !== undefined && spec.host === existing.host && spec.port === (existing.port ?? 22)
  const pinned: PinnedHostKey | undefined = sameEndpoint && existing !== undefined ? readPinnedHostKey(options.ctrlRoot, existing) : undefined
  const id = existing?.id ?? `draft-${randomUUID()}`
  if (pinned !== undefined) {
    const match = candidates.find((candidate) => candidate.key === pinned.key && candidate.algo === pinned.algo)
    if (match === undefined) {
      return {
        ok: false,
        result: blockedHostKeyResult(steps, current, pinned.fingerprint, "HOST_KEY_CHANGED: host key differs from the trusted fingerprint; connection blocked"),
      }
    }
    steps.hostKey = { ok: true, state: "trusted", algo: pinned.algo, fingerprint: pinned.fingerprint }
    return { ok: true, candidate: match, id }
  }
  if (spec.hostKeyFingerprint !== "") {
    const match = candidates.find((candidate) => candidate.fingerprint === spec.hostKeyFingerprint)
    if (match === undefined) {
      return {
        ok: false,
        result: blockedHostKeyResult(steps, current, spec.hostKeyFingerprint, "HOST_KEY_CHANGED: confirmed fingerprint does not match the host key currently presented"),
      }
    }
    steps.hostKey = { ok: true, state: "trusted", algo: match.algo, fingerprint: match.fingerprint }
    return { ok: true, candidate: match, id }
  }
  steps.hostKey = {
    ok: false,
    state: "needs_trust",
    algo: current.algo,
    fingerprint: current.fingerprint,
    error: "HOST_KEY_UNKNOWN: host key is not trusted yet; confirm the fingerprint to test this draft",
  }
  return {
    ok: false,
    result: withHostKeyMeta(
      {
        ok: false,
        state: "unknown",
        needsTrust: true,
        errorCode: "HOST_KEY_UNKNOWN",
        error: "HOST_KEY_UNKNOWN: host key needs human trust confirmation",
        steps,
      },
      steps,
    ),
  }
}

function resolveCredential(auth: DraftAuth, ctrlRoot: string): DraftCredential {
  if (auth.kind === "agent" || auth.kind === "local") return { ok: true }
  if (auth.kind === "key") return { ok: true, credential: auth.privateKey }
  const value = readMachineCredential(ctrlRoot, auth.ref)
  if (value === undefined || value === "") return { ok: false, code: "AUTH_KEY_INVALID", detail: "stored private key credential is missing or unreadable; re-import the private key" }
  return { ok: true, credential: value }
}

function draftMachineOf(spec: DraftSpec, existing: Machine | undefined, id: string): Machine {
  return {
    id,
    name: existing?.name ?? "",
    kind: "ssh",
    host: spec.host,
    port: spec.port,
    username: spec.username,
    ...(spec.auth.kind === "local" ? { credentialRef: LOCAL_SSH_AUTH_REF } : {}),
    ...(spec.proxy === undefined ? {} : { proxy: spec.proxy }),
    tags: [],
    policy: existing?.policy ?? { disabled: false, allowedRoleIds: [] },
    state: "unknown",
    createdAt: "",
    updatedAt: "",
  }
}

function createTempKnownHosts(machineId: string, candidate: HostKeyCandidate): string {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-draft-test-"))
  const dir = path.join(root, "machines")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  writeFileSync(path.join(dir, "known_hosts"), formatKnownHostsLine({ id: machineId }, candidate), { mode: 0o600 })
  return root
}

function cleanupTemp(root: string): void {
  try { rmSync(root, { recursive: true, force: true }) } catch {}
}

function probeFailureResult(probe: SshProbeOutcome, steps: DraftTestSteps): Record<string, unknown> {
  const code = probe.errorCode ?? "CONNECTION_LOST"
  const error = probe.error ?? `${code}: SSH connection failed`
  if (isAuthFailureCode(code) || code === "HOST_KEY_CHANGED" || code === "HOST_KEY_UNKNOWN") {
    steps.auth = { ok: false, error }
    if (code === "HOST_KEY_CHANGED") steps.hostKey = { ...steps.hostKey, ok: false, state: "changed", error }
    const state = isAuthFailureCode(code) ? "auth_failed" : code === "HOST_KEY_CHANGED" ? "host_key_changed" : "unknown"
    return withHostKeyMeta({ ok: false, state, needsTrust: code === "HOST_KEY_UNKNOWN", errorCode: code, error, steps, ...(probe.localHome === undefined ? {} : { localHome: probe.localHome }) }, steps)
  }
  steps.auth = { ok: false, error }
  steps.probe = { ok: false, error }
  return withHostKeyMeta({ ok: false, state: "offline", needsTrust: false, errorCode: code, error, steps, ...(probe.localHome === undefined ? {} : { localHome: probe.localHome }) }, steps)
}

function scrubText(text: string, secrets: readonly string[]): string {
  let out = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, "[redacted]")
  for (const secret of secrets) {
    const trimmed = secret.trim()
    if (trimmed.length >= 8) out = out.split(trimmed).join("[redacted]")
    if (secret.length >= 8) out = out.split(secret).join("[redacted]")
  }
  return out
}

function scrubValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return scrubText(value, secrets)
  if (Array.isArray(value)) return value.map((entry) => scrubValue(entry, secrets))
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = scrubValue(entry, secrets)
    return out
  }
  return value
}

async function scanProxyReach(
  preview: Machine,
  spec: DraftSpec,
  options: DraftTestOptions,
  steps: DraftTestSteps,
): Promise<{ ok: true; credential: { ok: true; credential?: string }; candidates: HostKeyCandidate[] } | { ok: false; result: Record<string, unknown> }> {
  const credential = resolveCredential(spec.auth, options.ctrlRoot)
  if (!credential.ok) {
    const error = `${credential.code}: ${credential.detail}`
    steps.auth = { ok: false, error }
    return { ok: false, result: withHostKeyMeta({ ok: false, state: "auth_failed", needsTrust: false, errorCode: credential.code, error, steps }, steps) }
  }
  const scan = await scanHostKeysForMachine(preview, options.ctrlRoot, {
    homeDir: options.homeDir,
    ...(credential.credential === undefined ? {} : { credential: credential.credential }),
    ...(spec.proxyPassword === undefined ? {} : { proxyPassword: spec.proxyPassword }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    timeoutMs: DRAFT_PROBE_TIMEOUT_MS,
  })
  if (options.signal?.aborted || scan.errorCode === "CANCELLED") return { ok: false, result: cancelledResult(steps) }
  steps.reach = { ok: scan.ok, latencyMs: scan.latencyMs, ...(scan.ok ? {} : { error: scan.error ?? scan.errorCode ?? "connection failed" }) }
  if (!scan.ok) {
    const code = scan.errorCode ?? "CONNECTION_LOST"
    const error = scan.error ?? `${code}: SSH connection failed`
    if (isAuthFailureCode(code)) {
      steps.auth = { ok: false, error }
      return { ok: false, result: withHostKeyMeta({ ok: false, state: "auth_failed", needsTrust: false, errorCode: code, error, steps }, steps) }
    }
    steps.hostKey = { ok: false, state: "error", error }
    return { ok: false, result: withHostKeyMeta({ ok: false, state: "offline", needsTrust: false, errorCode: code, error, steps }, steps) }
  }
  return { ok: true, credential, candidates: scan.candidates }
}

async function runDraftTest(spec: DraftSpec, existing: Machine | undefined, options: DraftTestOptions): Promise<Record<string, unknown>> {
  const steps = baseSteps()
  if (options.signal?.aborted) return cancelledResult(steps)
  const localAuth = spec.auth.kind === "local"
  const preview = draftMachineOf(spec, existing, existing?.id ?? "draft-scan")
  const effective = spec.proxy !== undefined
    ? { hasProxy: true }
    : localAuth
      ? await resolveEffectiveProxy(preview, { localAuth: true, homeDir: options.homeDir })
      : { hasProxy: false }
  const proxyActive = effective.hasProxy
  let connectHost = spec.host
  let credential: DraftCredential | undefined
  let scannedCandidates: HostKeyCandidate[] | undefined
  if (proxyActive) {
    const scan = await scanProxyReach(preview, spec, options, steps)
    if (!scan.ok) return scan.result
    credential = scan.credential
    scannedCandidates = scan.candidates
  } else {
    connectHost = localAuth
      ? await resolveLocalSshHostname(spec.host, { homeDir: options.homeDir })
      : spec.host
    if (options.signal?.aborted) return cancelledResult(steps)
    const reach = await tcpReach(connectHost, spec.port, DRAFT_TCP_TIMEOUT_MS)
    steps.reach = { ok: reach.ok, latencyMs: reach.latencyMs, ...(reach.error === undefined ? {} : { error: reach.error }) }
    if (!reach.ok) {
      return withHostKeyMeta(
        { ok: false, state: "offline", needsTrust: false, errorCode: "MACHINE_OFFLINE", error: `MACHINE_OFFLINE: ${reach.error ?? "cannot reach host"}`, steps },
        steps,
      )
    }
  }
  if (options.signal?.aborted) return cancelledResult(steps)
  const hostKey = await evaluateHostKey(spec, existing, options, steps, connectHost, scannedCandidates)
  if (!hostKey.ok) return hostKey.result
  if (credential === undefined) credential = resolveCredential(spec.auth, options.ctrlRoot)
  if (!credential.ok) {
    const error = `${credential.code}: ${credential.detail}`
    steps.auth = { ok: false, error }
    return withHostKeyMeta({ ok: false, state: "auth_failed", needsTrust: false, errorCode: credential.code, error, steps }, steps)
  }
  const machine = draftMachineOf(spec, existing, hostKey.id)
  const tempRoot = createTempKnownHosts(hostKey.id, hostKey.candidate)
  try {
    const probe = await probeSshMachine(machine, tempRoot, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(credential.credential === undefined ? {} : { credential: credential.credential }),
      ...(spec.proxyPassword === undefined ? {} : { proxyPassword: spec.proxyPassword }),
      proxyActive,
      homeDir: options.homeDir,
      timeoutMs: DRAFT_PROBE_TIMEOUT_MS,
      pinned: true,
      reuse: false,
    })
    if (!probe.ok) return probeFailureResult(probe, steps)
    steps.auth = { ok: true }
    steps.probe = { ok: true, latencyMs: probe.latencyMs, ...probe.probe }
    const health: MachineHealth = {
      checkedAt: new Date().toISOString(),
      latencyMs: probe.latencyMs,
      ...(probe.probe?.os === undefined ? {} : { os: probe.probe.os }),
      ...(probe.probe?.arch === undefined ? {} : { arch: probe.probe.arch }),
      ...(probe.probe?.home === undefined ? {} : { home: probe.probe.home }),
      ...(probe.probe?.shell === undefined ? {} : { shell: probe.probe.shell }),
      ...(probe.probe?.cwd === undefined ? {} : { cwd: probe.probe.cwd }),
    }
    return withHostKeyMeta({ ok: true, state: "online", needsTrust: false, steps, health }, steps)
  } finally {
    cleanupTemp(tempRoot)
  }
}

export async function testMachineDraft(
  input: unknown,
  existing: Machine | undefined,
  options: DraftTestOptions,
): Promise<Record<string, unknown>> {
  if (!isRecord(input)) throw new MachineError(400, "draft test must be a JSON object")
  rejectUnknown(input, ["machineId", "host", "port", "username", "auth", "proxy", "hostKeyFingerprint"], "draft test")
  const spec = parseDraftSpec(input, existing, options)
  const result = await runDraftTest(spec, existing, options)
  const secrets = [
    ...(spec.auth.kind === "key" ? [spec.auth.privateKey] : []),
    ...(spec.proxy?.type === "command" ? [spec.proxy.command] : []),
    ...(spec.proxyPassword === undefined ? [] : [spec.proxyPassword]),
  ]
  return scrubValue(result, secrets) as Record<string, unknown>
}
