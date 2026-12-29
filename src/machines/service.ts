import { randomUUID } from "node:crypto"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import type { Machine, MachineHealth, MachineHostKey, MachineProxy, MachineState } from "../shared/machine-types.ts"
import {
  LOCAL_MACHINE_ID,
  LOCAL_SSH_AUTH_REF,
  localMachine,
  maskFingerprint,
} from "../shared/machine-types.ts"
import { parseStoredRoleMachines } from "../shared/role-machines.ts"
import {
  deleteMachineCredential,
  ensureMachinesDirs,
  knownHostsAlias,
  knownHostsFile,
  machineCredentialRef,
  machineProxyPasswordRef,
  readMachineCredential,
  writeMachineCredential,
} from "./secrets.ts"
import {
  ensureKnownHostsDir,
  formatKnownHostsLine,
  isAuthFailureCode,
  isMachineFailure,
  knownHostsEntryName,
  probeSshMachine,
  readPinnedHostKey,
  scanHostKeysForMachine,
  testSshConnection,
  writeKnownHostsEntry,
} from "./ssh.ts"
import { proxyEquals, proxySummaryForAudit } from "./proxy.ts"
import {
  MachineError,
  activeFocusesOnMachine,
  getRemoteMachineFromDb,
  isRecord,
  listRemoteMachinesFromDb,
  machineView,
  machineRowByName,
  recordMachineAudit,
  rejectUnknown,
  rolesReferencingMachine,
} from "./service-store.ts"
import type { RoleMachineRef } from "./service-store.ts"
import {
  isUniqueNameError,
  parseAuthInput,
  parseBoolean,
  parseHost,
  parseMachinePolicyInput,
  parseName,
  parsePort,
  parseProxy,
  parseTags,
  parseUsername,
} from "./service-parse.ts"
import type { ParsedAuth } from "./service-parse.ts"
import { testMachineDraft } from "./draft-test.ts"
import { createMachineMetricsCollector, type MachineMetricsCollector, type MachineMetricsPayload } from "./metrics.ts"
import { PortForwardService } from "./port-forward-service.ts"
import type { PortForwardManager } from "./port-forward-manager.ts"
import {
  encryptedPrivateKey,
  importSshConfigIdentity,
  looksLikePrivateKey,
  parseSshConfigText,
  readSshConfig,
  SshConfigImportError,
  sshConfigHome,
  type SshConfigInventory,
} from "./ssh-config.ts"
export {
  MachineError,
  activeFocusesOnMachine,
  getRemoteMachineFromDb,
  listRemoteMachinesFromDb,
  machineView,
  recordMachineAudit,
  resolveMachineFromDb,
  rolesReferencingMachine,
} from "./service-store.ts"
export type { MachineAuditInput, RoleMachineRef } from "./service-store.ts"

export interface MachineServiceOptions {
  db: DatabaseSync
  ctrlRoot: string
  homeDir?: string
  now?: () => Date
  metrics?: MachineMetricsCollector
  portForwards?: PortForwardManager
}

export interface MachineCredentialInput {
  privateKey?: string
  key?: string
  value?: string
  ref?: string
  type?: string
}

const MAX_PRIVATE_KEY_BYTES = 128 * 1024

function sshConfigError(error: SshConfigImportError): MachineError {
  const code = `machines.error-${error.code.toLowerCase().replaceAll("_", "-")}`
  return new MachineError(error.status, error.message, { code })
}

export class MachineService {
  private readonly db: DatabaseSync
  private readonly ctrlRoot: string
  private readonly homeDir: string
  private readonly now: () => Date
  private readonly metricsCollector: MachineMetricsCollector
  readonly forwards: PortForwardService

  constructor(options: MachineServiceOptions) {
    this.db = options.db
    this.ctrlRoot = options.ctrlRoot
    this.homeDir = options.homeDir ?? sshConfigHome(process.env)
    this.now = options.now ?? (() => new Date())
    this.metricsCollector = options.metrics ?? createMachineMetricsCollector({ ctrlRoot: this.ctrlRoot, homeDir: this.homeDir })
    this.forwards = new PortForwardService({
      db: this.db,
      ctrlRoot: this.ctrlRoot,
      ...(options.portForwards === undefined ? {} : { manager: options.portForwards }),
      now: () => this.now(),
      getOrThrow: (ref) => this.getOrThrow(ref),
    })
  }

  private stamp(): string {
    return this.now().toISOString()
  }

  list(): Array<Record<string, unknown>> {
    const local = machineView(localMachine(), this.ctrlRoot, {
      roles: this.rolesFor(localMachine()),
    })
    const remote = this.remoteMachines().map((machine) =>
      machineView(machine, this.ctrlRoot, { roles: this.rolesFor(machine) }),
    )
    return [local, ...remote]
  }

  remoteMachines(): Machine[] {
    return listRemoteMachinesFromDb(this.db)
  }

  get(ref: string): Machine | undefined {
    const key = ref.trim()
    if (key === LOCAL_MACHINE_ID || key === "local" || key === "本机") return localMachine()
    return getRemoteMachineFromDb(this.db, key)
  }

  getOrThrow(ref: string): Machine {
    const machine = this.get(ref)
    if (machine === undefined) throw new MachineError(404, `machine not found: ${ref}`)
    return machine
  }

  view(ref: string, options: { detail?: boolean } = {}): Record<string, unknown> {
    const machine = this.getOrThrow(ref)
    const view = machineView(machine, this.ctrlRoot, { ...options, roles: this.rolesFor(machine) })
    if (options.detail === true) view.forwards = this.forwards.viewsFor(machine)
    return view
  }

  rolesFor(machine: Machine): RoleMachineRef[] {
    if (machine.kind === "local") {
      try {
        const rows = this.db.prepare("SELECT id, name FROM roles ORDER BY name ASC").all() as Array<{
          id: unknown
          name: unknown
        }>
        return rows.map((row) => ({ id: String(row.id), name: String(row.name) }))
      } catch {
        return []
      }
    }
    return rolesReferencingMachine(this.db, machine)
  }

  create(input: unknown, actor = "human"): Record<string, unknown> {
    if (!isRecord(input)) throw new MachineError(400, "machine must be a JSON object")
    rejectUnknown(input, ["name", "kind", "host", "port", "username", "auth", "proxy", "tags", "policy"], "machine")
    const kind = input.kind === undefined ? "ssh" : input.kind
    if (kind !== "ssh") throw new MachineError(400, "kind must be ssh in P1 (relay is P3)")
    const name = parseName(input.name)
    if (machineRowByName(this.db, name) !== undefined) throw new MachineError(409, `machine name already exists: ${name}`)
    const host = parseHost(input.host)
    const port = parsePort(input.port)
    const username = parseUsername(input.username)
    const tags = parseTags(input.tags)
    const policy = parseMachinePolicyInput(input.policy)
    const resolvedAuth = this.resolveCreateAuth(input.auth)
    const auth = resolvedAuth.auth
    const parsedProxy = input.proxy === undefined ? { proxy: resolvedAuth.proxy } : parseProxy(input.proxy)
    const proxy = parsedProxy.proxy
    const id = `mach-${randomUUID()}`
    const stamp = this.stamp()
    let credentialRef: string | null = null
    if (auth.type === "key") {
      credentialRef = machineCredentialRef(id)
      writeMachineCredential(this.ctrlRoot, credentialRef, auth.privateKey as string)
    } else if (auth.type === "secret-ref") {
      credentialRef = auth.ref as string
    } else if (auth.type === "local") {
      credentialRef = LOCAL_SSH_AUTH_REF
    }
    if (proxy?.type === "socks5" && parsedProxy.password !== undefined && parsedProxy.password !== "") {
      writeMachineCredential(this.ctrlRoot, machineProxyPasswordRef(id), parsedProxy.password)
    }
    try {
      this.db
        .prepare(
          `INSERT INTO machines (id, name, kind, host, port, username, credential_ref, proxy_json, tags_json, policy_json, state, health_json, host_key_json, created_at, updated_at)
           VALUES (?, ?, 'ssh', ?, ?, ?, ?, ?, ?, ?, 'unknown', NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          name,
          host,
          port,
          username,
          credentialRef,
          JSON.stringify(proxy ?? {}),
          JSON.stringify(tags),
          JSON.stringify(policy),
          stamp,
          stamp,
        )
    } catch (error) {
      if (isUniqueNameError(error)) throw new MachineError(409, `machine name already exists: ${name}`)
      if (credentialRef === machineCredentialRef(id)) deleteMachineCredential(this.ctrlRoot, credentialRef)
      deleteMachineCredential(this.ctrlRoot, machineProxyPasswordRef(id))
      throw error
    }
    recordMachineAudit(this.db, { machineId: id, actor, action: "create", detail: { name, host, port, username, authType: auth.type, ...(proxy === undefined ? {} : { proxyType: proxySummaryForAudit(proxy) }) } })
    return this.view(id, { detail: true })
  }

  private resolveCreateAuth(raw: unknown): { auth: ParsedAuth; proxy?: MachineProxy } {
    if (isRecord(raw) && raw.type === "ssh-config-key") {
      const candidateId = typeof raw.candidateId === "string" ? raw.candidateId.trim() : ""
      if (candidateId === "") throw new MachineError(400, "auth.candidateId is required for auth.type=ssh-config-key")
      const rawIndex = raw.identityFileIndex
      const identityFileIndex = rawIndex === undefined ? 0 : rawIndex
      if (typeof identityFileIndex !== "number" || !Number.isInteger(identityFileIndex) || identityFileIndex < 0) {
        throw new MachineError(400, "auth.identityFileIndex must be a non-negative integer")
      }
      try {
        const imported = importSshConfigIdentity({ homeDir: this.homeDir, candidateId, identityFileIndex })
        this.validatePrivateKey(raw, imported.privateKey, true)
        return { auth: { type: "key", privateKey: imported.privateKey }, ...(imported.proxy === undefined ? {} : { proxy: imported.proxy }) }
      } catch (error) {
        if (error instanceof SshConfigImportError) throw sshConfigError(error)
        throw error
      }
    }
    const parsed = parseAuthInput(raw, true) ?? { type: "agent" }
    if (parsed.type === "key") this.validatePrivateKey(raw, parsed.privateKey as string)
    return { auth: parsed }
  }

  private validatePrivateKey(raw: unknown, privateKey: string, requireFormat = false): void {
    if (Buffer.byteLength(privateKey, "utf8") > MAX_PRIVATE_KEY_BYTES) {
      throw new MachineError(400, "private key is too large", { code: "machines.error-ssh-config-identity-too-large" })
    }
    if (!requireFormat && (!isRecord(raw) || raw.source !== "local-file")) return
    if (privateKey.trim() === "") {
      throw new MachineError(400, "private key is empty", { code: "machines.error-ssh-config-identity-empty" })
    }
    if (!looksLikePrivateKey(privateKey)) {
      throw new MachineError(400, "private key does not look like a private key", { code: "machines.error-ssh-config-identity-not-key" })
    }
    if (encryptedPrivateKey(privateKey)) {
      throw new MachineError(400, "encrypted private keys are not supported; decrypt the key first", { code: "machines.error-ssh-config-identity-encrypted" })
    }
  }

  private uniqueCandidateName(base: string, taken: Set<string>): string {
    if (!taken.has(base)) return base
    for (let index = 2; index < 1000; index += 1) {
      const suffix = `-${index}`
      const stem = Array.from(base).slice(0, Math.max(1, 80 - suffix.length)).join("")
      const next = `${stem}${suffix}`
      if (!taken.has(next)) return next
    }
    return base
  }

  private annotateSshCandidates(inventory: SshConfigInventory): {
    candidates: Array<Record<string, unknown>>
    warnings: SshConfigInventory["warnings"]
  } {
    const existing = this.remoteMachines()
    const names = new Set(existing.map((machine) => machine.name))
    const candidates = inventory.candidates.map((candidate) => {
      const name = this.uniqueCandidateName(candidate.name, names)
      names.add(name)
      const duplicate = candidate.user === ""
        ? undefined
        : existing.find((machine) =>
            (machine.host ?? "").toLowerCase() === candidate.host.toLowerCase() &&
            (machine.port ?? 22) === candidate.port &&
            machine.username === candidate.user,
          )
      return {
        ...candidate,
        name,
        ...(duplicate === undefined ? {} : { duplicateOf: { id: duplicate.id, name: duplicate.name } }),
      }
    })
    return { candidates, warnings: inventory.warnings }
  }

  sshConfigCandidates(container = false): Record<string, unknown> {
    const inventory = readSshConfig(this.homeDir)
    const annotated = this.annotateSshCandidates(inventory)
    return {
      source: { ...inventory.source, kind: "server", container },
      candidates: annotated.candidates,
      warnings: annotated.warnings,
    }
  }

  sshConfigCandidatesFromText(text: unknown, origin: unknown): Record<string, unknown> {
    if (typeof text !== "string") {
      throw new MachineError(400, "SSH config text must be a string", { code: "machines.error-ssh-config-text-invalid" })
    }
    const resolvedOrigin = origin === undefined ? "file" : origin
    if (resolvedOrigin !== "file" && resolvedOrigin !== "paste") {
      throw new MachineError(400, "SSH config origin must be file or paste", { code: "machines.error-ssh-config-text-invalid" })
    }
    let inventory: SshConfigInventory
    try {
      inventory = parseSshConfigText(text, resolvedOrigin)
    } catch (error) {
      if (error instanceof SshConfigImportError) throw sshConfigError(error)
      throw error
    }
    const annotated = this.annotateSshCandidates(inventory)
    return {
      source: { ...inventory.source, container: false },
      candidates: annotated.candidates,
      warnings: annotated.warnings,
    }
  }

  update(ref: string, patch: unknown, actor = "human"): Record<string, unknown> {
    const existing = this.getOrThrow(ref)
    if (existing.kind === "local") throw new MachineError(400, "the built-in local machine cannot be modified")
    if (!isRecord(patch)) throw new MachineError(400, "machine patch must be a JSON object")
    rejectUnknown(patch, ["name", "host", "port", "username", "proxy", "tags", "policy", "disabled", "allowedRoleIds"], "machine patch")
    let nextName = existing.name
    if (patch.name !== undefined) {
      nextName = parseName(patch.name)
      if (nextName !== existing.name && machineRowByName(this.db, nextName) !== undefined) {
        throw new MachineError(409, `machine name already exists: ${nextName}`)
      }
    }
    const nextHost = parseHost(patch.host === undefined ? existing.host ?? "" : patch.host)
    const nextPort = patch.port === undefined ? existing.port ?? 22 : parsePort(patch.port)
    const nextUsername = parseUsername(patch.username === undefined ? existing.username ?? "" : patch.username)
    const nextTags = patch.tags === undefined ? existing.tags : parseTags(patch.tags)
    let nextPolicy = existing.policy
    if (patch.policy !== undefined) nextPolicy = parseMachinePolicyInput(patch.policy)
    if (patch.disabled !== undefined) {
      nextPolicy = { ...nextPolicy, disabled: parseBoolean(patch.disabled, "disabled") }
    }
    if (patch.allowedRoleIds !== undefined) {
      if (!Array.isArray(patch.allowedRoleIds)) throw new MachineError(400, "allowedRoleIds must be an array")
      nextPolicy = {
        ...nextPolicy,
        allowedRoleIds: [...new Set(patch.allowedRoleIds.map((entry) => {
          if (typeof entry !== "string" || entry.trim() === "") throw new MachineError(400, "allowedRoleIds must contain non-empty strings")
          return entry.trim()
        }))],
      }
    }
    const parsedProxy = patch.proxy === undefined ? undefined : parseProxy(patch.proxy)
    const nextProxy = parsedProxy === undefined ? existing.proxy : parsedProxy.proxy
    const proxySecretChanged = parsedProxy !== undefined && parsedProxy.proxy?.type === "socks5" && Object.keys(parsedProxy).some((key) => key !== "proxy")
    const proxyChanged = !proxyEquals(nextProxy, existing.proxy) || proxySecretChanged
    const hostChanged = nextHost !== existing.host || nextPort !== existing.port
    const endpointChanged = hostChanged || proxyChanged
    const state = nextPolicy.disabled ? "disabled" : endpointChanged || existing.state === "disabled" ? "unknown" : existing.state
    const hostKeyJson: string | null = hostChanged ? null : existing.hostKey === undefined ? null : JSON.stringify(existing.hostKey) ?? null
    const healthJson: string | null = endpointChanged ? null : existing.health === undefined ? null : JSON.stringify(existing.health) ?? null
    if (hostChanged) this.removeKnownHostsEntry(existing)
    const stamp = this.stamp()
    const nextForwards = nextPolicy.disabled ? [] : existing.forwards ?? []
    try {
      this.db
        .prepare(
          `UPDATE machines SET name = ?, host = ?, port = ?, username = ?, proxy_json = ?, tags_json = ?, policy_json = ?, forwards_json = ?, state = ?, health_json = ?, host_key_json = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          nextName,
          nextHost,
          nextPort,
          nextUsername,
          JSON.stringify(nextProxy ?? {}),
          JSON.stringify(nextTags),
          JSON.stringify(nextPolicy),
          JSON.stringify(nextForwards),
          state,
          healthJson,
          hostKeyJson,
          stamp,
          existing.id,
        )
    } catch (error) {
      if (isUniqueNameError(error)) throw new MachineError(409, `machine name already exists: ${nextName}`)
      throw error
    }
    if (parsedProxy !== undefined) {
      if (nextProxy?.type !== "socks5" || parsedProxy.password === "") {
        deleteMachineCredential(this.ctrlRoot, machineProxyPasswordRef(existing.id))
      } else if (parsedProxy.password !== undefined) {
        writeMachineCredential(this.ctrlRoot, machineProxyPasswordRef(existing.id), parsedProxy.password)
      }
    }
    recordMachineAudit(this.db, { machineId: existing.id, actor, action: "update", detail: { fields: Object.keys(patch), hostChanged, ...(proxyChanged ? { proxyChanged: true } : {}) } })
    this.forwards.afterMachineUpdate(existing.id, { endpointChanged: endpointChanged || nextUsername !== existing.username, disabledChanged: existing.policy.disabled !== nextPolicy.disabled })
    return this.view(existing.id, { detail: true })
  }

  private removeKnownHostsEntry(machine: Machine): void {
    const file = knownHostsFile(this.ctrlRoot)
    let text = ""
    try {
      text = readFileSync(file, "utf8")
    } catch {
      return
    }
    const alias = knownHostsAlias(machine.id)
    const entryName = knownHostsEntryName(machine)
    const lines = text.split(/\r?\n/u).filter((line) => {
      const parts = line.trim().split(/\s+/u)
      if (parts.length < 3) return false
      return parts[0] !== alias && parts[0] !== entryName
    })
    try {
      writeFileSync(file, `${lines.join("\n").trimEnd()}${lines.length === 0 ? "" : "\n"}`, { mode: 0o600 })
      chmodSync(file, 0o600)
    } catch {}
  }

  delete(ref: string, actor = "human"): { deleted: true; id: string; name: string } {
    const machine = this.getOrThrow(ref)
    if (machine.kind === "local") throw new MachineError(400, "the built-in local machine cannot be deleted")
    const roles = rolesReferencingMachine(this.db, machine)
    const focuses = activeFocusesOnMachine(this.db, machine.id)
    if (roles.length > 0 || focuses.length > 0) {
      throw new MachineError(409, `machine ${machine.name} is still referenced`, {
        roles,
        focuses,
      })
    }
    this.db.prepare("DELETE FROM machines WHERE id = ?").run(machine.id)
    deleteMachineCredential(this.ctrlRoot, machine.credentialRef)
    deleteMachineCredential(this.ctrlRoot, machineProxyPasswordRef(machine.id))
    this.removeKnownHostsEntry(machine)
    recordMachineAudit(this.db, { machineId: machine.id, actor, action: "delete", detail: { name: machine.name } })
    this.forwards.afterMachineDelete(machine)
    return { deleted: true, id: machine.id, name: machine.name }
  }

  setCredential(ref: string, input: unknown, actor = "human"): Record<string, unknown> {
    const machine = this.getOrThrow(ref)
    if (machine.kind === "local") throw new MachineError(400, "the built-in local machine has no credential")
    if (!isRecord(input)) throw new MachineError(400, "credential body must be a JSON object")
    const type = typeof input.type === "string" ? input.type : undefined
    let nextRef: string | null = machine.credentialRef ?? null
    if (type === "agent") {
      nextRef = null
    } else if (type === "local") {
      nextRef = LOCAL_SSH_AUTH_REF
    } else if (type === "secret-ref") {
      if (typeof input.ref !== "string" || !input.ref.startsWith("secret://")) {
        throw new MachineError(400, "credential ref must start with secret://")
      }
      nextRef = input.ref
    } else {
      const raw = input.privateKey ?? input.key ?? input.value
      if (typeof raw !== "string" || raw.trim() === "") {
        throw new MachineError(400, "privateKey is required to import a key")
      }
      this.validatePrivateKey(input, raw, true)
      nextRef = machineCredentialRef(machine.id)
      writeMachineCredential(this.ctrlRoot, nextRef, raw)
    }
    const previousManagedRef = machine.credentialRef === machineCredentialRef(machine.id) ? machine.credentialRef : undefined
    if (previousManagedRef !== undefined && nextRef !== previousManagedRef) {
      deleteMachineCredential(this.ctrlRoot, previousManagedRef)
    }
    const stamp = this.stamp()
    this.db
      .prepare("UPDATE machines SET credential_ref = ?, state = ?, updated_at = ? WHERE id = ?")
      .run(nextRef, machine.policy.disabled ? "disabled" : "unknown", stamp, machine.id)
    recordMachineAudit(this.db, {
      machineId: machine.id,
      actor,
      action: "credential",
      detail: { authType: nextRef === null ? "agent" : nextRef === LOCAL_SSH_AUTH_REF ? "local" : "key" },
    })
    this.forwards.afterCredentialChange(machine.id)
    return this.view(machine.id, { detail: true })
  }

  private updateTestState(
    machine: Machine,
    state: MachineState,
    health: MachineHealth | undefined,
    hostKey: MachineHostKey | undefined,
  ): void {
    const nextState = machine.policy.disabled ? "disabled" : state
    const stamp = this.stamp()
    this.db
      .prepare("UPDATE machines SET state = ?, health_json = ?, host_key_json = ?, updated_at = ? WHERE id = ?")
      .run(
        nextState,
        health === undefined ? null : JSON.stringify(health),
        hostKey === undefined ? null : JSON.stringify(hostKey),
        stamp,
        machine.id,
      )
  }

  async test(ref: string, actor = "human", options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    const machine = this.getOrThrow(ref)
    if (machine.kind === "local") {
      return {
        ok: true,
        state: "online",
        needsTrust: false,
        steps: {
          reach: { ok: true, latencyMs: 0 },
          hostKey: { ok: true, state: "trusted" },
          auth: { ok: true },
          probe: { ok: true, os: process.platform, arch: process.arch, home: "", shell: "", latencyMs: 0 },
        },
      }
    }
    if (machine.policy.disabled) {
      recordMachineAudit(this.db, { machineId: machine.id, actor, action: "test", ok: false, detail: { error: "MACHINE_DISABLED" } })
      return {
        ok: false,
        state: "disabled",
        needsTrust: false,
        errorCode: "MACHINE_DISABLED",
        error: "MACHINE_DISABLED: machine is disabled",
        steps: { reach: { ok: false }, hostKey: { ok: false, state: "error" }, auth: { ok: false, skipped: true }, probe: { ok: false, skipped: true } },
      }
    }
    const result = await testSshConnection(machine, this.ctrlRoot, { ...options, homeDir: this.homeDir })
    let nextHostKey = machine.hostKey
    if (result.steps.hostKey.state === "trusted" && result.steps.hostKey.fingerprint !== undefined) {
      nextHostKey = {
        algo: result.steps.hostKey.algo ?? "unknown",
        fingerprint: result.steps.hostKey.fingerprint,
        trustedAt: machine.hostKey?.fingerprint === result.steps.hostKey.fingerprint ? machine.hostKey.trustedAt : this.stamp(),
      }
    }
    if (result.state === "online" || result.state === "auth_failed" || result.state === "host_key_changed" || result.state === "offline") {
      this.updateTestState(machine, result.state, result.health ?? machine.health, nextHostKey)
    } else if (result.state === "unknown") {
      this.db.prepare("UPDATE machines SET state = ?, updated_at = ? WHERE id = ?").run("unknown", this.stamp(), machine.id)
    }
    recordMachineAudit(this.db, {
      machineId: machine.id,
      actor,
      action: "test",
      ok: result.state === "online",
      detail: {
        state: result.state,
        needsTrust: result.needsTrust,
        ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      },
    })
    if (result.state === "online") this.forwards.afterMachineAvailable(machine.id)
    return {
      ok: result.state === "online",
      state: result.state,
      needsTrust: result.needsTrust,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(result.localHome === undefined ? {} : { localHome: result.localHome }),
      steps: result.steps,
      ...(result.steps.hostKey.fingerprint === undefined
        ? {}
        : {
            fingerprint: result.steps.hostKey.fingerprint,
            algo: result.steps.hostKey.algo,
          }),
      ...(result.steps.hostKey.pinnedFingerprint === undefined ? {} : { pinnedFingerprint: result.steps.hostKey.pinnedFingerprint }),
      machine: this.view(machine.id, { detail: true }),
    }
  }

  async testDraft(input: unknown, options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    if (!isRecord(input)) throw new MachineError(400, "draft test must be a JSON object")
    const rawId = typeof input.machineId === "string" ? input.machineId.trim() : ""
    if (input.machineId !== undefined && (typeof input.machineId !== "string" || rawId === "")) {
      throw new MachineError(400, "machineId must be a non-empty string")
    }
    let existing: Machine | undefined
    if (rawId !== "") {
      existing = this.getOrThrow(rawId)
      if (existing.kind === "local") throw new MachineError(400, "the built-in local machine needs no connection test")
    }
    return await testMachineDraft(input, existing, {
      ctrlRoot: this.ctrlRoot,
      homeDir: this.homeDir,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  }

  async trust(ref: string, input: unknown, actor = "human"): Promise<Record<string, unknown>> {
    const machine = this.getOrThrow(ref)
    if (machine.kind === "local") throw new MachineError(400, "the built-in local machine has no host key")
    if (!isRecord(input)) throw new MachineError(400, "trust body must be a JSON object")
    const fingerprint = typeof input.fingerprint === "string" ? input.fingerprint.trim() : ""
    if (fingerprint === "") throw new MachineError(400, "fingerprint is required and must exactly match the tested fingerprint")
    const replace = input.replace === true
    if (machine.host === undefined) throw new MachineError(400, "machine host is missing")
    const scan = await scanHostKeysForMachine(machine, this.ctrlRoot, { homeDir: this.homeDir })
    if (!scan.ok) {
      throw new MachineError(502, scan.error ?? "host key scan failed", {
        errorCode: scan.errorCode ?? "MACHINE_OFFLINE",
      })
    }
    const candidates = scan.candidates
    const candidate = candidates.find((entry) => entry.fingerprint === fingerprint)
    if (candidate === undefined) {
      throw new MachineError(409, "fingerprint does not match the host key currently presented by the machine", {
        errorCode: "HOST_KEY_CHANGED",
        currentFingerprint: candidates[0]?.fingerprint,
      })
    }
    const pinned = readPinnedHostKey(this.ctrlRoot, machine)
    if (pinned !== undefined && pinned.fingerprint !== candidate.fingerprint && !replace) {
      throw new MachineError(409, "HOST_KEY_CHANGED: machine host key changed; confirm replace=true to re-trust the new key", {
        errorCode: "HOST_KEY_CHANGED",
        pinnedFingerprint: pinned.fingerprint,
        currentFingerprint: candidate.fingerprint,
      })
    }
    ensureMachinesDirs(this.ctrlRoot)
    ensureKnownHostsDir(this.ctrlRoot)
    writeKnownHostsEntry(this.ctrlRoot, machine, candidate)
    const trustedAt = this.stamp()
    const hostKey: MachineHostKey = { algo: candidate.algo, fingerprint: candidate.fingerprint, trustedAt }
    this.db
      .prepare("UPDATE machines SET host_key_json = ?, state = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(hostKey), machine.policy.disabled ? "disabled" : "unknown", trustedAt, machine.id)
    recordMachineAudit(this.db, {
      machineId: machine.id,
      actor,
      action: pinned !== undefined && pinned.fingerprint !== candidate.fingerprint ? "retrust" : "trust",
      detail: { algo: candidate.algo, fingerprint: candidate.fingerprint, replaced: replace },
    })
    this.forwards.afterMachineAvailable(machine.id)
    return {
      ok: true,
      trusted: true,
      algo: candidate.algo,
      fingerprint: candidate.fingerprint,
      knownHostsLine: formatKnownHostsLine(machine, candidate).trimEnd(),
      machine: this.view(machine.id, { detail: true }),
    }
  }

  async probe(ref: string): Promise<Record<string, unknown>> {
    const machine = this.getOrThrow(ref)
    if (machine.kind === "local") {
      return { ok: true, os: process.platform, arch: process.arch, home: "", shell: "", latencyMs: 0 }
    }
    if (machine.policy.disabled) {
      return { ok: false, errorCode: "MACHINE_DISABLED", error: "MACHINE_DISABLED: machine is disabled" }
    }
    const pinned = readPinnedHostKey(this.ctrlRoot, machine)
    if (pinned === undefined) {
      return { ok: false, errorCode: "HOST_KEY_UNKNOWN", error: "HOST_KEY_UNKNOWN: trust the host key first" }
    }
    const outcome = await probeSshMachine(machine, this.ctrlRoot, { pinned: true, homeDir: this.homeDir })
    if (!outcome.ok) {
      const state = outcome.errorCode === "HOST_KEY_CHANGED" ? "host_key_changed" : isAuthFailureCode(outcome.errorCode) ? "auth_failed" : outcome.errorCode === "MACHINE_OFFLINE" ? "offline" : machine.state
      if (state !== machine.state) this.db.prepare("UPDATE machines SET state = ?, updated_at = ? WHERE id = ?").run(state, this.stamp(), machine.id)
      recordMachineAudit(this.db, { machineId: machine.id, actor: "human", action: "probe", ok: false, detail: { errorCode: outcome.errorCode ?? "UNKNOWN" } })
      return { ok: false, errorCode: outcome.errorCode, error: outcome.error, latencyMs: outcome.latencyMs, ...(outcome.localHome === undefined ? {} : { localHome: outcome.localHome }) }
    }
    const health: MachineHealth = {
      checkedAt: this.stamp(),
      latencyMs: outcome.latencyMs,
      ...(outcome.probe?.os === undefined ? {} : { os: outcome.probe.os }),
      ...(outcome.probe?.arch === undefined ? {} : { arch: outcome.probe.arch }),
      ...(outcome.probe?.home === undefined ? {} : { home: outcome.probe.home }),
      ...(outcome.probe?.shell === undefined ? {} : { shell: outcome.probe.shell }),
      ...(outcome.probe?.cwd === undefined ? {} : { cwd: outcome.probe.cwd }),
    }
    this.db
      .prepare("UPDATE machines SET state = ?, health_json = ?, updated_at = ? WHERE id = ?")
      .run("online", JSON.stringify(health), health.checkedAt, machine.id)
    recordMachineAudit(this.db, { machineId: machine.id, actor: "human", action: "probe", ok: true, detail: { latencyMs: outcome.latencyMs } })
    this.forwards.afterMachineAvailable(machine.id)
    return {
      ok: true,
      latencyMs: outcome.latencyMs,
      ...(outcome.probe?.os === undefined ? {} : { os: outcome.probe.os }),
      ...(outcome.probe?.arch === undefined ? {} : { arch: outcome.probe.arch }),
      ...(outcome.probe?.home === undefined ? {} : { home: outcome.probe.home }),
      ...(outcome.probe?.shell === undefined ? {} : { shell: outcome.probe.shell }),
      ...(outcome.probe?.cwd === undefined ? {} : { cwd: outcome.probe.cwd }),
    }
  }

  async metrics(ref: string): Promise<MachineMetricsPayload> {
    const machine = this.getOrThrow(ref)
    const sample = await this.metricsCollector.sample(machine)
    return { machineId: machine.id, generatedAt: this.stamp(), ttlMs: this.metricsCollector.ttlMs, ...sample }
  }

  audit(ref: string, limit = 100, offset = 0): Record<string, unknown> {
    const machine = this.getOrThrow(ref)
    const capped = Math.max(1, Math.min(Math.floor(limit), 500))
    const start = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0
    let rows: Array<Record<string, unknown>> = []
    let total = 0
    try {
      const counted = this.db.prepare("SELECT COUNT(*) AS total FROM machine_audit WHERE machine_id = ?").get(machine.id) as { total?: unknown } | undefined
      total = Math.max(0, Math.floor(Number(counted?.total ?? 0)))
      rows = this.db
        .prepare("SELECT id, ts, machine_id, actor, action, detail_json, ok FROM machine_audit WHERE machine_id = ? ORDER BY id DESC LIMIT ? OFFSET ?")
        .all(machine.id, capped, start) as Array<Record<string, unknown>>
    } catch {
      rows = []
      total = 0
    }
    const items = rows.map((row) => {
      let detail: unknown
      if (typeof row.detail_json === "string" && row.detail_json !== "") {
        try {
          detail = JSON.parse(row.detail_json) as unknown
        } catch {
          detail = undefined
        }
      }
      if (isRecord(detail)) {
        const masked: Record<string, unknown> = { ...detail }
        for (const key of ["fingerprint", "currentFingerprint", "pinnedFingerprint"]) {
          if (typeof masked[key] === "string") masked[key] = maskFingerprint(masked[key] as string)
        }
        detail = masked
      }
      return {
        id: Number(row.id),
        ts: String(row.ts),
        actor: String(row.actor),
        action: String(row.action),
        ok: row.ok !== 0 && row.ok !== undefined,
        ...(detail === undefined ? {} : { detail }),
      }
    })
    return { machineId: machine.id, machineName: machine.name, items, total, limit: capped, offset: start }
  }

  verifyRoleMachineAccess(roleId: string | undefined, machine: Machine): { ok: true; role: unknown } | { ok: false; code: string; message: string } {
    if (machine.kind === "local") return { ok: true, role: undefined }
    if (roleId === undefined) return { ok: false, code: "PERMISSION_DENIED", message: "PERMISSION_DENIED: remote focus requires a role with machine binding" }
    let row: Record<string, unknown> | undefined
    try {
      row = this.db.prepare("SELECT * FROM roles WHERE id = ?").get(roleId) as Record<string, unknown> | undefined
    } catch {
      row = undefined
    }
    if (row === undefined) return { ok: false, code: "PERMISSION_DENIED", message: "PERMISSION_DENIED: role no longer exists" }
    const machines = parseStoredRoleMachines(row.machines_json)
    if (machines === undefined || !machines.includes(machine.id)) {
      return { ok: false, code: "PERMISSION_DENIED", message: `PERMISSION_DENIED: role ${String(row.name)} is not bound to machine ${machine.name}` }
    }
    if (machine.policy.disabled) return { ok: false, code: "MACHINE_DISABLED", message: "MACHINE_DISABLED: machine is disabled" }
    if (machine.policy.allowedRoleIds.length > 0 && !machine.policy.allowedRoleIds.includes(roleId)) {
      return { ok: false, code: "PERMISSION_DENIED", message: "PERMISSION_DENIED: machine allowedRoleIds does not include this role" }
    }
    return { ok: true, role: { id: String(row.id), name: String(row.name) } }
  }
}

export function machineCredentialExists(ctrlRoot: string, machine: Machine): boolean {
  return readMachineCredential(ctrlRoot, machine.credentialRef) !== undefined
}
