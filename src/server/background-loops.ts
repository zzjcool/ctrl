import { startModelRefresh, stopModelRefresh } from "../settings/remote-models.ts"

export interface BackgroundLoops {
  stop: () => void
}

export function startBackgroundLoops(
  sweep: () => void,
  sweepIntervalMs: number,
  modelsUri: () => string,
): BackgroundLoops {
  sweep()
  const sweepTimer = setInterval(sweep, sweepIntervalMs)
  sweepTimer.unref?.()
  startModelRefresh(modelsUri)
  return {
    stop: () => {
      clearInterval(sweepTimer)
      stopModelRefresh()
    },
  }
}
