import type { IncomingMessage, ServerResponse } from "node:http"
import type { TriggerService } from "../triggers/service-types.ts"
import { TriggerError } from "../triggers/model.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import type { AppContext } from "./route-shared.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"

export function isTriggerPath(_pathname: string, segments: string[]): boolean {
  return segments[0] === "api" && segments[1] === "triggers"
}

function requireTriggers(ctx: AppContext): TriggerService {
  const service = ctx.triggers
  if (service === undefined) throw new HttpError(503, "triggers are not available")
  return service
}

function actorOf(request: IncomingMessage): string {
  const auth = request.headers.authorization
  if (typeof auth === "string" && auth.trim() !== "") return "api"
  const cookie = request.headers.cookie
  if (typeof cookie === "string" && cookie.includes("ctrl_session=")) return "human"
  return "local"
}

function translateError(error: unknown): never {
  if (error instanceof TriggerError) throw new HttpError(error.status, error.message)
  if (error instanceof HttpError) throw error
  const message = error instanceof Error ? error.message : String(error)
  if (/not found/u.test(message)) throw new HttpError(404, message)
  if (/paused/u.test(message)) throw new HttpError(409, message)
  throw new HttpError(400, message)
}

function limitOf(raw: string | null): number {
  if (raw === null || raw.trim() === "") return 50
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : 50
}

async function handleCollection(request: IncomingMessage, response: ServerResponse, ctx: AppContext, method: string): Promise<void> {
  const service = requireTriggers(ctx)
  if (method === "GET") {
    sendJson(response, 200, { items: service.listTriggers() })
    return
  }
  if (method === "POST") {
    const body = await readJson(request)
    const item = await service.createTrigger(body, actorOf(request))
    ctx.triggerScheduler?.notify()
    sendJson(response, 201, { item })
    return
  }
  methodNotAllowed(response, method)
}

async function handlePreview(request: IncomingMessage, response: ServerResponse, ctx: AppContext, method: string): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const service = requireTriggers(ctx)
  const body = await readJson(request)
  sendJson(response, 200, service.preview(body))
}

async function handleItem(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  id: string,
  action: string,
): Promise<void> {
  const service = requireTriggers(ctx)
  if (action === "") {
    if (method === "GET") {
      sendJson(response, 200, service.getTrigger(id))
      return
    }
    if (method === "PATCH") {
      const body = await readJson(request)
      const item = await service.updateTrigger(id, body)
      ctx.triggerScheduler?.notify()
      sendJson(response, 200, { item })
      return
    }
    if (method === "DELETE") {
      await service.deleteTrigger(id)
      ctx.triggerScheduler?.notify()
      sendJson(response, 200, { deleted: true, id })
      return
    }
    methodNotAllowed(response, method)
    return
  }
  if (action === "pause" || action === "resume") {
    if (method !== "POST") {
      methodNotAllowed(response, method)
      return
    }
    const item = action === "pause" ? await service.pauseTrigger(id) : await service.resumeTrigger(id)
    ctx.triggerScheduler?.notify()
    sendJson(response, 200, { item })
    return
  }
  if (action === "run") {
    if (method !== "POST") {
      methodNotAllowed(response, method)
      return
    }
    await readJson(request)
    const result = await service.runNow(id)
    ctx.triggerScheduler?.notify()
    sendJson(response, 200, result)
    return
  }
  if (action === "runs") {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    sendJson(response, 200, { items: service.listRuns(id, limitOf(url.searchParams.get("limit"))) })
    return
  }
  notFound(response)
}

export async function handleTriggerRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  try {
    const id = segments[2] ?? ""
    const action = segments[3] ?? ""
    if (id === "" && action === "") {
      await handleCollection(request, response, ctx, method)
      return
    }
    if (id === "preview" && action === "") {
      await handlePreview(request, response, ctx, method)
      return
    }
    if (segments.length > 4) {
      notFound(response)
      return
    }
    await handleItem(request, response, ctx, method, decodeURIComponent(id), action)
  } catch (error) {
    translateError(error)
  }
}
