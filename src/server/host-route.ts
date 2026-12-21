import type { ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { HttpError, sendJson } from "./http.ts"
import { HOST_HISTORY_POINTS, HOST_SAMPLE_INTERVAL_MS, hostHistoryPoints, latestHostSample } from "./host-metrics.ts"
import type { HostSample } from "./host-metrics.ts"
import { listHostSamples } from "../memory/store-metrics.ts"
import { hostTodaySnapshot } from "./host-snapshot.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { readTodayStats } from "./today-stats.ts"
import type { TodayStats } from "./today-stats.ts"

export const HOST_PATH = "/api/host"
export const HOST_HISTORY_PATH = "/api/host/history"

export function isHostPath(pathname: string): boolean {
  return pathname === HOST_PATH || pathname === HOST_HISTORY_PATH
}

interface HostPayload {
  generatedAt: string
  sample: HostSample | null
  today: TodayStats | null
}

interface HostHistoryPayload {
  generatedAt: string
  intervalMs: number
  capacity: number
  points: HostSample[]
}

function contextDb(ctx: AppContext | undefined): DatabaseSync | undefined {
  if (ctx === undefined) return undefined
  try {
    return ctx.memory.handle()
  } catch {
    return undefined
  }
}

function persistedPoints(
  db: DatabaseSync | undefined,
  since: string,
  limit: number,
): HostSample[] | undefined {
  if (db === undefined) return undefined
  const sinceMs = since === "" ? undefined : Date.parse(since)
  const effectiveLimit = limit === 0 ? HOST_HISTORY_POINTS : limit
  try {
    const query = sinceMs === undefined ? { limit: effectiveLimit } : { sinceMs, limit: effectiveLimit }
    return listHostSamples(db, query)
  } catch {
    return undefined
  }
}

export function handleHostHistoryRoute(
  response: ServerResponse,
  url: URL,
  method: string,
  ctx?: AppContext,
): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const since = (url.searchParams.get("since") ?? "").trim()
  if (since !== "" && !Number.isFinite(Date.parse(since))) {
    throw new HttpError(400, "since must be an ISO time")
  }
  const limit = limitOf(url)
  const db = contextDb(ctx)
  const persisted = persistedPoints(db, since, limit)
  let points: HostSample[]
  if (persisted !== undefined) points = persisted
  else {
    const fallback = hostHistoryPoints(since === "" ? null : since)
    points = limit === 0 ? fallback : fallback.slice(-limit)
  }
  const payload: HostHistoryPayload = {
    generatedAt: new Date().toISOString(),
    intervalMs: HOST_SAMPLE_INTERVAL_MS,
    capacity: HOST_HISTORY_POINTS,
    points,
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

export async function handleHostRoute(response: ServerResponse, ctx: AppContext, method: string): Promise<void> {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  sendJson(response, 200, await readHostPayload(ctx))
}

function hostProvider(ctx: AppContext): () => DatabaseSync | undefined {
  return () => contextDb(ctx)
}

async function readHostPayload(ctx: AppContext, now: Date = new Date()): Promise<HostPayload> {
  let sample: HostSample | null = null
  try {
    sample = latestHostSample(hostProvider(ctx))
  } catch {
    sample = null
  }
  return { generatedAt: now.toISOString(), sample, today: await readToday(ctx, now) }
}

async function readToday(ctx: AppContext, now: Date): Promise<TodayStats | null> {
  const db = contextDb(ctx)
  if (db === undefined) return null
  try {
    return await hostTodaySnapshot(db, now)
  } catch {
    return null
  }
}
