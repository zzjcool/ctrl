function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const DEFAULT_CLOSE_TIMEOUT_MS = 10_000

export interface TurnShutdown {
  shutdown(): Promise<void>
}

export async function shutdownTurnsWithin(
  turns: TurnShutdown,
  timeoutMs: number,
  warn: (message: string) => void,
): Promise<void> {
  const wait = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 0
  if (wait === 0) {
    await turns.shutdown()
    return
  }
  let timer: NodeJS.Timeout | undefined
  let expired = false
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      expired = true
      resolve("timeout")
    }, wait)
  })
  const closing = turns.shutdown().then(
    () => "closed" as const,
    (error: unknown) => {
      if (!expired) throw error
      warn(`turn shutdown failed after the ${wait}ms timeout: ${errorMessage(error)}`)
      return "closed" as const
    },
  )
  try {
    const outcome = await Promise.race([closing, deadline])
    if (outcome === "timeout") warn(`turn shutdown did not finish within ${wait}ms — closing anyway`)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface CloseStep {
  label: string
  run: () => Promise<void>
}

export async function closeStepWithin(
  step: CloseStep,
  timeoutMs: number,
  warn: (message: string) => void,
): Promise<void> {
  const wait = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 0
  if (wait === 0) {
    try {
      await step.run()
    } catch (error) {
      warn(`${step.label} failed: ${errorMessage(error)} — closing anyway`)
    }
    return
  }
  let timer: NodeJS.Timeout | undefined
  const work = (async () => {
    try {
      await step.run()
      return "done" as const
    } catch (error) {
      warn(`${step.label} failed: ${errorMessage(error)} — closing anyway`)
      return "failed" as const
    }
  })()
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), wait)
  })
  try {
    const outcome = await Promise.race([work, deadline])
    if (outcome === "timeout") warn(`${step.label} did not finish within ${wait}ms — closing anyway`)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

