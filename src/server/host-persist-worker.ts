import { DatabaseSync } from "node:sqlite"
import { parentPort, workerData } from "node:worker_threads"
import { insertHostSample } from "../memory/store-metrics.ts"
import { buildHostSeriesPayload } from "./metrics-series.ts"
import { readTodayStats } from "./today-stats.ts"
import type { HostSample } from "./host-metrics.ts"

interface WorkerRequest {
  type?: string
  id?: number
  op?: string
  sample?: HostSample
  range?: string | null
  now?: string
}

const port = parentPort
const file = typeof workerData?.file === "string" ? workerData.file : ""
const db = new DatabaseSync(file)
db.exec("PRAGMA journal_mode = WAL")
db.exec("PRAGMA busy_timeout = 4000")

function reply(message: Record<string, unknown>): void {
  port?.postMessage(message)
}

function failMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function persistSample(sample: HostSample): void {
  let failure: unknown = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      insertHostSample(db, sample)
      reply({ type: "sample-result", ok: true })
      return
    } catch (error) {
      failure = error
    }
  }
  reply({ type: "sample-result", ok: false, error: failMessage(failure) })
}

function answerQuery(request: WorkerRequest): void {
  try {
    const now = new Date(typeof request.now === "string" ? request.now : Date.now())
    if (request.op === "hostSeries") {
      const payload = buildHostSeriesPayload(db, { range: request.range ?? "15m", now })
      reply({ type: "response", id: request.id, ok: true, payload })
      return
    }
    if (request.op === "today") {
      const payload = readTodayStats(db, now)
      reply({ type: "response", id: request.id, ok: true, payload })
      return
    }
    reply({ type: "response", id: request.id, ok: false, error: `unknown host query ${String(request.op)}` })
  } catch (error) {
    reply({ type: "response", id: request.id, ok: false, error: failMessage(error) })
  }
}

port?.on("message", (request: WorkerRequest) => {
  if (request.type === "sample" && request.sample !== undefined) {
    persistSample(request.sample)
    return
  }
  if (request.type === "query") {
    answerQuery(request)
    return
  }
  if (request.type === "close") {
    try {
      db.close()
    } catch {}
    process.exit(0)
  }
})
