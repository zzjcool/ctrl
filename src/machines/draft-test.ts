import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Machine, MachineErrorCode, MachineHealth, MachineRoot } from "../shared/machine-types.ts"
import { readMachineCredential } from "./secrets.ts"
import { MachineError, isRecord, rejectUnknown } from "./service-store.ts"
import { parseAuthInput, parseDefaultRoot, parseHost, parsePort, parseRoots, parseUsername } from "./service-parse.ts"
import {
  base64Text,
  classifySshStderr,
  execSsh,
  formatKnownHostsLine,
  isMachineFailure,
  machineFailure,
  probeSshMachine,
  readPinnedHostKey,
  scanHostKeys,
  shellQuote,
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
const DRAFT_ROOTS_TIMEOUT_MS = 10_000

type DraftAuth = { kind: "agent" } | { kind: "key"; privateKey: string } | { kind: "vault"; ref: string }

interface DraftSpec {
  host: string
  port: number
  username: string
  roots: MachineRoot[]
  defaultRoot: string
  auth: DraftAuth
  hostKeyFingerprint: string
}

export interface DraftRootItem {
  path: string
  access: "ro" | "rw"
  ok: boolean
  code?: string
}

export interface DraftDefaultRoot {
  path: string
  ok: boolean
  code?: string
}

export interface DraftRootsStep {
  ok: boolean
  items: DraftRootItem[]
  defaultRoot?: DraftDefaultRoot
  error?: string
}

export type DraftTestSteps = ConnectionTestSteps & { roots?: DraftRootsStep }

export interface DraftTestOptions {
  ctrlRoot: string
  homeDir: string
  signal?: AbortSignal
}

type HostKeyEvaluation =
  | { ok: true; candidate: HostKeyCandidate; id: string }
  | { ok: false; result: Record<string, unknown> }

interface RootCheckOutcome {
  ok: boolean
  items: DraftRootItem[]
  defaultRoot?: DraftDefaultRoot
  errorCode?: MachineErrorCode
  error?: string
  transport?: boolean
}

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

function importDraftSshConfigKey(credentials: { homeDir: string; candidateId: string; identityFileIndex: number }): string {
  const { homeDir, candidateId, identityFileIndex } = credentials
  try {
    const imported = importSshConfigIdentity({ homeDir, candidateId, identityFileIndex })
    validateDraftKey(imported.privateKey)
    return imported.privateKey
  } catch (error) {
    if (error instanceof SshConfigImportError) {
      const code = `machines.error-${error.code.toLowerCase().replaceAll("_", "-")}`
      throw new MachineError(error.status, error.message, { code })
    }
    throw error
  }
}

function parseDraftSshConfigKey(raw: Record<string, unknown>, homeDir: string): string {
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
    if (existing === undefined || existing.credentialRef === undefined || existing.credentialRef === "") return { kind: "agent" }
    return { kind: "vault", ref: existing.credentialRef }
  }
  if (!isRecord(raw)) throw new MachineError(400, "auth must be an object")
  if (raw.type === "ssh-config-key") return { kind: "key", privateKey: parseDraftSshConfigKey(raw, options.homeDir) }
  const parsed = parseAuthInput(raw, true) ?? { type: "agent" as const }
  if (parsed.type === "agent") return { kind: "agent" }
  if (parsed.type === "secret-ref") return { kind: "vault", ref: parsed.ref as string }
  const privateKey = parsed.privateKey as string
  validateDraftKey(privateKey)
  return { kind: "key", privateKey }
}

function draftDefaultRoot(value: unknown, roots: MachineRoot[], existing: Machine | undefined): string {
  if (value !== undefined) return parseDefaultRoot(value, roots)
  if (existing !== undefined && roots.some((root) => root.path === existing.defaultRoot)) return existing.defaultRoot
  return parseDefaultRoot(undefined, roots)
}

function parseDraftSpec(input: Record<string, unknown>, existing: Machine | undefined, options: DraftTestOptions): DraftSpec {
  const host = parseHost(input.host === undefined ? existing?.host ?? "" : input.host)
  const port = parsePort(input.port === undefined ? existing?.port ?? 22 : input.port)
  const username = parseUsername(input.username === undefined ? existing?.username ?? "" : input.username)
  const roots = input.roots === undefined ? existing?.roots ?? [] : parseRoots(input.roots)
  const defaultRoot = draftDefaultRoot(input.defaultRoot, roots, existing)
  const rawFingerprint = input.hostKeyFingerprint
  if (rawFingerprint !== undefined && (typeof rawFingerprint !== "string" || rawFingerprint.trim() === "")) {
    throw new MachineError(400, "hostKeyFingerprint must be a non-empty string")
  }
  const hostKeyFingerprint = typeof rawFingerprint === "string" ? rawFingerprint.trim() : ""
  const auth = resolveDraftAuth(input.auth, existing, options)
  return { host, port, username, roots, defaultRoot, auth, hostKeyFingerprint }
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
): Promise<HostKeyEvaluation> {
  let candidates: HostKeyCandidate[]
  try {
    candidates = await scanHostKeys(spec.host, spec.port)
  } catch (error) {
    const failure = isMachineFailure(error) ? error : machineFailure("MACHINE_OFFLINE", error instanceof Error ? error.message : String(error))
    steps.hostKey = { ok: false, state: "error", error: failure.message }
    return {
      ok: false,
      result: withHostKeyMeta({ ok: false, state: "offline", needsTrust: false, errorCode: failure.code, error: failure.message, steps }, steps),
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

function resolveCredential(auth: DraftAuth, ctrlRoot: string): { ok: true; credential?: string } | { ok: false; detail: string } {
  if (auth.kind === "agent") return { ok: true }
  if (auth.kind === "key") return { ok: true, credential: auth.privateKey }
  const value = readMachineCredential(ctrlRoot, auth.ref)
  if (value === undefined || value === "") return { ok: false, detail: "stored credential is missing or unreadable" }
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
    roots: spec.roots,
    defaultRoot: spec.defaultRoot,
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
  if (code === "AUTH_FAILED" || code === "HOST_KEY_CHANGED" || code === "HOST_KEY_UNKNOWN") {
    steps.auth = { ok: false, error }
    if (code === "HOST_KEY_CHANGED") steps.hostKey = { ...steps.hostKey, ok: false, state: "changed", error }
    const state = code === "AUTH_FAILED" ? "auth_failed" : code === "HOST_KEY_CHANGED" ? "host_key_changed" : "unknown"
    return withHostKeyMeta({ ok: false, state, needsTrust: code === "HOST_KEY_UNKNOWN", errorCode: code, error, steps }, steps)
  }
  steps.auth = { ok: false, error }
  steps.probe = { ok: false, error }
  return withHostKeyMeta({ ok: false, state: "offline", needsTrust: false, errorCode: code, error, steps }, steps)
}

const ROOT_CHECK_SCRIPT = [
  "b64d() { printf '%s' \"$1\" | base64 -d 2>/dev/null || printf '%s' \"$1\" | base64 -D 2>/dev/null; }",
  "i=0",
  "while [ \"$#\" -gt 0 ]; do",
  "  p=$(b64d \"$1\") || { printf 'R%d=bad\\n' \"$i\"; i=$((i+1)); shift 2; continue; }",
  "  a=$2",
  "  if [ ! -d \"$p\" ]; then",
  "    if [ -e \"$p\" ] || [ -L \"$p\" ]; then s=not_dir; else s=missing; fi",
  "  elif [ ! -r \"$p\" ] || [ ! -x \"$p\" ]; then s=unreadable",
  "  elif [ \"$a\" = rw ] && { [ ! -w \"$p\" ] || [ ! -x \"$p\" ]; }; then s=not_writable",
  "  else s=ok; fi",
  "  printf 'R%d=%s\\n' \"$i\" \"$s\"",
  "  i=$((i+1)); shift 2",
  "done",
].join("\n")

function parseRootStatuses(stdout: string): Map<number, string> {
  const statuses = new Map<number, string>()
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^R(\d+)=(ok|missing|not_dir|unreadable|not_writable|bad)$/u.exec(line.trim())
    if (match === null) continue
    statuses.set(Number(match[1]), match[2] as string)
  }
  return statuses
}

function rootFailureCode(failedRoots: DraftRootItem[], defaultRoot: DraftDefaultRoot | undefined): MachineErrorCode {
  const missing = failedRoots.some((item) => item.code === "missing" || item.code === "not_dir")
  const defaultMissing = defaultRoot !== undefined && !defaultRoot.ok && (defaultRoot.code === "missing" || defaultRoot.code === "not_dir")
  return missing || defaultMissing ? "ROOT_NOT_FOUND" : "PATH_DENIED"
}

function rootFailureText(failedRoots: DraftRootItem[], defaultRoot: DraftDefaultRoot | undefined, code: MachineErrorCode): string {
  const parts = failedRoots.map((item) => `root ${item.path}: ${item.code ?? "bad"}`)
  if (defaultRoot !== undefined && !defaultRoot.ok) parts.push(`defaultRoot ${defaultRoot.path}: ${defaultRoot.code ?? "bad"}`)
  return `${code}: ${parts.join("; ")}`
}

async function checkDraftRoots(
  machine: Machine,
  tempRoot: string,
  credential: string | undefined,
  defaultRoot: string,
  signal: AbortSignal | undefined,
): Promise<RootCheckOutcome> {
  const args = machine.roots.flatMap((root) => [shellQuote(base64Text(root.path)), shellQuote(root.access)])
  if (defaultRoot !== "") args.push(shellQuote(base64Text(defaultRoot)), shellQuote("default"))
  const command = `sh -c ${shellQuote(ROOT_CHECK_SCRIPT)} _ ${args.join(" ")}`
  const result = await execSsh(machine, tempRoot, command, {
    ...(credential === undefined ? {} : { credential }),
    ...(signal === undefined ? {} : { signal }),
    timeoutMs: DRAFT_ROOTS_TIMEOUT_MS,
    maxOutputBytes: 64 * 1024,
  })
  if (result.aborted) return { ok: false, items: [], errorCode: "CANCELLED", error: "CANCELLED: root check aborted", transport: true }
  if (result.timedOut) return { ok: false, items: [], errorCode: "TIMEOUT", error: "TIMEOUT: root check timed out", transport: true }
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf8")
    const code = classifySshStderr(stderr, true)
    const detail = stderr.trim().split(/\r?\n/u).filter((line) => line.trim() !== "").slice(-2).join(" ")
    return { ok: false, items: [], errorCode: code, error: `${code}: ${detail || "root check failed"}`, transport: true }
  }
  const statuses = parseRootStatuses(result.stdout.toString("utf8"))
  const items: DraftRootItem[] = machine.roots.map((root, index) => {
    const status = statuses.get(index) ?? "bad"
    return { path: root.path, access: root.access, ok: status === "ok", ...(status === "ok" ? {} : { code: status }) }
  })
  let defaultCheck: DraftDefaultRoot | undefined
  if (defaultRoot !== "") {
    const status = statuses.get(machine.roots.length) ?? "bad"
    defaultCheck = { path: defaultRoot, ok: status === "ok", ...(status === "ok" ? {} : { code: status }) }
  }
  const failedRoots = items.filter((item) => !item.ok)
  if (failedRoots.length === 0 && (defaultCheck === undefined || defaultCheck.ok)) {
    return { ok: true, items, ...(defaultCheck === undefined ? {} : { defaultRoot: defaultCheck }) }
  }
  const errorCode = rootFailureCode(failedRoots, defaultCheck)
  return {
    ok: false,
    items,
    ...(defaultCheck === undefined ? {} : { defaultRoot: defaultCheck }),
    errorCode,
    error: rootFailureText(failedRoots, defaultCheck, errorCode),
  }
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

async function runDraftTest(spec: DraftSpec, existing: Machine | undefined, options: DraftTestOptions): Promise<Record<string, unknown>> {
  const steps = baseSteps()
  if (options.signal?.aborted) return cancelledResult(steps)
  const reach = await tcpReach(spec.host, spec.port, DRAFT_TCP_TIMEOUT_MS)
  steps.reach = { ok: reach.ok, latencyMs: reach.latencyMs, ...(reach.error === undefined ? {} : { error: reach.error }) }
  if (!reach.ok) {
    return withHostKeyMeta(
      { ok: false, state: "offline", needsTrust: false, errorCode: "MACHINE_OFFLINE", error: `MACHINE_OFFLINE: ${reach.error ?? "cannot reach host"}`, steps },
      steps,
    )
  }
  if (options.signal?.aborted) return cancelledResult(steps)
  const hostKey = await evaluateHostKey(spec, existing, options, steps)
  if (!hostKey.ok) return hostKey.result
  const credential = resolveCredential(spec.auth, options.ctrlRoot)
  if (!credential.ok) {
    const error = `AUTH_FAILED: ${credential.detail}`
    steps.auth = { ok: false, error }
    return withHostKeyMeta({ ok: false, state: "auth_failed", needsTrust: false, errorCode: "AUTH_FAILED", error, steps }, steps)
  }
  const machine = draftMachineOf(spec, existing, hostKey.id)
  const tempRoot = createTempKnownHosts(hostKey.id, hostKey.candidate)
  try {
    const probe = await probeSshMachine(machine, tempRoot, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(credential.credential === undefined ? {} : { credential: credential.credential }),
      timeoutMs: DRAFT_PROBE_TIMEOUT_MS,
      pinned: true,
    })
    if (!probe.ok) return probeFailureResult(probe, steps)
    steps.auth = { ok: true }
    steps.probe = { ok: true, latencyMs: probe.latencyMs, ...probe.probe }
    if (spec.roots.length > 0 || spec.defaultRoot !== "") {
      const roots = await checkDraftRoots(machine, tempRoot, credential.credential, spec.defaultRoot, options.signal)
      const rootsStep: DraftRootsStep = {
        ok: roots.ok,
        items: roots.items,
        ...(roots.defaultRoot === undefined ? {} : { defaultRoot: roots.defaultRoot }),
        ...(roots.error === undefined ? {} : { error: roots.error }),
      }
      steps.roots = rootsStep
      if (!roots.ok) {
        if (roots.transport === true) {
          return withHostKeyMeta(
            { ok: false, state: "offline", needsTrust: false, errorCode: roots.errorCode ?? "CONNECTION_LOST", error: roots.error ?? "CONNECTION_LOST: root check failed", steps },
            steps,
          )
        }
        return withHostKeyMeta(
          { ok: false, state: "online", needsTrust: false, errorCode: roots.errorCode ?? "ROOT_NOT_FOUND", error: roots.error ?? "ROOT_NOT_FOUND: directory check failed", steps },
          steps,
        )
      }
    }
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
  rejectUnknown(input, ["machineId", "host", "port", "username", "auth", "roots", "defaultRoot", "hostKeyFingerprint"], "draft test")
  const spec = parseDraftSpec(input, existing, options)
  const result = await runDraftTest(spec, existing, options)
  const secrets = spec.auth.kind === "key" ? [spec.auth.privateKey] : []
  return scrubValue(result, secrets) as Record<string, unknown>
}
