import net from "node:net"
import type { DatabaseSync } from "node:sqlite"
import { MachineError } from "./service-store.ts"
import { listRemoteMachinesFromDb } from "./service-store.ts"
import { parseStoredForwards, PORT_FORWARD_RESERVED_PORT, validateForwardLocalPortNumber } from "./port-forward-config.ts"

const mutationLocks = new WeakMap<object, Promise<void>>()

export async function withForwardLock<T>(db: DatabaseSync, run: () => Promise<T>): Promise<T> {
  const previous = mutationLocks.get(db) ?? Promise.resolve()
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = previous.then(() => gate)
  mutationLocks.set(db, chained)
  await previous.catch(() => {})
  try {
    return await run()
  } finally {
    release()
    if (mutationLocks.get(db) === chained) mutationLocks.delete(db)
  }
}

export function collectUsedForwardPorts(
  db: DatabaseSync,
  ignore?: { machineId: string; forwardId?: string },
): Set<number> {
  const used = new Set<number>([PORT_FORWARD_RESERVED_PORT])
  for (const machine of listRemoteMachinesFromDb(db)) {
    const forwards = parseStoredForwards(machine.forwards)
    for (const forward of forwards) {
      if (ignore !== undefined && machine.id === ignore.machineId && forward.id === ignore.forwardId) continue
      used.add(forward.localPort)
    }
  }
  return used
}

export function isLocalPortFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref?.()
    server.once("error", () => resolve(false))
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => resolve(true))
    })
  })
}

function ephemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref?.()
    server.once("error", reject)
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new MachineError(503, "could not allocate a free local port"))
      })
    })
  })
}

export async function allocateForwardLocalPort(db: DatabaseSync, exclude: Set<number> = new Set()): Promise<number> {
  const used = collectUsedForwardPorts(db)
  for (const port of exclude) used.add(port)
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = await ephemeralPort()
    if (candidate === PORT_FORWARD_RESERVED_PORT || used.has(candidate)) continue
    if (await isLocalPortFree(candidate)) return candidate
  }
  throw new MachineError(503, "could not allocate a free local port on 127.0.0.1")
}

export interface LocalPortCheckOptions {
  machineId: string
  forwardId?: string
  skipBindProbe?: boolean
}

export async function assertLocalPortAvailable(db: DatabaseSync, port: number, options: LocalPortCheckOptions): Promise<void> {
  const problem = validateForwardLocalPortNumber(port)
  if (problem !== undefined) throw new MachineError(400, problem, { errorCode: "INVALID_LOCAL_PORT" })
  for (const machine of listRemoteMachinesFromDb(db)) {
    for (const forward of parseStoredForwards(machine.forwards)) {
      if (machine.id === options.machineId && forward.id === options.forwardId) continue
      if (forward.localPort === port) {
        throw new MachineError(409, `local port ${port} is already assigned to another forward`, { errorCode: "PORT_IN_USE" })
      }
    }
  }
  if (options.skipBindProbe === true) return
  if (!(await isLocalPortFree(port))) {
    throw new MachineError(409, `local port ${port} is already in use on 127.0.0.1`, { errorCode: "PORT_IN_USE" })
  }
}
