import type { ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { openFocusCount } from "../memory/focus.ts"
import { liveMemoryCount } from "../memory/memories.ts"
import { openQuestionCount } from "../memory/questions.ts"
import { countOpenProposals, runningWorkers } from "./agent-routes.ts"
import { sendJson } from "./http.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export const COUNTS_PATH = "/api/counts"

export interface CountReading {
  count: number | null
  known: boolean
}

export interface CountsPayload {
  inbox: CountReading
  focus: CountReading
  workers: CountReading
  changes: CountReading
  memories: CountReading
}

const UNKNOWN: CountReading = { count: null, known: false }

export function readCounts(ctx: AppContext): CountsPayload {
  const db = memoryDb(ctx)
  return {
    inbox: measuredIn(db, openQuestionCount),
    focus: measuredIn(db, openFocusCount),
    workers: measured(() => runningWorkers(ctx)),
    changes: measuredIn(db, countOpenProposals),
    memories: measuredIn(db, liveMemoryCount),
  }
}

export function handleCountsRoute(response: ServerResponse, ctx: AppContext, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  sendJson(response, 200, readCounts(ctx))
}

function memoryDb(ctx: AppContext): DatabaseSync | undefined {
  try {
    return ctx.memory.handle()
  } catch {
    return undefined
  }
}

function measuredIn(db: DatabaseSync | undefined, read: (db: DatabaseSync) => number): CountReading {
  if (db === undefined) return { ...UNKNOWN }
  return measured(() => read(db))
}

function measured(read: () => number): CountReading {
  try {
    const value = read()
    if (!Number.isFinite(value)) return { ...UNKNOWN }
    return { count: Math.max(0, Math.trunc(value)), known: true }
  } catch {
    return { ...UNKNOWN }
  }
}
