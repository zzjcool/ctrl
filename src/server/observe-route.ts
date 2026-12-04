import type { ServerResponse } from "node:http"
import { sendJson } from "./http.ts"
import { collectObserve, observeDays } from "./observe.ts"
import { OBSERVE_PATH } from "./observe-types.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export { OBSERVE_PATH }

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
