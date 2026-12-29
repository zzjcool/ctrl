import type { IncomingMessage, ServerResponse } from "node:http"
import { MachineError, MachineService } from "../machines/service.ts"
import { createMachineMetricsCollector, unavailableMetricsSample, MACHINE_METRICS_LOCAL_MAX_AGE_MS, type MachineMetricsCollector, type MachineMetricsSample } from "../machines/metrics.ts"
import { latestHostSample } from "./host-metrics.ts"
import { inspectLocalSshEnvironment, inspectSshAgent } from "../machines/ssh.ts"
import { MAX_SSH_CONFIG_TEXT_BYTES, sshConfigHome } from "../machines/ssh-config.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export function isMachinesPath(_pathname: string, segments: string[]): boolean {
  return segments[0] === "api" && segments[1] === "machines"
}

const metricsCollectors = new WeakMap<AppContext, MachineMetricsCollector>()

function localMachineMetricsSample(nowMs: number): MachineMetricsSample {
  const sample = latestHostSample()
  const at = sample === null ? Number.NaN : Date.parse(sample.at)
  if (sample === null || !Number.isFinite(at) || nowMs - at > MACHINE_METRICS_LOCAL_MAX_AGE_MS) return unavailableMetricsSample("UNAVAILABLE", nowMs)
  if (sample.memory === null && sample.cpu === null && sample.network === null) return unavailableMetricsSample("UNAVAILABLE", nowMs)
  return {
    available: true,
    sampledAt: sample.at,
    cpuPercent: sample.cpu?.percent ?? null,
    memUsedBytes: sample.memory?.usedBytes ?? null,
    memTotalBytes: sample.memory?.totalBytes ?? null,
    memPercent: sample.memory?.percent ?? null,
    netRxBps: sample.network?.rxBytesPerSec ?? null,
    netTxBps: sample.network?.txBytesPerSec ?? null,
    error: null,
  }
}

function metricsCollectorFor(ctx: AppContext): MachineMetricsCollector {
  const existing = metricsCollectors.get(ctx)
  if (existing !== undefined) return existing
  const created = createMachineMetricsCollector({
    ctrlRoot: ctx.root,
    homeDir: sshConfigHome(ctx.env),
    env: ctx.env,
    sampleLocal: () => localMachineMetricsSample(Date.now()),
  })
  metricsCollectors.set(ctx, created)
  return created
}

function machinesService(ctx: AppContext): MachineService {
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, "memory database is unavailable")
  return new MachineService({
    db,
    ctrlRoot: ctx.root,
    homeDir: sshConfigHome(ctx.env),
    metrics: metricsCollectorFor(ctx),
    ...(ctx.portForwards === undefined ? {} : { portForwards: ctx.portForwards }),
  })
}

async function withMachineErrors<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof MachineError) throw new HttpError(error.status, error.message, error.body)
    throw error
  }
}

function decodeMachineId(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, "invalid machine id encoding")
  }
}

async function handleCollection(
  request: IncomingMessage,
  response: ServerResponse,
  service: MachineService,
  method: string,
): Promise<void> {
  if (method === "GET") {
    sendJson(response, 200, { machines: service.list() })
    return
  }
  if (method === "POST") {
    const body = await readJson(request)
    const machine = await withMachineErrors(() => service.create(body))
    sendJson(response, 201, machine)
    return
  }
  methodNotAllowed(response, method)
}

async function handleMachineItem(
  request: IncomingMessage,
  response: ServerResponse,
  service: MachineService,
  id: string,
  method: string,
): Promise<void> {
  if (method === "GET") {
    sendJson(response, 200, service.view(id, { detail: true }))
    return
  }
  if (method === "PATCH") {
    const body = await readJson(request)
    const machine = await withMachineErrors(() => service.update(id, body))
    sendJson(response, 200, machine)
    return
  }
  if (method === "DELETE") {
    const deleted = await withMachineErrors(() => service.delete(id))
    sendJson(response, 200, deleted)
    return
  }
  methodNotAllowed(response, method)
}

async function handleAction(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: MachineService,
  id: string,
  action: string,
  method: string,
): Promise<boolean> {
  if (action === "test") {
    if (method !== "POST") return methodNotAllowed(response, method), true
    sendJson(response, 200, await withMachineErrors(() => service.test(id)))
    return true
  }
  if (action === "probe") {
    if (method !== "POST") return methodNotAllowed(response, method), true
    sendJson(response, 200, await withMachineErrors(() => service.probe(id)))
    return true
  }
  if (action === "trust" || action === "credential") {
    if (method !== "POST") return methodNotAllowed(response, method), true
    const body = await readJson(request)
    const result =
      action === "trust"
        ? await withMachineErrors(() => service.trust(id, body))
        : await withMachineErrors(() => service.setCredential(id, body))
    sendJson(response, 200, result)
    return true
  }
  if (action === "metrics") {
    if (method !== "GET") return methodNotAllowed(response, method), true
    sendJson(response, 200, await withMachineErrors(() => service.metrics(id)))
    return true
  }
  if (action === "audit") {
    if (method !== "GET") return methodNotAllowed(response, method), true
    const rawLimit = url.searchParams.get("limit")
    const limit = rawLimit === null ? 100 : Number.parseInt(rawLimit, 10)
    const rawOffset = url.searchParams.get("offset")
    const offset = rawOffset === null ? 0 : Number.parseInt(rawOffset, 10)
    sendJson(response, 200, await withMachineErrors(() => service.audit(id, Number.isFinite(limit) ? limit : 100, Number.isFinite(offset) ? offset : 0)))
    return true
  }
  notFound(response)
  return true
}

async function handleForwardsRoute(
  request: IncomingMessage,
  response: ServerResponse,
  service: MachineService,
  segments: string[],
  method: string,
): Promise<void> {
  const machineId = decodeMachineId(segments[2] as string)
  const forwardId = segments[4] === undefined ? undefined : decodeMachineId(segments[4])
  const action = segments[5]
  if (forwardId === undefined) {
    if (method === "GET") {
      const detail = await withMachineErrors(() => service.view(machineId, { detail: true }))
      sendJson(response, 200, { forwards: Array.isArray(detail.forwards) ? detail.forwards : [] })
      return
    }
    if (method === "POST") {
      const body = await readJson(request)
      sendJson(response, 201, await withMachineErrors(() => service.forwards.create(machineId, body)))
      return
    }
    methodNotAllowed(response, method)
    return
  }
  if (action === undefined) {
    if (method === "GET") {
      const detail = await withMachineErrors(() => service.view(machineId, { detail: true }))
      const list = Array.isArray(detail.forwards) ? detail.forwards as Array<Record<string, unknown>> : []
      const found = list.find((item) => item.id === forwardId)
      if (found === undefined) throw new HttpError(404, `port forward not found: ${forwardId}`)
      sendJson(response, 200, found)
      return
    }
    if (method === "PATCH") {
      const body = await readJson(request)
      sendJson(response, 200, await withMachineErrors(() => service.forwards.update(machineId, forwardId, body)))
      return
    }
    if (method === "DELETE") {
      sendJson(response, 200, await withMachineErrors(() => service.forwards.delete(machineId, forwardId)))
      return
    }
    methodNotAllowed(response, method)
    return
  }
  if (action === "start" || action === "stop") {
    if (method !== "POST") {
      methodNotAllowed(response, method)
      return
    }
    const result = action === "start"
      ? await withMachineErrors(() => service.forwards.start(machineId, forwardId))
      : await withMachineErrors(() => service.forwards.stop(machineId, forwardId))
    sendJson(response, 200, result)
    return
  }
  notFound(response)
}

async function handleSshInspectionRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
  service: MachineService,
): Promise<boolean> {
  if (segments.length === 4 && segments[2] === "ssh-config" && segments[3] === "parse") {
    if (method !== "POST") {
      methodNotAllowed(response, method)
      return true
    }
    const body = await readJson(request, { maxBytes: MAX_SSH_CONFIG_TEXT_BYTES * 2 + 4096 })
    const parsed = await withMachineErrors(() => service.sshConfigCandidatesFromText(body.text, body.origin))
    sendJson(response, 200, parsed)
    return true
  }
  if (segments.length !== 3) return false
  if (segments[2] === "ssh-config") {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return true
    }
    sendJson(response, 200, service.sshConfigCandidates(ctx.env.CTRL_CONTAINER === "1"))
    return true
  }
  if (segments[2] === "ssh-agent") {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return true
    }
    sendJson(response, 200, await inspectSshAgent(process.env))
    return true
  }
  if (segments[2] === "ssh-local") {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return true
    }
    sendJson(response, 200, await inspectLocalSshEnvironment(ctx.env, sshConfigHome(ctx.env)))
    return true
  }
  return false
}

export async function handleMachinesRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<boolean> {
  if (!isMachinesPath(url.pathname, segments)) return false
  if (segments.length > 6) {
    notFound(response)
    return true
  }
  const service = machinesService(ctx)
  const id = segments[2] === undefined ? undefined : decodeMachineId(segments[2])
  const action = segments[3]
  try {
    if (id !== undefined && action === "forwards") {
      await handleForwardsRoute(request, response, service, segments, method)
      return true
    }
    if (segments.length > 4) {
      notFound(response)
      return true
    }
    if (await handleSshInspectionRoute(request, response, ctx, url, method, segments, service)) return true
    if (segments.length === 3 && segments[2] === "test") {
      if (method !== "POST") {
        methodNotAllowed(response, method)
        return true
      }
      const body = await readJson(request)
      const controller = new AbortController()
      const abort = (): void => controller.abort()
      request.once("aborted", abort)
      response.once("close", () => {
        if (!response.writableEnded) abort()
      })
      try {
        sendJson(response, 200, await withMachineErrors(() => service.testDraft(body, { signal: controller.signal })))
      } finally {
        request.off("aborted", abort)
      }
      return true
    }
    if (id === undefined) {
      await handleCollection(request, response, service, method)
      return true
    }
    if (action === undefined) {
      await handleMachineItem(request, response, service, id, method)
      return true
    }
    return await handleAction(request, response, url, service, id, action, method)
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error instanceof MachineError) throw new HttpError(error.status, error.message, error.body)
    throw error
  }
}
