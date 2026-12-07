import type { IncomingMessage, ServerResponse } from "node:http"
import type { LlmClient } from "../engine/types.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import type { AppContext } from "./route-shared.ts"
import { methodNotAllowed } from "./route-shared.ts"
import { compactionInFlight, startCompactionRun } from "./compaction-run.ts"
import type { CompactionStart } from "./compaction-run.ts"
import { lastActivityMs } from "./session-activity.ts"

export const COMPACTION_PATH = "/api/compaction"

export function compactingLlm(ctx: AppContext): LlmClient {
  const build = ctx.compactionLlm ?? ((model: string) => ctx.createLlm(model, "compaction"))
  return build(ctx.defaultModel)
}

export async function handleCompactionRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const body = await readJson(request)
  if (body.force !== undefined && typeof body.force !== "boolean") {
    throw new HttpError(400, "force must be true or false")
  }
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  if (compactionInFlight()) throw new HttpError(409, "a compaction run is already in flight")
  const lastActivity = lastActivityMs(ctx.agentHome)
  const started = await startCompactionRun({
    db,
    llm: () => compactingLlm(ctx),
    home: ctx.agentHome,
    cwd: ctx.workspace,
    model: ctx.defaultModel,
    force: body.force === true,
    lastEventAt: lastActivity === undefined ? null : new Date(lastActivity),
  })
  respondStarted(response, started)
}

function respondStarted(response: ServerResponse, started: CompactionStart): void {
  if (!started.ok) {
    throw new HttpError(started.kind === "failed" ? 502 : 409, started.reason)
  }
  const status = started.status
  if (started.summary.stopped === "failed") {
    sendJson(response, 502, {
      error: `compaction failed: ${started.summary.error ?? "the run recorded no reason"}`,
      summary: started.summary,
      status,
    })
    return
  }
  sendJson(response, 200, { ...started.summary, status })
}
