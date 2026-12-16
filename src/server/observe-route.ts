import type { ServerResponse } from "node:http"
import { HttpError, sendJson } from "./http.ts"
import { buildCostSeries } from "./observe-cost-series.ts"
import { collectObserve, observeDays } from "./observe.ts"
import { OBSERVE_COST_PATH, OBSERVE_PATH } from "./observe-types.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { usageTimeZone } from "./usage-zone.ts"

export { OBSERVE_COST_PATH, OBSERVE_PATH }

export function observeFresh(url: URL): boolean {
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
  const report = await collectObserve({ ctx, days, fresh: observeFresh(url), now: new Date() })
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
