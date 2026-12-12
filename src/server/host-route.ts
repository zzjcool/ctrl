import type { ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { sendJson } from "./http.ts"
import { latestHostSample } from "./host-metrics.ts"
import type { HostSample } from "./host-metrics.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { readTodayStats } from "./today-stats.ts"
import type { TodayStats } from "./today-stats.ts"

export const HOST_PATH = "/api/host"

export interface HostPayload {
  generatedAt: string
  sample: HostSample | null
  today: TodayStats | null
}

export function handleHostRoute(response: ServerResponse, ctx: AppContext, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  sendJson(response, 200, readHostPayload(ctx))
}

export function readHostPayload(ctx: AppContext, now: Date = new Date()): HostPayload {
  let sample: HostSample | null = null
  try {
    sample = latestHostSample()
  } catch {
    sample = null
  }
  return { generatedAt: now.toISOString(), sample, today: readToday(ctx, now) }
}

function readToday(ctx: AppContext, now: Date): TodayStats | null {
  let db: DatabaseSync | undefined
  try {
    db = ctx.memory.handle()
  } catch {
    db = undefined
  }
  if (db === undefined) return null
  try {
    return readTodayStats(db, now)
  } catch {
    return null
  }
}
