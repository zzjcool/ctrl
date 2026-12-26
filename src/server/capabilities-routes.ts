import type { IncomingMessage, ServerResponse } from "node:http"
import { CapabilityError, createCapabilityService } from "../capabilities/service.ts"
import type { CapabilityService } from "../capabilities/service.ts"
import { resolveFocusPiConfig } from "../runtime/pi-config.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"
import { responseLocale } from "../shared/i18n.ts"
import { localizeCapabilityPayload } from "./api-i18n.ts"
import type { AppContext } from "./route-shared.ts"
import { handleRolesRoutes, isRolesPath } from "./roles-routes.ts"

export function isCapabilitiesPath(_pathname: string, segments: string[]): boolean {
  return segments[0] === "api" && segments[1] === "capabilities"
}

function capabilitiesService(ctx: AppContext): CapabilityService {
  return createCapabilityService({
    db: ctx.memory.handle(),
    config: resolveFocusPiConfig({ ctrlRoot: ctx.root, env: ctx.env }),
  })
}

async function withCapabilityErrors<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof CapabilityError) {
      throw new HttpError(error.status, error.message, error.body)
    }
    throw error
  }
}

function decodeCapabilityId(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, "invalid capability id encoding")
  }
}

function sendNoContent(response: ServerResponse): void {
  response.writeHead(204, { "cache-control": "no-store" })
  response.end()
}

export async function handleRoleCapabilityRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<boolean> {
  if (isCapabilitiesPath(url.pathname, segments)) {
    await handleCapabilitiesRoutes(request, response, ctx, url, method, segments)
    return true
  }
  if (isRolesPath(url.pathname, segments)) {
    return await handleRolesRoutes(request, response, ctx, url, method, segments)
  }
  return false
}

async function handleCollectionRoute(
  request: IncomingMessage,
  response: ServerResponse,
  service: CapabilityService,
  url: URL,
  method: string,
): Promise<void> {
  if (method === "GET") {
    const kind = url.searchParams.get("kind") ?? undefined
    const result = await withCapabilityErrors(() => service.listCapabilities(kind))
    sendJson(response, 200, localizeCapabilityPayload(result, responseLocale(response)))
    return
  }
  if (method === "POST") {
    const body = await readJson(request)
    const capability = await withCapabilityErrors(() => service.createCapability(body))
    sendJson(response, 201, localizeCapabilityPayload(capability, responseLocale(response)))
    return
  }
  methodNotAllowed(response, method)
}

async function handleValidateDraftRoute(
  request: IncomingMessage,
  response: ServerResponse,
  service: CapabilityService,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const body = await readJson(request)
  const result = await withCapabilityErrors(() => service.validateDraft(body))
  sendJson(response, 200, localizeCapabilityPayload(result, responseLocale(response)))
}

async function handleCapabilityValidateRoute(
  request: IncomingMessage,
  response: ServerResponse,
  service: CapabilityService,
  url: URL,
  method: string,
  id: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const deep = url.searchParams.get("deep") === "1" || url.searchParams.get("deep") === "true"
  const validation = await withCapabilityErrors(() => service.validateCapability(id, deep))
  sendJson(response, 200, localizeCapabilityPayload(validation, responseLocale(response)))
}

async function handleCapabilityRoute(
  request: IncomingMessage,
  response: ServerResponse,
  service: CapabilityService,
  method: string,
  id: string,
): Promise<void> {
  if (method === "GET") {
    const capability = await withCapabilityErrors(() => service.getCapability(id))
    if (capability === undefined) throw new HttpError(404, `capability ${id} not found`)
    sendJson(response, 200, localizeCapabilityPayload(capability, responseLocale(response)))
    return
  }
  if (method === "PATCH") {
    const body = await readJson(request)
    const capability = await withCapabilityErrors(() => service.updateCapability(id, body))
    sendJson(response, 200, localizeCapabilityPayload(capability, responseLocale(response)))
    return
  }
  if (method === "DELETE") {
    await withCapabilityErrors(() => service.deleteCapability(id, false))
    sendNoContent(response)
    return
  }
  methodNotAllowed(response, method)
}

async function handleCapabilitiesRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  if (segments.length > 4) {
    notFound(response)
    return
  }
  const service = capabilitiesService(ctx)
  const tail = segments[2]
  if (tail === undefined) {
    await handleCollectionRoute(request, response, service, url, method)
    return
  }
  if (tail === "validate") {
    await handleValidateDraftRoute(request, response, service, method)
    return
  }
  const id = decodeCapabilityId(tail)
  const action = segments[3]
  if (action === "validate") {
    await handleCapabilityValidateRoute(request, response, service, url, method, id)
    return
  }
  if (action !== undefined) {
    notFound(response)
    return
  }
  if (method === "DELETE" && (url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true")) {
    await withCapabilityErrors(() => service.deleteCapability(id, true))
    sendNoContent(response)
    return
  }
  await handleCapabilityRoute(request, response, service, method, id)
}
