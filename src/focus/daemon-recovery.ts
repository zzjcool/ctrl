import type { FocusActorRuntime } from "../ports/focus-actor.ts"

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function checkDaemonBuild(runtime: FocusActorRuntime, reason: string): Promise<void> {
  try {
    await runtime.ensureCurrentBuild?.({ reason })
  } catch (error) {
    process.stderr.write(`ctrl: focus daemon startup build check failed: ${errorText(error)}\n`)
  }
}

export function logFocusReattached(ids: readonly string[]): void {
  if (ids.length === 0) return
  process.stderr.write(`ctrl: focus reattach complete: count=${ids.length} ids=${ids.join(",")}\n`)
}

export async function reconcileFocusDaemon(runtime: FocusActorRuntime, reason: string): Promise<void> {
  await runtime.ensureCurrentBuild?.({ reason })
}
