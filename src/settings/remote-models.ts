import { DEFAULT_LLM_BASE_URL, resolveApiKey } from "../shared/llm-defaults.ts"

export const MODEL_REFRESH_MS = 5 * 60 * 1000

const MODEL_FETCH_TIMEOUT_MS = 3_000

export interface ModelFetchInit {
  signal: AbortSignal
  headers: Record<string, string>
}

export interface ModelRefreshOptions {
  fetchImpl?: ModelFetch
  timeoutMs?: number
  intervalMs?: number
  apiKey?: () => string | undefined
  baseUrl?: () => string
}

export interface ModelFetchResponse {
  ok: boolean
  json: () => Promise<unknown>
}

export type ModelFetch = (uri: string, init: ModelFetchInit) => Promise<ModelFetchResponse>

const noModels: readonly string[] = []

let cached: readonly string[] = noModels

let busy = false

let timer: NodeJS.Timeout | undefined

const defaultFetch: ModelFetch = (uri, init) => fetch(uri, init)

export function remoteModels(): readonly string[] {
  return cached
}

export function resetRemoteModels(): void {
  cached = noModels
  busy = false
  stopModelRefresh()
}

export function resolveModelsUri(
  env: NodeJS.ProcessEnv = process.env,
  configured: unknown = "",
  providerBaseUrl?: string,
): string {
  const explicit = typeof configured === "string" ? configured.trim() : ""
  if (explicit !== "") return explicit
  const provider = typeof providerBaseUrl === "string" ? providerBaseUrl.trim() : ""
  const base = (provider !== "" ? provider : (env.PI_DURABLE_BASE_URL ?? DEFAULT_LLM_BASE_URL)).trim().replace(/\/+$/, "")
  return `${base}/models`
}

export function parseRemoteModels(payload: unknown): readonly string[] | undefined {
  if (typeof payload !== "object" || payload === null) return undefined
  const listed = (payload as { data?: unknown }).data
  if (!Array.isArray(listed)) return undefined
  const ids: string[] = []
  for (const entry of listed) {
    if (typeof entry !== "object" || entry === null) continue
    const id = (entry as { id?: unknown }).id
    if (typeof id !== "string") continue
    const trimmed = id.trim()
    if (trimmed === "" || ids.includes(trimmed)) continue
    ids.push(trimmed)
  }
  return ids.length === 0 ? undefined : ids
}

export async function fetchModels(
  uri: string,
  options: ModelRefreshOptions = {},
): Promise<readonly string[] | undefined> {
  const fetchImpl = options.fetchImpl ?? defaultFetch
  try {
    const response = await fetchImpl(uri, {
      signal: AbortSignal.timeout(timeoutOf(options.timeoutMs)),
      headers: requestHeaders(options.apiKey?.()),
    })
    if (!response.ok) return undefined
    return parseRemoteModels(await response.json())
  } catch {
    return undefined
  }
}

export async function refreshModels(
  uri: string,
  options: ModelRefreshOptions = {},
): Promise<readonly string[] | undefined> {
  if (busy) return undefined
  busy = true
  try {
    const ids = await fetchModels(uri, options)
    if (ids === undefined) return undefined
    cached = ids
    return ids
  } finally {
    busy = false
  }
}

export function startModelRefresh(uriOf: () => string, options: ModelRefreshOptions = {}): void {
  stopModelRefresh()
  const apiKeyOf = options.apiKey ?? (() => resolveApiKey())
  const baseUrlOf = options.baseUrl ?? (() => process.env.PI_DURABLE_BASE_URL ?? DEFAULT_LLM_BASE_URL)
  const run = (): void => {
    const uri = uriOf()
    const sameHost = sharesOrigin(uri, baseUrlOf())
    void refreshModels(uri, { ...options, apiKey: sameHost ? apiKeyOf : () => undefined }).catch(() => undefined)
  }
  run()
  const handle = setInterval(run, intervalOf(options.intervalMs))
  handle.unref?.()
  timer = handle
}

export function stopModelRefresh(): void {
  if (timer === undefined) return
  clearInterval(timer)
  timer = undefined
}

function requestHeaders(apiKey: string | undefined): Record<string, string> {
  const key = apiKey?.trim()
  return key ? { accept: "application/json", authorization: `Bearer ${key}` } : { accept: "application/json" }
}

function sharesOrigin(uri: string, base: string): boolean {
  try {
    return new URL(uri).origin === new URL(base).origin
  } catch {
    return false
  }
}

function timeoutOf(requested: number | undefined): number {
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return MODEL_FETCH_TIMEOUT_MS
  return Math.floor(requested)
}

function intervalOf(requested: number | undefined): number {
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return MODEL_REFRESH_MS
  return Math.floor(requested)
}
