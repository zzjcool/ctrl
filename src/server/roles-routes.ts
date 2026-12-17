import type { IncomingMessage, ServerResponse } from "node:http"
import { RoleError, createRoleService } from "../focus/roles.ts"
import type { RoleService } from "../focus/roles.ts"
import { resolveFocusPiConfig } from "../runtime/pi-config.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export function isRolesPath(_pathname: string, segments: string[]): boolean {
  return segments[0] === "api" && segments[1] === "roles"
}

function rolesService(ctx: AppContext): RoleService {
  return createRoleService({
    db: ctx.memory.handle(),
    config: resolveFocusPiConfig({ ctrlRoot: ctx.root, env: ctx.env }),
  })
}

async function withRoleErrors<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof RoleError) throw new HttpError(error.status, error.message)
    throw error
  }
}

function decodeRoleId(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, "invalid role id encoding")
  }
}

export async function handleRolesRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<boolean> {
  await routeRolesRequest(request, response, ctx, url, method, segments)
  return true
}

async function routeRolesRequest(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  if (segments.length > 3) {
    notFound(response)
    return
  }
  const service = rolesService(ctx)
  const tail = segments[2]
  if (tail === undefined) {
    if (method === "GET") {
      const roles = await withRoleErrors(() => service.listRoles())
      sendJson(response, 200, { roles })
      return
    }
    if (method === "POST") {
      const body = await readJson(request)
      const role = await withRoleErrors(() => service.createRole(body))
      sendJson(response, 201, role)
      return
    }
    methodNotAllowed(response, method)
    return
  }
  if (tail === "options") {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return
    }
    const options = await withRoleErrors(() => service.listRoleOptions())
    sendJson(response, 200, options)
    return
  }
  const id = decodeRoleId(tail)
  if (method === "GET") {
    const role = await withRoleErrors(() => service.getRole(id))
    if (role === undefined) throw new HttpError(404, `role ${id} not found`)
    sendJson(response, 200, role)
    return
  }
  if (method === "PATCH") {
    const body = await readJson(request)
    const role = await withRoleErrors(() => service.updateRole(id, body))
    sendJson(response, 200, role)
    return
  }
  if (method === "DELETE") {
    await withRoleErrors(() => service.deleteRole(id))
    response.writeHead(204, { "cache-control": "no-store" })
    response.end()
    return
  }
  methodNotAllowed(response, method)
}
