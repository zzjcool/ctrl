import type { SettledFrame, WorkerCommandAck, WorkerSteerMode } from "../ports/worker.ts"
import type { FocusDaemonOp, FocusDaemonWorkerStartSpec } from "./focus-protocol.ts"

export interface DaemonWorkerRequester {
  workerRequest<T>(op: FocusDaemonOp, fields: Record<string, unknown>): Promise<T>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function parseSettledFrameValue(value: unknown): SettledFrame | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (typeof record.jobId !== "string" || record.jobId === "") return undefined
  if (typeof record.at !== "string" || record.at === "") return undefined
  if (record.outcome !== "exited" && record.outcome !== "failed" && record.outcome !== "killed" && record.outcome !== "cancelled") {
    return undefined
  }
  if (record.code !== null && typeof record.code !== "number") return undefined
  return {
    v: typeof record.v === "number" ? record.v : 1,
    type: "settled",
    jobId: record.jobId,
    outcome: record.outcome,
    code: record.code,
    at: record.at,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    ...(typeof record.usage === "object" && record.usage !== null
      ? { usage: record.usage as SettledFrame["usage"] }
      : {}),
  }
}

export async function startDaemonWorker(
  runtime: DaemonWorkerRequester,
  spec: FocusDaemonWorkerStartSpec,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const data = await runtime.workerRequest<unknown>("worker_start", { spec })
    const record = asRecord(data)
    if (record?.ok === false) {
      return { ok: false, error: typeof record.error === "string" ? record.error : "worker_start refused" }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

export async function stopDaemonWorker(
  runtime: DaemonWorkerRequester,
  jobId: string,
  reason?: string,
): Promise<{ ok: boolean; reason?: string; error?: string }> {
  try {
    const data = await runtime.workerRequest<unknown>("worker_stop", {
      jobId,
      ...(reason === undefined ? {} : { reason }),
    })
    const record = asRecord(data)
    if (record?.ok === true) return { ok: true }
    return {
      ok: false,
      ...(typeof record?.reason === "string" ? { reason: record.reason } : {}),
      ...(typeof record?.error === "string" ? { error: record.error } : {}),
    }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

export async function steerDaemonWorker(
  runtime: DaemonWorkerRequester,
  jobId: string,
  text: string,
  mode: WorkerSteerMode = "steer",
): Promise<WorkerCommandAck> {
  try {
    const data = await runtime.workerRequest<unknown>("worker_steer", { jobId, text, mode })
    const record = asRecord(data)
    if (record?.ok === true) return { ok: true, disposition: "queued" }
    const reason = typeof record?.reason === "string" ? record.reason : "rejected"
    return {
      ok: false,
      reason: reason === "exited" || reason === "not-steerable" ? "exited" : "rejected",
      ...(typeof record?.error === "string" ? { error: record.error } : {}),
    }
  } catch (error) {
    return { ok: false, reason: "rejected", error: errorText(error) }
  }
}

export async function daemonWorkerStatus(
  runtime: DaemonWorkerRequester,
  jobId: string,
): Promise<{ state: string; frame?: SettledFrame }> {
  try {
    const data = await runtime.workerRequest<unknown>("worker_status", { jobId })
    const record = asRecord(data)
    const state = typeof record?.state === "string" ? record.state : "unknown"
    const frame = record?.frame === undefined ? undefined : parseSettledFrameValue(record.frame)
    return { state, ...(frame === undefined ? {} : { frame }) }
  } catch {
    return { state: "unreachable" }
  }
}

export async function listDaemonWorkers(
  runtime: DaemonWorkerRequester,
): Promise<{ jobIds: string[]; settledJobIds: string[] }> {
  try {
    const data = await runtime.workerRequest<unknown>("worker_list", {})
    const record = asRecord(data)
    const jobIds = Array.isArray(record?.jobIds) ? record.jobIds.filter((id): id is string => typeof id === "string") : []
    const settledJobIds = Array.isArray(record?.settledJobIds)
      ? record.settledJobIds.filter((id): id is string => typeof id === "string")
      : []
    return { jobIds, settledJobIds }
  } catch {
    return { jobIds: [], settledJobIds: [] }
  }
}
