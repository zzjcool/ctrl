import { machineFailure } from "./ssh.ts"

interface SemaphoreWaiter {
  resolve: () => void
  reject: (error: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

interface SemaphoreState {
  active: number
  waiters: SemaphoreWaiter[]
}

const semaphores = new Map<string, SemaphoreState>()

export async function acquireSemaphore(key: string, limit: number, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw machineFailure("CANCELLED", "operation aborted")
  let state = semaphores.get(key)
  if (state === undefined) {
    state = { active: 0, waiters: [] }
    semaphores.set(key, state)
  }
  if (state.active < limit) {
    state.active += 1
    return releaseSemaphore(key, state)
  }
  await new Promise<void>((resolve, reject) => {
    const waiter: SemaphoreWaiter = { resolve, reject, ...(signal === undefined ? {} : { signal }) }
    if (signal !== undefined) {
      waiter.onAbort = () => {
        const index = state?.waiters.indexOf(waiter) ?? -1
        if (index >= 0) state?.waiters.splice(index, 1)
        reject(machineFailure("CANCELLED", "operation aborted while waiting for the machine concurrency slot"))
      }
      signal.addEventListener("abort", waiter.onAbort, { once: true })
    }
    state?.waiters.push(waiter)
  })
  state = semaphores.get(key) as SemaphoreState
  return releaseSemaphore(key, state)
}

function releaseSemaphore(key: string, state: SemaphoreState): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    const next = state.waiters.shift()
    if (next !== undefined) {
      if (next.signal !== undefined && next.onAbort !== undefined) next.signal.removeEventListener("abort", next.onAbort)
      next.resolve()
      return
    }
    state.active -= 1
    if (state.active <= 0) {
      state.active = 0
      if (state.waiters.length === 0) {
        const current = semaphores.get(key)
        if (current === state) semaphores.delete(key)
      }
    }
  }
}
