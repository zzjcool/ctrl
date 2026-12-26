import type { ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { HttpError, sendJson } from "./http.ts"
import { buildCostSeries, parseCostBreakdown } from "./observe-cost-series.ts"
import { hostSeriesSnapshot, hostTodaySnapshot } from "./host-snapshot.ts"
import { latestHostSample } from "./host-metrics.ts"
import { buildMetricsSeries, METRICS_SERIES_PATH, parseMetricsSeriesScope } from "./metrics-series.ts"
import { parseMetricsRange } from "./metrics-range.ts"
import { collectObserve, collectObserveSections, observeDays, observeSections } from "./observe.ts"
import { OBSERVE_COST_PATH, OBSERVE_PATH } from "./observe-types.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { usageTimeZone } from "./usage-zone.ts"
import { responseLocale } from "../shared/i18n.ts"
import { localizeMetricsPayload, localizeNotes, localizeObserveReport } from "./observe-i18n.ts"

export { METRICS_SERIES_PATH, OBSERVE_COST_PATH, OBSERVE_PATH }

function observeFresh(url: URL): boolean {
  return (url.searchParams.get("fresh") ?? "").trim() === "1"
}

export async function handleObserveRoute(
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<void> {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const days = observeDays(url.searchParams.get("days"))
  const all = (url.searchParams.get("all") ?? "").trim() === "1"
  const sections = all ? undefined : observeSections(url.searchParams.get("sections"))
  const input = { ctx, days, fresh: observeFresh(url), now: new Date() }
  const report = sections === undefined
    ? await collectObserve(input)
    : await collectObserveSections(input, sections)
  sendJson(response, 200, localizeObserveReport(report, responseLocale(response)))
}

export async function handleObserveCostRoute(
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<void> {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  const series = buildCostSeries(db, {
    range: url.searchParams.get("range"),
    breakdown: url.searchParams.get("breakdown"),
    now: new Date(),
    timeZone: usageTimeZone(),
  })
  sendJson(response, 200, localizeNotes(series, responseLocale(response)))
}

export async function handleMetricsSeriesRoute(
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<void> {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const range = parseMetricsRange(url.searchParams.get("range"))
  const breakdown = parseCostBreakdown(url.searchParams.get("breakdown"))
  const scope = parseMetricsSeriesScope(url.searchParams.get("series"))
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  const now = new Date()
  const series = scope === "host"
    ? await hostSeriesSnapshot(db, { range, now })
    : buildMetricsSeries(db, { range, breakdown, now })
  const includeHost = (url.searchParams.get("host") ?? "").trim() === "1" || (url.searchParams.get("include") ?? "").trim() === "host"
  const locale = responseLocale(response)
  const localized = localizeMetricsPayload(series, locale)
  if (!includeHost) {
    sendJson(response, 200, localized)
    return
  }
  sendJson(response, 200, { ...localized, host: await hostLivePayload(db, now) })
}

async function hostLivePayload(db: DatabaseSync, now: Date) {
  let sample = null
  try {
    sample = latestHostSample(() => db)
  } catch {
    sample = null
  }
  let today = null
  try {
    today = await hostTodaySnapshot(db, now)
  } catch {
    today = null
  }
  return { generatedAt: now.toISOString(), sample, today }
}
