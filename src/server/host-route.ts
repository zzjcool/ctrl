import type { ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { HttpError, sendJson } from "./http.ts"
import { HOST_HISTORY_POINTS, HOST_SAMPLE_INTERVAL_MS, hostHistoryPoints, latestHostSample } from "./host-metrics.ts"
import type { HostSample } from "./host-metrics.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { readTodayStats } from "./today-stats.ts"
import type { TodayStats } from "./today-stats.ts"

export const HOST_PATH = "/api/host"
export const HOST_HISTORY_PATH = "/api/host/history"

export function isHostPath(pathname: string): boolean {
  return pathname === HOST_PATH || pathname === HOST_HISTORY_PATH
}

export interface HostPayload {
  generatedAt: string
  sample: HostSample | null
  today: TodayStats | null
}

export interface HostHistoryPayload {
  generatedAt: string
  intervalMs: number
  capacity: number
  points: HostSample[]
}

export function handleHostHistoryRoute(response: ServerResponse, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const since = (url.searchParams.get("since") ?? "").trim()
  if (since !== "" && !Number.isFinite(Date.parse(since))) {
    throw new HttpError(400, "since must be an ISO time")
  }
  const limit = limitOf(url)
  const points = hostHistoryPoints(since === "" ? null : since)
  const payload: HostHistoryPayload = {
    generatedAt: new Date().toISOString(),
    intervalMs: HOST_SAMPLE_INTERVAL_MS,
    capacity: HOST_HISTORY_POINTS,
    points: limit === 0 ? points : points.slice(-limit),
  }
  sendJson(response, 200, payload)
}

function limitOf(url: URL): number {
  const raw = (url.searchParams.get("limit") ?? "").trim()
  if (raw === "") return 0
  const invalid = new HttpError(400, "limit must be a positive integer")
  if (!/^\d+$/u.test(raw)) throw invalid
  const parsed = Number.parseInt(raw, 10)
  if (parsed < 1) throw invalid
  return parsed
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
