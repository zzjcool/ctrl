import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { Machine, MachineForward, PortForwardRuntime } from "../shared/machine-types.ts"
import { MACHINE_FORWARDS_MAX } from "../shared/machine-types.ts"
import {
  DEFAULT_FORWARD_TARGET_HOST,
  parseForwardLocalPortSpec,
  parseStoredForwards,
  validateForwardAutoStart,
  validateForwardLabel,
  validateForwardTargetHost,
  validateForwardTargetPort,
} from "./port-forward-config.ts"
import { forwardRuntimeStopped, forwardViewOf, type PortForwardManager } from "./port-forward-manager.ts"
import { allocateForwardLocalPort, assertLocalPortAvailable, withForwardLock } from "./port-forward-ports.ts"
import { MachineError, isRecord, recordMachineAudit, rejectUnknown } from "./service-store.ts"

export interface PortForwardServiceOptions {
  db: DatabaseSync
  ctrlRoot: string
  manager?: PortForwardManager
  now: () => Date
  getOrThrow: (ref: string) => Machine
}

function forwardAuditDetail(forward: MachineForward, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    forwardId: forward.id,
    ...(forward.label === undefined ? {} : { label: forward.label }),
    localPort: forward.localPort,
    targetHost: forward.targetHost,
    targetPort: forward.targetPort,
    autoStart: forward.autoStart,
    ...extra,
  }
}

function parseField<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new MachineError(400, result.error)
  return result.value
}

function requireConfigMachine(machine: Machine): Machine {
  if (machine.kind !== "ssh") throw new MachineError(400, "local machine does not support port forwards")
  if (machine.policy.disabled) throw new MachineError(409, "MACHINE_DISABLED: machine is disabled", { errorCode: "MACHINE_DISABLED" })
  return machine
}

function requireForward(machine: Machine, forwardId: string): MachineForward {
  const forward = parseStoredForwards(machine.forwards).find((item) => item.id === forwardId)
  if (forward === undefined) throw new MachineError(404, `port forward not found: ${forwardId}`)
  return forward
}

export class PortForwardService {
  private readonly db: DatabaseSync
  private readonly manager: PortForwardManager | undefined
  private readonly now: () => Date
  private readonly getOrThrow: (ref: string) => Machine

  constructor(options: PortForwardServiceOptions) {
    this.db = options.db
    this.manager = options.manager
    this.now = options.now
    this.getOrThrow = options.getOrThrow
  }

  private stamp(): string {
    return this.now().toISOString()
  }

  private runtimeFor(machine: Machine, forward: MachineForward, fallback?: PortForwardRuntime): PortForwardRuntime {
    if (fallback !== undefined) return fallback
    if (this.manager !== undefined) return this.manager.runtime(machine.id, forward.id)
    return forwardRuntimeStopped(machine.updatedAt || this.stamp())
  }

  private viewOf(machine: Machine, forward: MachineForward, fallback?: PortForwardRuntime): Record<string, unknown> {
    return forwardViewOf(forward, this.runtimeFor(machine, forward, fallback))
  }

  viewsFor(machine: Machine): Array<Record<string, unknown>> {
    return parseStoredForwards(machine.forwards).map((forward) => this.viewOf(machine, forward))
  }

  private saveForwards(machineId: string, forwards: MachineForward[]): void {
    this.db
      .prepare("UPDATE machines SET forwards_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(forwards), this.stamp(), machineId)
  }

  async create(ref: string, input: unknown, actor = "human"): Promise<Record<string, unknown>> {
    if (!isRecord(input)) throw new MachineError(400, "forward must be a JSON object")
    rejectUnknown(input, ["label", "localPort", "targetHost", "targetPort", "autoStart"], "forward")
    const machine = requireConfigMachine(this.getOrThrow(ref))
    const label = parseField(validateForwardLabel(input.label))
    const targetHost = parseField(validateForwardTargetHost(input.targetHost))
    const targetPort = parseField(validateForwardTargetPort(input.targetPort))
    const autoStart = parseField(validateForwardAutoStart(input.autoStart))
    const portSpec = parseField(parseForwardLocalPortSpec(input.localPort))
    const created = await withForwardLock(this.db, async () => {
      const fresh = requireConfigMachine(this.getOrThrow(ref))
      const existing = parseStoredForwards(fresh.forwards)
      if (existing.length >= MACHINE_FORWARDS_MAX) {
        throw new MachineError(409, `machine allows at most ${MACHINE_FORWARDS_MAX} port forwards`)
      }
      let localPort: number
      if (portSpec.kind === "port") {
        await assertLocalPortAvailable(this.db, portSpec.port, { machineId: fresh.id })
        localPort = portSpec.port
      } else {
        localPort = await allocateForwardLocalPort(this.db)
      }
      const forward: MachineForward = {
        id: `fwd-${randomUUID()}`,
        ...(label === undefined ? {} : { label }),
        localPort,
        targetHost: targetHost || DEFAULT_FORWARD_TARGET_HOST,
        targetPort,
        autoStart,
      }
      this.saveForwards(fresh.id, [...existing, forward])
      recordMachineAudit(this.db, {
        machineId: fresh.id,
        actor,
        action: "forward.create",
        detail: forwardAuditDetail(forward),
      })
      return { machine: fresh, forward }
    })
    if (this.manager !== undefined && autoStart) {
      void this.manager.startForward(machine.id, created.forward.id, { actor, reason: "autostart", wait: false }).catch(() => {})
    }
    return this.viewOf(machine, created.forward)
  }

  async update(ref: string, forwardId: string, patch: unknown, actor = "human"): Promise<Record<string, unknown>> {
    if (!isRecord(patch)) throw new MachineError(400, "forward patch must be a JSON object")
    rejectUnknown(patch, ["label", "localPort", "targetHost", "targetPort", "autoStart"], "forward patch")
    const machine = requireConfigMachine(this.getOrThrow(ref))
    const update = await withForwardLock(this.db, async () => {
      const fresh = requireConfigMachine(this.getOrThrow(ref))
      const forwards = parseStoredForwards(fresh.forwards)
      const index = forwards.findIndex((item) => item.id === forwardId)
      if (index < 0) throw new MachineError(404, `port forward not found: ${forwardId}`)
      const existing = forwards[index] as MachineForward
      const label = patch.label === undefined ? existing.label : parseField(validateForwardLabel(patch.label))
      const targetHost = patch.targetHost === undefined ? existing.targetHost : parseField(validateForwardTargetHost(patch.targetHost))
      const targetPort = patch.targetPort === undefined ? existing.targetPort : parseField(validateForwardTargetPort(patch.targetPort))
      const autoStart = patch.autoStart === undefined ? existing.autoStart : parseField(validateForwardAutoStart(patch.autoStart))
      const portSpec = parseField(parseForwardLocalPortSpec(patch.localPort))
      let localPort = existing.localPort
      if (portSpec.kind === "auto") {
        localPort = await allocateForwardLocalPort(this.db, new Set([existing.localPort]))
      } else if (portSpec.kind === "port") {
        await assertLocalPortAvailable(this.db, portSpec.port, {
          machineId: fresh.id,
          forwardId: existing.id,
          skipBindProbe: portSpec.port === existing.localPort,
        })
        localPort = portSpec.port
      }
      const next: MachineForward = {
        id: existing.id,
        ...(label === undefined ? {} : { label }),
        localPort,
        targetHost,
        targetPort,
        autoStart,
      }
      const changed = JSON.stringify(next) !== JSON.stringify(existing)
      if (changed) {
        const updated = [...forwards.slice(0, index), next, ...forwards.slice(index + 1)]
        this.saveForwards(fresh.id, updated)
        recordMachineAudit(this.db, {
          machineId: fresh.id,
          actor,
          action: "forward.update",
          detail: forwardAuditDetail(next, { fields: Object.keys(patch) }),
        })
      }
      return { machine: fresh, existing, next, changed }
    })
    let fallback: PortForwardRuntime | undefined
    if (this.manager !== undefined && update.changed) {
      fallback = await this.manager.handleForwardUpdated(machine.id, update.existing, update.next, { actor })
    }
    return this.viewOf(machine, update.next, fallback)
  }

  async delete(ref: string, forwardId: string, actor = "human"): Promise<Record<string, unknown>> {
    const machine = this.getOrThrow(ref)
    if (machine.kind !== "ssh") throw new MachineError(400, "local machine does not support port forwards")
    await withForwardLock(this.db, async () => {
      const fresh = this.getOrThrow(ref)
      const forwards = parseStoredForwards(fresh.forwards)
      const existing = forwards.find((item) => item.id === forwardId)
      if (existing === undefined) throw new MachineError(404, `port forward not found: ${forwardId}`)
      this.saveForwards(fresh.id, forwards.filter((item) => item.id !== forwardId))
      recordMachineAudit(this.db, {
        machineId: fresh.id,
        actor,
        action: "forward.delete",
        detail: forwardAuditDetail(existing),
      })
    })
    if (this.manager !== undefined) await this.manager.removeForward(machine.id, forwardId, { actor })
    return { deleted: true, id: forwardId, machineId: machine.id }
  }

  async start(ref: string, forwardId: string, actor = "human"): Promise<Record<string, unknown>> {
    const machine = requireConfigMachine(this.getOrThrow(ref))
    const forward = requireForward(machine, forwardId)
    if (this.manager === undefined) throw new MachineError(503, "port forward runtime is unavailable")
    const runtime = await this.manager.startForward(machine.id, forward.id, { actor, reason: "manual", wait: true })
    return this.viewOf(machine, forward, runtime)
  }

  async stop(ref: string, forwardId: string, actor = "human"): Promise<Record<string, unknown>> {
    const machine = this.getOrThrow(ref)
    if (machine.kind !== "ssh") throw new MachineError(400, "local machine does not support port forwards")
    const forward = requireForward(machine, forwardId)
    if (this.manager === undefined) throw new MachineError(503, "port forward runtime is unavailable")
    const runtime = await this.manager.stopForward(machine.id, forward.id, { actor, byUser: true, wait: true })
    return this.viewOf(machine, forward, runtime)
  }

  afterMachineUpdate(machineId: string, flags: { endpointChanged: boolean; disabledChanged: boolean }): void {
    const manager = this.manager
    if (manager === undefined) return
    try {
      const current = this.getOrThrow(machineId)
      if (current.policy.disabled) {
        void manager.removeMachine(machineId, { actor: "human" }).catch(() => {})
        return
      }
      if (flags.disabledChanged) {
        void manager.onMachineAvailable(machineId, { actor: "system", reason: "machine enabled" }).catch(() => {})
      }
      if (flags.endpointChanged) {
        void manager.onMachineEndpointChanged(machineId, { actor: "human" }).catch(() => {})
      }
    } catch {}
  }

  afterCredentialChange(machineId: string): void {
    if (this.manager === undefined) return
    void this.manager.onMachineEndpointChanged(machineId, { actor: "human" }).catch(() => {})
  }

  afterMachineAvailable(machineId: string): void {
    if (this.manager === undefined) return
    void this.manager.onMachineAvailable(machineId, { actor: "system", reason: "machine online" }).catch(() => {})
  }

  afterMachineDelete(machine: Machine): void {
    if (this.manager === undefined) return
    void this.manager.removeMachine(machine.id, { actor: "human" }).catch(() => {})
  }
}
