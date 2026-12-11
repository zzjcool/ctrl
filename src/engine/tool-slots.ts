export const PARALLEL_TOOL_LIMIT = 4

export interface ToolSlots {
  run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined>
}

export function createToolSlots(limit: number = PARALLEL_TOOL_LIMIT): ToolSlots {
  const bounded = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : PARALLEL_TOOL_LIMIT
  let active = 0
  const waiting: Array<(taken: boolean) => void> = []

  const take = (signal: AbortSignal | undefined): Promise<boolean> => {
    if (signal?.aborted === true) return Promise.resolve(false)
    if (active < bounded) {
      active += 1
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      const grant = (taken: boolean): void => {
        signal?.removeEventListener("abort", onAbort)
        if (taken) active += 1
        resolve(taken)
      }
      const onAbort = (): void => {
        const index = waiting.indexOf(grant)
        if (index >= 0) waiting.splice(index, 1)
        grant(false)
      }
      waiting.push(grant)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  const release = (): void => {
    active -= 1
    const next = waiting.shift()
    if (next !== undefined) next(true)
  }

  return {
    async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
      if (!(await take(signal))) return undefined
      try {
        return await work()
      } finally {
        release()
      }
    },
  }
}
