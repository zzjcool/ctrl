import type { DatabaseSync } from "node:sqlite"
import { startModelRefresh, stopModelRefresh } from "../settings/remote-models.ts"
import type { ModelRefreshOptions } from "../settings/remote-models.ts"
import { startHostSampling, stopHostSampler } from "./host-metrics.ts"
import { errorMessage } from "../shared/strings.ts"

export interface BackgroundLoops {
  stop: () => void
}

interface BackgroundTickLoop {
  intervalMs: number
  tick: () => void | Promise<void>
}

export function startBackgroundLoops(
  sweep: () => void,
  sweepIntervalMs: number,
  modelsUri: () => string,
  extra?: BackgroundTickLoop,
  db?: () => DatabaseSync | undefined,
  modelOptions?: Pick<ModelRefreshOptions, "apiKey" | "baseUrl">,
): BackgroundLoops {
  sweep()
  const sweepTimer = setInterval(sweep, sweepIntervalMs)
  sweepTimer.unref?.()
  const extraTimer = extra === undefined ? undefined : setInterval(() => fireTick(extra), extra.intervalMs)
  extraTimer?.unref?.()
  if (extra !== undefined) fireTick(extra)
  startModelRefresh(modelsUri, modelOptions ?? {})
  startHostSampling(db)
  return {
    stop: () => {
      clearInterval(sweepTimer)
      if (extraTimer !== undefined) clearInterval(extraTimer)
      stopModelRefresh()
      stopHostSampler()
    },
  }
}

function fireTick(loop: BackgroundTickLoop): void {
  const warn = (error: unknown) => {
    process.stderr.write(`ctrl: background tick failed: ${errorMessage(error)}\n`)
  }
  try {
    const running = loop.tick()
    if (running !== undefined && running !== null) {
      void Promise.resolve(running).catch(warn)
    }
  } catch (error) {
    warn(error)
  }
}
