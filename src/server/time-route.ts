import type { ServerResponse } from "node:http"
import { sendJson } from "./http.ts"
import { methodNotAllowed } from "./route-shared.ts"

export const TIME_PATH = "/api/time"

export function timePayload(nowMs: number = Date.now()): { serverNow: string; nowMs: number } {
  return { serverNow: new Date(nowMs).toISOString(), nowMs }
}

export function handleTimeRoute(response: ServerResponse, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const nowMs = Date.now()
  sendJson(response, 200, timePayload(nowMs), { etag: false })
}
