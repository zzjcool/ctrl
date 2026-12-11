import { existsSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import {
  AGENT_NAME_PATTERN,
  AgentError,
  agentHome,
  agentSummary,
  listAgents,
  newAgent,
  removeAgent,
} from "./agents.ts"
import type { AgentSummary, EnsuredAgent } from "./agents.ts"
import { isProcessAlive, readAgentLock } from "./agent-lock.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export const API_AGENT_NAME_PATTERN = AGENT_NAME_PATTERN

export interface AgentView {
  name: string
  model: string
  running: boolean
  lastActiveAt?: string
}

export function agentRunning(home: string): boolean {
  const holder = readAgentLock(home)
  return holder !== undefined && isProcessAlive(holder.pid, holder.bootId)
}

export function readAgentViews(root: string): AgentView[] {
  return listAgents(root).map((summary) => viewOf(root, summary))
}

function viewOf(root: string, summary: AgentSummary): AgentView {
  const view: AgentView = {
    name: summary.name,
    model: summary.model,
    running: agentRunning(agentHome(root, summary.name)),
  }
  if (summary.lastActivity !== "") view.lastActiveAt = summary.lastActivity
  return view
}

export async function handleAgentsRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  segments: string[],
): Promise<void> {
  const name = segments[2]
  if (segments[3] !== undefined) {
    notFound(response)
    return
  }
  if (name === undefined) {
    await handleRoster(request, response, ctx, method)
    return
  }
  handleMember(response, ctx, method, name)
}

async function handleRoster(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method === "GET") {
    sendJson(response, 200, { agents: readAgentViews(ctx.root) })
    return
  }
  if (method === "POST") {
    await createAgent(request, response, ctx)
    return
  }
  methodNotAllowed(response, method, ["GET", "POST"])
}

async function createAgent(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
): Promise<void> {
  const body = await readJson(request)
  const name = requireName(body.name)
  const model = requireModel(body.model, ctx.defaultModel)
  const created = createNamedAgent(ctx, name, model)
  created.session.close()
  const summary = agentSummary(ctx.root, name)
  const agent: AgentView =
    summary === undefined
      ? { name, model: created.meta.model, running: false }
      : viewOf(ctx.root, summary)
  sendJson(response, 201, { agent })
}

function createNamedAgent(ctx: AppContext, name: string, model: string): EnsuredAgent {
  try {
    return newAgent({ root: ctx.root, name, cwd: ctx.workspace, model })
  } catch (error) {
    throw translate(error)
  }
}

function handleMember(response: ServerResponse, ctx: AppContext, method: string, rawName: string): void {
  if (method !== "DELETE") {
    methodNotAllowed(response, method, ["DELETE"])
    return
  }
  const name = requireName(decodeSegment(rawName))
  if (name === ctx.agent) {
    throw new HttpError(
      409,
      `refusing to delete "${name}": this server serves it — stop the server before removing its own agent`,
    )
  }
  const home = agentHome(ctx.root, name)
  if (!existsSync(home)) throw new HttpError(404, `agent "${name}" not found`)
  const holder = readAgentLock(home)
  if (holder !== undefined && isProcessAlive(holder.pid, holder.bootId)) {
    throw new HttpError(
      409,
      `agent "${name}" is running: ${holder.owner} (pid ${holder.pid}, started ${holder.startedAt || "unknown"}) — stop it before deleting`,
    )
  }
  try {
    removeAgent({ root: ctx.root, name })
  } catch (error) {
    throw translate(error)
  }
  sendNoContent(response)
}

function requireName(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "name must be a string")
  const name = value.trim()
  if (!API_AGENT_NAME_PATTERN.test(name)) {
    throw new HttpError(
      400,
      `invalid agent name: "${value}" (must match ${API_AGENT_NAME_PATTERN.source})`,
    )
  }
  return name
}

function requireModel(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "string") throw new HttpError(400, "model must be a string")
  const model = value.trim()
  return model === "" ? fallback : model
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, "invalid path encoding")
  }
}

function translate(error: unknown): unknown {
  if (!(error instanceof AgentError)) return error
  if (error.kind === "exists" || error.kind === "busy") return new HttpError(409, error.message)
  if (error.kind === "not-found") return new HttpError(404, error.message)
  return new HttpError(400, error.message)
}

function sendNoContent(response: ServerResponse): void {
  if (response.writableEnded) return
  response.writeHead(204, { "cache-control": "no-store" })
  response.end()
}
