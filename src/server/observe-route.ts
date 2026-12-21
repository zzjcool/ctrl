import type { ServerResponse } from "node:http"
import { HttpError, sendJson } from "./http.ts"
import { buildCostSeries, parseCostBreakdown } from "./observe-cost-series.ts"
import { hostSeriesSnapshot } from "./host-snapshot.ts"
import { buildMetricsSeries, METRICS_SERIES_PATH, parseMetricsSeriesScope } from "./metrics-series.ts"
import { parseMetricsRange } from "./metrics-range.ts"
import { collectObserve, collectObserveSections, observeDays, observeSections } from "./observe.ts"
import { OBSERVE_COST_PATH, OBSERVE_PATH } from "./observe-types.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { usageTimeZone } from "./usage-zone.ts"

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
  const sections = observeSections(url.searchParams.get("sections"))
  const input = { ctx, days, fresh: observeFresh(url), now: new Date() }
  const report = sections === undefined
    ? await collectObserve(input)
    : await collectObserveSections(input, sections)
  sendJson(response, 200, report)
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
  sendJson(response, 200, series)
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
  sendJson(response, 200, series)
}
