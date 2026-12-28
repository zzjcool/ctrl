import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Machine, MachineErrorCode, MachineHealth, MachineHostKey } from "../shared/machine-types.ts"
import { LOCAL_SSH_AUTH_REF } from "../shared/machine-types.ts"
import { knownHostsAlias, knownHostsFile } from "./secrets.ts"
import { type HostKeyCandidate, KEY_TYPE_RANK, type PinnedHostKey, ensureKnownHostsDir, fingerprintOfKeyBlob, isAuthFailureCode, isMachineFailure, machineFailure, readPinnedHostKey, scanHostKeys, tcpReach } from "./ssh-core.ts"
import { type SshExecResult, classifySshStderr, execSsh, resolveEffectiveProxy, scrubProxyDiagnostic } from "./ssh-exec.ts"
import { localSshHome, resolveLocalSshConfig, resolveLocalSshHostname } from "./ssh-local.ts"
import { sshAgentUnavailableMessage } from "./ssh-tool.ts"

export interface ProbeResult {
  os?: string
  arch?: string
  home?: string
  shell?: string
  cwd?: string
}

const PROBE_SCRIPT = [
  "printf '__CTRL_PROBE__\\n'",
  "printf 'os=%s\\n' \"$(uname -s 2>/dev/null)\"",
  "printf 'arch=%s\\n' \"$(uname -m 2>/dev/null)\"",
  "printf 'home=%s\\n' \"$HOME\"",
  "printf 'shell=%s\\n' \"${SHELL:-/bin/sh}\"",
  "printf 'cwd=%s\\n' \"$(pwd 2>/dev/null)\"",
  "printf '__CTRL_PROBE_END__\\n'",
].join("; ")

export function parseProbeOutput(stdout: string): ProbeResult {
  const result: ProbeResult = {}
  const lines = stdout.split(/\r?\n/u)
  let active = false
  for (const line of lines) {
    if (line === "__CTRL_PROBE__") {
      active = true
      continue
    }
    if (line === "__CTRL_PROBE_END__") break
    if (!active) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq)
    const value = line.slice(eq + 1)
    if (key === "os" || key === "arch" || key === "home" || key === "shell" || key === "cwd") {
      result[key] = value
    }
  }
  return result
}

export interface HostKeyScanOutcome {
  ok: boolean
  candidates: HostKeyCandidate[]
  latencyMs: number
  errorCode?: MachineErrorCode
  error?: string
  stderr: string
}

function parseKnownHostsCandidates(text: string, alias?: string): HostKeyCandidate[] {
  const byKey = new Map<string, HostKeyCandidate>()
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const parts = trimmed.split(/\s+/u)
    if (parts.length < 3) continue
    if (alias !== undefined && parts[0] !== alias) continue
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
  return candidates
}

function stderrDetail(stderr: string): string {
  const lines = stderr.trim().split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "")
  const proxyLine = lines.find((line) => line.startsWith("CTRL_PROXY_ERROR:"))
  if (proxyLine !== undefined) return proxyLine
  return lines.slice(-2).join(" ")
}

async function discoverHostKeysViaProxy(
  machine: Machine,
  ctrlRoot: string,
  options: { signal?: AbortSignal; timeoutMs?: number; credential?: string; proxyPassword?: string; homeDir?: string; env?: NodeJS.ProcessEnv },
): Promise<HostKeyScanOutcome> {
  const started = Date.now()
  const tempRoot = mkdtempSync(path.join(tmpdir(), "ctrl-hkscan-"))
  try {
    ensureKnownHostsDir(tempRoot)
    writeFileSync(knownHostsFile(tempRoot), "", { mode: 0o600 })
    const localMode = options.credential === undefined && machine.credentialRef === LOCAL_SSH_AUTH_REF
    let result: SshExecResult
    try {
      result = await execSsh(machine, ctrlRoot, "true", {
        timeoutMs: options.timeoutMs ?? 15_000,
        maxOutputBytes: 64 * 1024,
        strictHostKeyChecking: "accept-new",
        knownHostsRoot: tempRoot,
        reuse: false,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.credential === undefined ? {} : { credential: options.credential }),
        ...(options.proxyPassword === undefined ? {} : { proxyPassword: options.proxyPassword }),
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        ...(options.env === undefined ? {} : { env: options.env }),
      })
    } catch (error) {
      const failure = isMachineFailure(error) ? error : machineFailure("CONNECTION_LOST", error instanceof Error ? error.message : String(error))
      const errorText = failure.message.startsWith(`${failure.code}:`) ? failure.message : `${failure.code}: ${failure.message}`
      return { ok: false, candidates: [], latencyMs: Date.now() - started, errorCode: failure.code, error: scrubProxyDiagnostic(errorText, machine), stderr: "" }
    }
    let text = ""
    try {
      text = readFileSync(knownHostsFile(tempRoot), "utf8")
    } catch {
      text = ""
    }
    const candidates = parseKnownHostsCandidates(text, knownHostsAlias(machine.id))
    const stderr = result.stderr.toString("utf8")
    if (candidates.length > 0) {
      return { ok: true, candidates, latencyMs: Date.now() - started, stderr }
    }
    if (result.aborted) {
      return { ok: false, candidates: [], latencyMs: Date.now() - started, errorCode: "CANCELLED", error: "CANCELLED: operation aborted", stderr }
    }
    if (result.timedOut) {
      return { ok: false, candidates: [], latencyMs: Date.now() - started, errorCode: "TIMEOUT", error: "TIMEOUT: proxy connection timed out", stderr }
    }
    const code = classifySshStderr(stderr, false, { local: localMode, proxy: true })
    const detail = scrubProxyDiagnostic(stderrDetail(stderr) || `ssh exited with ${String(result.exitCode)}`, machine)
    const prefix = code === "PROXY_FAILED"
      ? "SSH proxy connection failed; check ProxyJump/ProxyCommand/SOCKS5 settings and that the local proxy is reachable"
      : code === "AUTH_FAILED"
        ? "SSH authentication failed while probing the host key through the proxy"
        : code === "MACHINE_OFFLINE"
          ? "machine is unreachable through the proxy"
          : "SSH connection failed through the proxy"
    const suffix = isAuthFailureCode(code) ? "" : ` (${detail})`
    return { ok: false, candidates: [], latencyMs: Date.now() - started, errorCode: code, error: `${code}: ${prefix}${suffix}`, stderr }
  } finally {
    try { rmSync(tempRoot, { recursive: true, force: true }) } catch {}
  }
}

export async function scanHostKeysForMachine(
  machine: Machine,
  ctrlRoot: string,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv; credential?: string; proxyPassword?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<HostKeyScanOutcome> {
  const started = Date.now()
  const localMode = options.credential === undefined && machine.credentialRef === LOCAL_SSH_AUTH_REF
  const effective = await resolveEffectiveProxy(machine, {
    localAuth: localMode,
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  if (effective.hasProxy) return await discoverHostKeysViaProxy(machine, ctrlRoot, options)
  try {
    const host = localMode
      ? await resolveLocalSshHostname(machine.host as string, {
          ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
          ...(options.env === undefined ? {} : { env: options.env }),
        })
      : machine.host as string
    const candidates = await scanHostKeys(host, machine.port ?? 22)
    return { ok: true, candidates, latencyMs: Date.now() - started, stderr: "" }
  } catch (error) {
    const failure = isMachineFailure(error) ? error : machineFailure("MACHINE_OFFLINE", error instanceof Error ? error.message : String(error))
    return { ok: false, candidates: [], latencyMs: Date.now() - started, errorCode: failure.code, error: failure.message, stderr: "" }
  }
}

export interface SshProbeOutcome {
  ok: boolean
  exitCode: number | null
  probe?: ProbeResult
  latencyMs: number
  errorCode?: MachineErrorCode
  error?: string
  stderr: string
  localHome?: string
}

export async function probeSshMachine(
  machine: Machine,
  ctrlRoot: string,
  options: { signal?: AbortSignal; timeoutMs?: number; pinned?: boolean; credential?: string; homeDir?: string; env?: NodeJS.ProcessEnv; proxyPassword?: string; proxyActive?: boolean; reuse?: boolean } = {},
): Promise<SshProbeOutcome> {
  const started = Date.now()
  const pinned = options.pinned ?? readPinnedHostKey(ctrlRoot, machine) !== undefined
  const localMode = options.credential === undefined && machine.credentialRef === LOCAL_SSH_AUTH_REF
  const homeDir = localSshHome(options.env, options.homeDir)
  let proxyActive = options.proxyActive ?? machine.proxy !== undefined
  if (!proxyActive && localMode && machine.proxy === undefined && machine.host !== undefined) {
    const resolved = await resolveLocalSshConfig(machine.host, {
      homeDir,
      ...(options.env === undefined ? {} : { env: options.env }),
    })
    proxyActive = resolved.proxyCommand !== undefined || resolved.proxyJump !== undefined
  }
  let result: SshExecResult
  try {
    result = await execSsh(machine, ctrlRoot, PROBE_SCRIPT, {
      timeoutMs: options.timeoutMs ?? 20_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.credential === undefined ? {} : { credential: options.credential }),
      ...(options.proxyPassword === undefined ? {} : { proxyPassword: options.proxyPassword }),
      homeDir,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.reuse === undefined ? {} : { reuse: options.reuse }),
      maxOutputBytes: 64 * 1024,
    })
  } catch (error) {
    const failure = isMachineFailure(error) ? error : machineFailure("CONNECTION_LOST", error instanceof Error ? error.message : String(error))
    return { ok: false, exitCode: null, latencyMs: Date.now() - started, errorCode: failure.code, error: scrubProxyDiagnostic(failure.message, machine), stderr: "", ...(localMode ? { localHome: homeDir } : {}) }
  }
  const stderr = result.stderr.toString("utf8")
  if (result.aborted) {
    return { ok: false, exitCode: result.exitCode, latencyMs: Date.now() - started, errorCode: "CANCELLED", error: "CANCELLED: operation aborted", stderr, ...(localMode ? { localHome: homeDir } : {}) }
  }
  if (result.timedOut) {
    return { ok: false, exitCode: result.exitCode, latencyMs: Date.now() - started, errorCode: "TIMEOUT", error: "TIMEOUT: connection timed out", stderr, ...(localMode ? { localHome: homeDir } : {}) }
  }
  if (result.exitCode !== 0) {
    const code = classifySshStderr(stderr, pinned, { local: localMode, proxy: proxyActive })
    const detail = scrubProxyDiagnostic(stderrDetail(stderr) || `ssh exited with ${String(result.exitCode)}`, machine)
    const prefix = code === "HOST_KEY_CHANGED"
      ? "host key changed; refusing to connect; verify the machine and re-trust from Machines UI"
      : code === "PROXY_FAILED"
        ? "SSH proxy connection failed; check ProxyJump/ProxyCommand/SOCKS5 settings and that the local proxy is reachable"
      : code === "AUTH_FAILED"
        ? localMode
          ? `local SSH authentication failed; check ~/.ssh/config and default keys under ${homeDir}/.ssh, username and remote authorized_keys, or import a private key`
          : "SSH authentication failed; check local SSH config/default keys, the selected private key, username and remote authorized_keys"
        : code === "AUTH_AGENT_UNAVAILABLE"
          ? sshAgentUnavailableMessage("unavailable")
          : code === "AUTH_KEY_INVALID"
            ? localMode
              ? `local SSH key failed validation or has unsafe permissions; check default keys under ${homeDir}/.ssh (chmod 600) or import a private key`
              : "private key authentication failed; re-import a valid unencrypted private key"
            : code === "MACHINE_OFFLINE"
              ? "machine is unreachable"
              : "SSH connection failed"
    const suffix = isAuthFailureCode(code) ? "" : ` (${detail})`
    return { ok: false, exitCode: result.exitCode, latencyMs: Date.now() - started, errorCode: code, error: scrubProxyDiagnostic(`${code}: ${prefix}${suffix}`, machine), stderr, ...(localMode ? { localHome: homeDir } : {}) }
  }
  const probe = parseProbeOutput(result.stdout.toString("utf8"))
  if (probe.os === undefined) {
    return { ok: false, exitCode: result.exitCode, latencyMs: Date.now() - started, errorCode: "CONNECTION_LOST", error: "CONNECTION_LOST: probe returned no data", stderr, ...(localMode ? { localHome: homeDir } : {}) }
  }
  return { ok: true, exitCode: 0, probe, latencyMs: Date.now() - started, stderr }
}

export interface ConnectionTestSteps {
  reach: { ok: boolean; latencyMs?: number; error?: string }
  hostKey: {
    ok: boolean
    state: "trusted" | "needs_trust" | "changed" | "error"
    algo?: string
    fingerprint?: string
    pinnedFingerprint?: string
    error?: string
  }
  auth: { ok: boolean; skipped?: boolean; error?: string }
  probe: { ok: boolean; skipped?: boolean; os?: string; arch?: string; home?: string; shell?: string; cwd?: string; latencyMs?: number; error?: string }
}

export interface ConnectionTestResult {
  state: Machine["state"]
  needsTrust: boolean
  steps: ConnectionTestSteps
  health?: MachineHealth
  hostKey?: MachineHostKey
  errorCode?: MachineErrorCode
  error?: string
  localHome?: string
}

async function checkSshHostKey(
  machine: Machine,
  ctrlRoot: string,
  pinned: PinnedHostKey | undefined,
  steps: ConnectionTestSteps,
  hostOverride?: string,
): Promise<{ ok: true; pinned: PinnedHostKey } | { ok: false; result: ConnectionTestResult }> {
  const host = hostOverride ?? (machine.host as string)
  let candidates: HostKeyCandidate[]
  try {
    candidates = await scanHostKeys(host, machine.port ?? 22)
  } catch (error) {
    const failure = isMachineFailure(error) ? error : machineFailure("MACHINE_OFFLINE", error instanceof Error ? error.message : String(error))
    steps.hostKey = { ok: false, state: "error", error: failure.message, ...(pinned === undefined ? {} : { pinnedFingerprint: pinned.fingerprint }) }
    return { ok: false, result: { state: "offline", needsTrust: false, steps, errorCode: failure.code, error: failure.message } }
  }
  return evaluateHostKeyCandidates(pinned, steps, candidates)
}

function evaluateHostKeyCandidates(
  pinned: PinnedHostKey | undefined,
  steps: ConnectionTestSteps,
  candidates: HostKeyCandidate[],
): { ok: true; pinned: PinnedHostKey } | { ok: false; result: ConnectionTestResult } {
  const current = candidates[0] as HostKeyCandidate
  if (pinned === undefined) {
    steps.hostKey = {
      ok: false,
      state: "needs_trust",
      algo: current.algo,
      fingerprint: current.fingerprint,
      error: "HOST_KEY_UNKNOWN: host key is not trusted yet; confirm it from Machines UI",
    }
    return {
      ok: false,
      result: {
        state: "unknown",
        needsTrust: true,
        steps,
        hostKey: { algo: current.algo, fingerprint: current.fingerprint, trustedAt: "" },
        errorCode: "HOST_KEY_UNKNOWN",
        error: "HOST_KEY_UNKNOWN: host key needs human trust confirmation",
      },
    }
  }
  const matchesPinned = candidates.some((candidate) => candidate.key === pinned.key && candidate.algo === pinned.algo)
  if (!matchesPinned) {
    steps.hostKey = {
      ok: false,
      state: "changed",
      algo: current.algo,
      fingerprint: current.fingerprint,
      pinnedFingerprint: pinned.fingerprint,
      error: "HOST_KEY_CHANGED: host key differs from the trusted fingerprint; connection blocked",
    }
    return {
      ok: false,
      result: {
        state: "host_key_changed",
        needsTrust: false,
        steps,
        errorCode: "HOST_KEY_CHANGED",
        error: "HOST_KEY_CHANGED: host key changed; re-confirm from Machines UI",
      },
    }
  }
  steps.hostKey = { ok: true, state: "trusted", algo: pinned.algo, fingerprint: pinned.fingerprint }
  return { ok: true, pinned }
}

function probeFailureResult(
  probe: SshProbeOutcome,
  steps: ConnectionTestSteps,
  pinned: PinnedHostKey,
): ConnectionTestResult {
  const code = probe.errorCode ?? "CONNECTION_LOST"
  if (isAuthFailureCode(code) || code === "HOST_KEY_CHANGED" || code === "HOST_KEY_UNKNOWN") {
    steps.auth = { ok: false, error: probe.error }
    if (code === "HOST_KEY_CHANGED") {
      steps.hostKey = { ...steps.hostKey, ok: false, state: "changed", error: probe.error }
    }
    return {
      state: isAuthFailureCode(code) ? "auth_failed" : "host_key_changed",
      needsTrust: false,
      steps,
      errorCode: code,
      error: probe.error,
      ...(probe.localHome === undefined ? {} : { localHome: probe.localHome }),
    }
  }
  steps.auth = { ok: false, error: probe.error }
  steps.probe = { ok: false, error: probe.error }
  return { state: "offline", needsTrust: false, steps, errorCode: code, error: probe.error, ...(probe.localHome === undefined ? {} : { localHome: probe.localHome }) }
}

export async function testSshConnection(machine: Machine, ctrlRoot: string, options: { signal?: AbortSignal; timeoutMs?: number; homeDir?: string; env?: NodeJS.ProcessEnv } = {}): Promise<ConnectionTestResult> {
  const steps: ConnectionTestSteps = {
    reach: { ok: false },
    hostKey: { ok: false, state: "error" },
    auth: { ok: false, skipped: true },
    probe: { ok: false, skipped: true },
  }
  if (machine.host === undefined || machine.host === "" || machine.username === undefined || machine.username === "") {
    return { state: "offline", needsTrust: false, steps, errorCode: "MACHINE_UNKNOWN", error: "MACHINE_UNKNOWN: machine host/username is missing" }
  }
  const localMode = machine.credentialRef === LOCAL_SSH_AUTH_REF
  const effectiveProxy = await resolveEffectiveProxy(machine, {
    localAuth: localMode,
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  const pinned = readPinnedHostKey(ctrlRoot, machine)
  let hostKeyCheck: { ok: true; pinned: PinnedHostKey } | { ok: false; result: ConnectionTestResult }
  if (effectiveProxy.hasProxy) {
    const scan = await scanHostKeysForMachine(machine, ctrlRoot, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
      ...(options.env === undefined ? {} : { env: options.env }),
      timeoutMs: options.timeoutMs ?? 15_000,
    })
    if (!scan.ok) {
      const error = scan.error ?? `${scan.errorCode ?? "CONNECTION_LOST"}: SSH connection failed through proxy`
      steps.reach = { ok: false, error }
      steps.hostKey = { ok: false, state: "error", error, ...(pinned === undefined ? {} : { pinnedFingerprint: pinned.fingerprint }) }
      const code = scan.errorCode ?? "CONNECTION_LOST"
      if (isAuthFailureCode(code)) {
        steps.auth = { ok: false, error }
        return { state: "auth_failed", needsTrust: false, steps, errorCode: code, error }
      }
      return { state: "offline", needsTrust: false, steps, errorCode: code, error }
    }
    steps.reach = { ok: true, latencyMs: scan.latencyMs }
    hostKeyCheck = evaluateHostKeyCandidates(pinned, steps, scan.candidates)
  } else {
    const connectHost = localMode
      ? await resolveLocalSshHostname(machine.host, { ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }), ...(options.env === undefined ? {} : { env: options.env }) })
      : machine.host
    const reach = await tcpReach(connectHost, machine.port ?? 22, Math.min(options.timeoutMs ?? 5_000, 8_000))
    steps.reach = { ok: reach.ok, latencyMs: reach.latencyMs, ...(reach.error === undefined ? {} : { error: reach.error }) }
    if (!reach.ok) {
      return { state: "offline", needsTrust: false, steps, errorCode: "MACHINE_OFFLINE", error: `MACHINE_OFFLINE: ${reach.error ?? "cannot reach host"}` }
    }
    hostKeyCheck = await checkSshHostKey(machine, ctrlRoot, pinned, steps, connectHost)
  }
  if (!hostKeyCheck.ok) return hostKeyCheck.result
  const probe = await probeSshMachine(machine, ctrlRoot, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.env === undefined ? {} : { env: options.env }),
    pinned: true,
    proxyActive: effectiveProxy.hasProxy,
  })
  if (!probe.ok) return probeFailureResult(probe, steps, hostKeyCheck.pinned)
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
  return {
    state: "online",
    needsTrust: false,
    steps,
    health,
    hostKey: { algo: hostKeyCheck.pinned.algo, fingerprint: hostKeyCheck.pinned.fingerprint, trustedAt: new Date().toISOString() },
  }
}

export function sshErrorText(error: unknown): string {
  if (isMachineFailure(error)) return error.message
  return error instanceof Error ? error.message : String(error)
}
