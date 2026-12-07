import { startModelRefresh, stopModelRefresh } from "../settings/remote-models.ts"

export interface BackgroundLoops {
  stop: () => void
}

export interface BackgroundTickLoop {
  intervalMs: number
  tick: () => void | Promise<void>
}

export function startBackgroundLoops(
  sweep: () => void,
  sweepIntervalMs: number,
  modelsUri: () => string,
  extra?: BackgroundTickLoop,
): BackgroundLoops {
  sweep()
  const sweepTimer = setInterval(sweep, sweepIntervalMs)
  sweepTimer.unref?.()
  const extraTimer = extra === undefined ? undefined : setInterval(() => fireTick(extra), extra.intervalMs)
  extraTimer?.unref?.()
  if (extra !== undefined) fireTick(extra)
  startModelRefresh(modelsUri)
  return {
    stop: () => {
      clearInterval(sweepTimer)
      if (extraTimer !== undefined) clearInterval(extraTimer)
      stopModelRefresh()
    },
  }
}

function fireTick(loop: BackgroundTickLoop): void {
  try {
    void loop.tick()
  } catch (error) {
    process.stderr.write(`ctrl: background tick failed: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}
