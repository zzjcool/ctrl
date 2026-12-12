import type { IncomingMessage, ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { HUMAN_ACTOR, rollbackCompactionOps } from "../memory/compaction-rollback.ts"
import { PURGE_OP } from "../memory/domain-rollback.ts"
import type { RollbackSummary } from "../memory/compaction-rollback.ts"
import { getMemory } from "../memory/memories.ts"
import {
  MEMORY_OP_HISTORY_LIMIT,
  MEMORY_OP_HISTORY_MAX,
  MEMORY_WRITE_VIEW_LIMIT,
  listMemoryOpsForTarget,
  listRecentMemoryWrites,
  readOpRollbackState,
} from "../memory/memory-op-history.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/

export function isMemoryAdminPath(segments: string[]): boolean {
  if (segments[1] === "memory-ops") return true
  return segments[1] === "memories" && segments[3] === "ops" && segments[4] === undefined
}

export async function handleMemoryAdminRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  const db = memoryDb(ctx)
  if (segments[1] === "memory-ops") {
    if (segments[2] === undefined) {
      handleRecentWrites(response, db, url, method)
      return
    }
    await handleOpRollback(request, response, db, ctx, method, segments)
    return
  }
  await handleOpHistory(response, db, url, method, segments)
}

function handleRecentWrites(response: ServerResponse, db: DatabaseSync, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method, ["GET"])
    return
  }
  const writes = listRecentMemoryWrites(db, historyLimit(url, MEMORY_WRITE_VIEW_LIMIT))
  sendJson(response, 200, { ops: writes, count: writes.length })
}

async function handleOpRollback(
  request: IncomingMessage,
  response: ServerResponse,
  db: DatabaseSync,
  ctx: AppContext,
  method: string,
  segments: string[],
): Promise<void> {
  if (segments[3] !== "rollback" || segments[4] !== undefined) {
    notFound(response)
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method, ["POST"])
    return
  }
  const opId = segments[2]
  if (opId === undefined || !ID_PATTERN.test(opId)) throw new HttpError(400, "invalid memory op id")
  await readJson(request)
  const state = readOpRollbackState(db, opId)
  if (!state.found || state.row === undefined) throw new HttpError(404, state.reason ?? `no memory op ${opId}`)
  if (state.row.isRollback) throw new HttpError(400, `op ${opId} is a rollback: rolling back a rollback is not a thing`)
  if (state.row.op === PURGE_OP) {
    throw new HttpError(400, `op ${opId} purged a tombstone: the row is gone and a purge is never replayed`)
  }
  if (!state.row.accepted) throw new HttpError(409, `op ${opId} was rejected, so there is nothing to undo`)
  if (state.row.rolledBackAt !== null) {
    throw new HttpError(409, `op ${opId} was already rolled back at ${state.row.rolledBackAt}`)
  }
  const summary = rollbackCompactionOps(db, { opId, actor: HUMAN_ACTOR, agentHome: ctx.agentHome, now: new Date() })
  if (summary.replayed === 0) {
    throw new HttpError(409, summary.reason ?? `nothing was replayed for op ${opId}`)
  }
  if (!summary.ok) {
    sendJson(response, 500, {
      error: summary.reason ?? `the rollback of op ${opId} only half finished`,
      rollback: rollbackView(opId, summary),
    })
    return
  }
  sendJson(response, 200, { rollback: rollbackView(opId, summary) })
}

function historyLimit(url: URL, fallback: number = MEMORY_OP_HISTORY_LIMIT): number {
  const raw = (url.searchParams.get("limit") ?? "").trim()
  if (raw === "") return fallback
  if (!/^\d+$/u.test(raw)) throw new HttpError(400, `limit must be an integer between 1 and ${MEMORY_OP_HISTORY_MAX}`)
  const parsed = Number.parseInt(raw, 10)
  if (parsed < 1 || parsed > MEMORY_OP_HISTORY_MAX) {
    throw new HttpError(400, `limit must be an integer between 1 and ${MEMORY_OP_HISTORY_MAX}`)
  }
  return parsed
}

function handleOpHistory(response: ServerResponse, db: DatabaseSync, url: URL, method: string, segments: string[]): void {
  const id = segments[2]
  if (segments[3] !== "ops" || segments[4] !== undefined || id === undefined) {
    notFound(response)
    return
  }
  if (method !== "GET") {
    methodNotAllowed(response, method, ["GET"])
    return
  }
  if (!ID_PATTERN.test(id)) throw new HttpError(400, "invalid memory id")
  if (getMemory(db, id) === undefined) throw new HttpError(404, `no memory ${id}`)
  const ops = listMemoryOpsForTarget(db, id, historyLimit(url))
  sendJson(response, 200, { id, ops, count: ops.length })
}

function rollbackView(opId: string, summary: RollbackSummary): Record<string, unknown> {
  return {
    opId,
    ok: summary.ok,
    replayed: summary.replayed,
    restored: summary.restored,
    deleted: summary.deleted,
    edgesRemoved: summary.edgesRemoved,
    agentsMd: summary.agentsMd,
    agentsMdRemoved: summary.agentsMdRemoved,
    conflicts: summary.conflicts,
    missing: summary.missing,
    kept: summary.kept,
    profiles: summary.profiles,
    profilesRemoved: summary.profilesRemoved,
    reason: summary.reason ?? null,
  }
}

function memoryDb(ctx: AppContext): DatabaseSync {
  const db = ctx.memory.handle()
  if (db === undefined) {
    throw new HttpError(503, `memory database unavailable${ctx.memory.error !== undefined ? `: ${ctx.memory.error}` : ""}`)
  }
  return db
}
