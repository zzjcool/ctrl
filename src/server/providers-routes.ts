import type { IncomingMessage, ServerResponse } from "node:http"
import { HttpError, readJson, sendJson } from "./http.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import {
  ProviderError,
  describeConfig,
  describeProviders,
  type ProviderRecord,
  type ProvidersConfig,
  type ProviderStoreOptions,
  type ProvidersSnapshot,
} from "../settings/providers.ts"
import {
  createProvider,
  deleteProvider,
  discoverProviderModels,
  refreshProviderCatalog,
  setDefaultProvider,
  testProviderConnection,
  updateProvider,
} from "../settings/provider-admin.ts"

export const PROVIDERS_PATH = "/api/providers"

interface ProviderResponse extends ProvidersSnapshot {
  provider?: ProvidersSnapshot["providers"][number]
  fetched?: number
}

function storeOptions(ctx: AppContext): ProviderStoreOptions {
  return { root: ctx.root, env: ctx.env }
}

function respond(
  response: ServerResponse,
  config: ProvidersConfig,
  env: NodeJS.ProcessEnv,
  provider?: ProviderRecord,
  fetched?: number,
): void {
  const snapshot = describeConfig(config, env)
  const payload: ProviderResponse = { ...snapshot }
  if (provider !== undefined) payload.provider = snapshot.providers.find((entry) => entry.id === provider.id)
  if (fetched !== undefined) payload.fetched = fetched
  sendJson(response, 200, payload)
}

function providerError(error: unknown): never {
  if (error instanceof ProviderError) throw new HttpError(error.status, error.message)
  throw error
}

async function handleCollection(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  const options = storeOptions(ctx)
  if (method === "GET") {
    sendJson(response, 200, describeProviders(options))
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  try {
    const result = createProvider(await readJson(request), options)
    respond(response, result.config, ctx.env, result.provider)
  } catch (error) {
    providerError(error)
  }
}

async function handleItem(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  id: string,
): Promise<void> {
  const options = storeOptions(ctx)
  if (method === "PUT") {
    try {
      const result = updateProvider(id, await readJson(request), options)
      respond(response, result.config, ctx.env, result.provider)
    } catch (error) {
      providerError(error)
    }
    return
  }
  if (method === "DELETE") {
    try {
      respond(response, deleteProvider(id, options).config, ctx.env)
    } catch (error) {
      providerError(error)
    }
    return
  }
  methodNotAllowed(response, method)
}

async function handleAction(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  id: string,
  action: string,
): Promise<boolean> {
  if (action !== "default" && action !== "refresh-models") return false
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return true
  }
  const options = storeOptions(ctx)
  try {
    if (action === "default") {
      const result = setDefaultProvider(id, options)
      respond(response, result.config, ctx.env, result.provider)
      return true
    }
    const result = await refreshProviderCatalog(id, options)
    respond(response, result.config, ctx.env, result.provider, result.fetched)
    return true
  } catch (error) {
    providerError(error)
  }
}

async function handleTestConnection(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  try {
    const result = await testProviderConnection(await readJson(request), storeOptions(ctx))
    sendJson(response, 200, result)
  } catch (error) {
    providerError(error)
  }
}

async function handleDiscoverModels(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  try {
    const result = await discoverProviderModels(await readJson(request), storeOptions(ctx))
    sendJson(response, 200, result)
  } catch (error) {
    providerError(error)
  }
}

export async function handleProvidersRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<boolean> {
  const parts = url.pathname
    .slice(PROVIDERS_PATH.length)
    .split("/")
    .filter((part) => part !== "")
  if (parts.length === 0) {
    await handleCollection(request, response, ctx, method)
    return true
  }
  if (parts.length === 1 && parts[0] === "test") {
    await handleTestConnection(request, response, ctx, method)
    return true
  }
  if (parts.length === 1 && parts[0] === "discover-models") {
    await handleDiscoverModels(request, response, ctx, method)
    return true
  }
  let id: string
  try {
    id = decodeURIComponent(parts[0] ?? "")
  } catch {
    throw new HttpError(400, "invalid provider id")
  }
  if (parts.length === 1) {
    await handleItem(request, response, ctx, method, id)
    return true
  }
  if (parts.length === 2 && (await handleAction(response, ctx, method, id, parts[1] ?? ""))) return true
  notFound(response)
  return true
}
