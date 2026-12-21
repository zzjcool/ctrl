import { Worker } from "node:worker_threads"
import { extname } from "node:path"
import { fileURLToPath } from "node:url"
import type { HostSample } from "./host-types.ts"

interface WorkerReply {
  id?: number
  type?: string
  ok?: boolean
  error?: string
  payload?: unknown
}

interface PendingRequest {
  resolve: (payload: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface WorkerHandlers {
  onError: (detail: string) => void
  onSuccess: () => void
}

const QUERY_TIMEOUT_MS = 5_000

let worker: Worker | null = null
let nextId = 1
let handlers: WorkerHandlers | undefined
const pending = new Map<number, PendingRequest>()

function rejectPending(error: Error): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.reject(error)
  }
  pending.clear()
}

function settle(id: number | undefined, ok: boolean, payload: unknown, error: unknown): void {
  if (id === undefined) return
  const entry = pending.get(id)
  if (entry === undefined) return
  pending.delete(id)
  clearTimeout(entry.timer)
  if (ok) entry.resolve(payload)
  else entry.reject(new Error(typeof error === "string" && error !== "" ? error : "host worker request failed"))
}

function onMessage(reply: WorkerReply): void {
  if (reply.type === "sample-result") {
    if (reply.ok === true) handlers?.onSuccess()
    else handlers?.onError(typeof reply.error === "string" ? reply.error : "persist failed")
    return
  }
  if (reply.type === "response") {
    settle(reply.id, reply.ok === true, reply.payload, reply.error)
  }
}

function deactivate(reason: string): void {
  const current = worker
  worker = null
  if (current !== null) {
    current.removeAllListeners()
    try {
      void current.terminate()
    } catch {}
  }
  rejectPending(new Error(reason))
  handlers?.onError(reason)
}

export function hostWorkerActive(): boolean {
  return worker !== null
}

export function startHostWorker(file: string, nextHandlers: WorkerHandlers): boolean {
  stopHostWorker()
  handlers = nextHandlers
  try {
    const ext = extname(fileURLToPath(import.meta.url))
    const url = new URL(`./host-persist-worker${ext}`, import.meta.url)
    const created = new Worker(url, { workerData: { file } })
    created.unref()
    created.on("message", (reply: WorkerReply) => onMessage(reply))
    created.on("error", (error: Error) => {
      if (worker === created) deactivate(error.message)
    })
    created.on("exit", (code: number) => {
      if (worker === created && code !== 0) deactivate(`host worker exited with code ${code}`)
      else if (worker === created) worker = null
    })
    worker = created
    return true
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    handlers?.onError(detail)
    return false
  }
}

export function stopHostWorker(): void {
  const current = worker
  worker = null
  rejectPending(new Error("host worker stopped"))
  if (current === null) return
  handlers = undefined
  current.removeAllListeners("message")
  current.removeAllListeners("exit")
  current.removeAllListeners("error")
  current.on("error", () => {})
  current.on("exit", () => {})
  try {
    current.postMessage({ type: "close" })
    current.unref()
  } catch {}
}

export function postHostSample(sample: HostSample): boolean {
  const current = worker
  if (current === null) return false
  try {
    current.postMessage({ type: "sample", id: nextId++, sample })
    return true
  } catch {
    return false
  }
}

export function queryHostWorker<T>(op: string, request: Record<string, unknown>): Promise<T> {
  const current = worker
  if (current === null) return Promise.reject(new Error("host worker unavailable"))
  const id = nextId++
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`host worker ${op} timed out`))
    }, QUERY_TIMEOUT_MS)
    timer.unref?.()
    pending.set(id, {
      resolve: (payload) => resolve(payload as T),
      reject,
      timer,
    })
    try {
      current.postMessage({ type: "query", id, op, ...request })
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
