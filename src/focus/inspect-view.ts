import type { ToolResult } from "../engine/types.ts"
import { parseStringBatch } from "../shared/tool-batch.ts"
import type { FocusActorService } from "./service.ts"
import type { FocusActorView } from "./service-helpers.ts"

function unexpectedParameter(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key) && args[key] !== undefined)
  if (extra.length === 0) return undefined
  return `unexpected parameter(s): ${extra.join(", ")}`
}

function inspectOk(output: string): ToolResult {
  return { ok: true, output }
}

function inspectFail(output: string): ToolResult {
  return { ok: false, output }
}

const INSPECT_OUTPUT_BUDGET = 7_400

type InspectDetail = "summary" | "full"

function clipHead(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}… [省略 ${text.length - max} 字]`
}

function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text
  const marker = ` … [省略 ${text.length - max} 字，保留首尾] … `
  if (max <= marker.length + 2) return clipHead(text, max)
  const keep = max - marker.length
  const head = Math.ceil(keep / 2)
  const tail = keep - head
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`
}

function inspectSummary(view: FocusActorView): Record<string, unknown> {
  const last = view.messages.at(-1)
  const usage = view.usage
  return {
    id: view.id,
    title: view.title,
    actorState: view.actorState,
    actorStatus: view.actorStatus,
    ...(view.repo === undefined ? {} : { repo: view.repo }),
    cwd: view.cwd,
    stages: view.stages ?? [],
    stageCurrent: view.stageCurrent ?? "",
    ...(view.stageSummary === undefined ? {} : { stageSummary: clipHead(view.stageSummary, 160) }),
    ...(view.key === undefined ? {} : { key: view.key }),
    ...(view.roleId === undefined ? {} : { roleId: view.roleId }),
    ...(view.roleName === undefined ? {} : { roleName: view.roleName }),
    ...(view.queuePosition === undefined ? {} : { queuePosition: view.queuePosition }),
    ...(view.waitingOn === undefined || view.waitingOn.length === 0 ? {} : { waitingOn: view.waitingOn }),
    ...(view.deliverable === undefined ? {} : { deliverablePreview: clipHead(view.deliverable, 200) }),
    ...(view.lastError === undefined ? {} : { lastError: clipHead(view.lastError.message, 240) }),
    ...(last === undefined ? {} : {
      lastMessage: {
        seq: last.seq,
        sender: last.sender,
        createdAt: last.createdAt,
        text: clipHead(last.text, 200),
      },
    }),
    activeSubagents: view.activeSubagents,
    usage: { calls: usage.calls, steps: usage.steps, totalTokens: usage.totalTokens, durationMs: usage.durationMs },
    updatedAt: view.updatedAt,
  }
}

function compactInspectView(view: FocusActorView, scale: number): Record<string, unknown> {
  const fieldMax = Math.max(80, Math.floor(400 * scale))
  const evidenceLimit = Math.max(2, Math.min(12, Math.ceil(12 * scale)))
  const messageLimit = Math.max(1, Math.min(5, Math.ceil(5 * scale)))
  const checks = (view.checks ?? []).map((check) => ({
    ...check,
    ...(check.run === undefined ? {} : { run: clipHead(check.run, fieldMax) }),
    ...(check.expect === undefined ? {} : { expect: clipHead(check.expect, fieldMax) }),
  }))
  const lastError = view.lastError === undefined
    ? undefined
    : {
        ...view.lastError,
        message: clipHead(view.lastError.message, Math.max(120, Math.floor(400 * scale))),
        ...(view.lastError.cause === undefined ? {} : { cause: clipHead(view.lastError.cause, Math.max(120, Math.floor(400 * scale))) }),
        ...(view.lastError.stack === undefined ? {} : { stack: clipHead(view.lastError.stack, Math.max(120, Math.floor(600 * scale))) }),
      }
  return {
    ...view,
    goal: clipHead(view.goal, Math.max(120, Math.floor(1_600 * scale))),
    ...(view.deliverable === undefined ? {} : { deliverable: clipMiddle(view.deliverable, Math.max(120, Math.floor(1_800 * scale))) }),
    evidence: view.evidence.slice(-evidenceLimit).map((item) => clipMiddle(item, Math.max(80, Math.floor(280 * scale)))),
    checks,
    messages: view.messages.slice(-messageLimit).map((message) => ({
      ...message,
      text: clipHead(message.text, Math.max(80, Math.floor(320 * scale))),
    })),
    ...(view.stageSummary === undefined ? {} : { stageSummary: clipHead(view.stageSummary, Math.max(120, Math.floor(240 * scale))) }),
    ...(view.why === undefined ? {} : { why: clipHead(view.why, Math.max(120, Math.floor(600 * scale))) }),
    ...(view.reason === undefined ? {} : { reason: clipHead(view.reason, Math.max(120, Math.floor(600 * scale))) }),
    ...(lastError === undefined ? {} : { lastError }),
  }
}

function compactInspectViewToFit(view: FocusActorView): Record<string, unknown> {
  for (const scale of [1, 0.7, 0.5, 0.35, 0.25]) {
    const candidate = compactInspectView(view, scale)
    if (JSON.stringify(candidate).length <= INSPECT_OUTPUT_BUDGET) return candidate
  }
  return {
    ...inspectSummary(view),
    goal: clipHead(view.goal, 300),
    ...(view.deliverable === undefined ? {} : { deliverable: clipMiddle(view.deliverable, 400) }),
    evidence: view.evidence.slice(-4).map((item) => clipMiddle(item, 120)),
  }
}

function readInspectDetail(args: Record<string, unknown>): { value?: InspectDetail; problem?: string } {
  if (args.detail === undefined) return {}
  if (args.detail === "summary" || args.detail === "full") return { value: args.detail }
  return { problem: `detail must be "summary" or "full" (got ${JSON.stringify(args.detail)})` }
}

function serializeInspectList(items: readonly Record<string, unknown>[], missing: readonly string[], detail: InspectDetail): string {
  const body = { focuses: items, ...(missing.length === 0 ? {} : { missing }) }
  const text = JSON.stringify(body)
  if (text.length <= INSPECT_OUTPUT_BUDGET || detail === "summary") return text
  return JSON.stringify({
    focuses: items,
    ...(missing.length === 0 ? {} : { missing }),
    note: `detail=full list exceeded ${INSPECT_OUTPUT_BUDGET} chars; inspect one focus_id for full detail`,
  })
}

function inspectBatch(service: FocusActorService, ids: readonly string[], detail: InspectDetail): ToolResult {
  const focuses: Record<string, unknown>[] = []
  const views: FocusActorView[] = []
  const missing: string[] = []
  for (const id of ids) {
    const view = service.inspectFocus(id)
    if (view === undefined) missing.push(id)
    else {
      views.push(view)
      focuses.push(detail === "full" ? compactInspectViewToFit(view) : inspectSummary(view))
    }
  }
  if (focuses.length === 0 && missing.length > 0) return inspectFail(`focus not found: ${missing.join(", ")}`)
  let text = serializeInspectList(focuses, missing, detail)
  if (detail === "full" && text.includes('"note"') && views.length > 0) {
    text = JSON.stringify({
      focuses: views.map((view) => inspectSummary(view)),
      ...(missing.length === 0 ? {} : { missing }),
      note: `detail=full list exceeded ${INSPECT_OUTPUT_BUDGET} chars; inspect one focus_id for full detail`,
    })
  }
  return inspectOk(text)
}

export function executeInspect(service: FocusActorService, args: Record<string, unknown>, batchLimit: number): ToolResult {
  const extra = unexpectedParameter(args, ["focus_id", "focus_ids", "detail"])
  if (extra !== undefined) return inspectFail(extra)
  const detail = readInspectDetail(args)
  if (detail.problem !== undefined) return inspectFail(detail.problem)
  const parsed = parseStringBatch(args, {
    singleKey: "focus_id",
    batchKey: "focus_ids",
    maxItems: batchLimit,
    rejectOverflow: true,
    allowEmpty: true,
  })
  if (!parsed.ok) return inspectFail(parsed.error)
  if (parsed.values.length === 0) {
    const mode = detail.value ?? "summary"
    const views = service.inspectFocus()
    const entries = views.map((view) => (mode === "full" ? compactInspectViewToFit(view) : inspectSummary(view)))
    let text = JSON.stringify(entries)
    if (mode === "full" && text.length > INSPECT_OUTPUT_BUDGET) {
      text = JSON.stringify(views.map((view) => inspectSummary(view)))
    }
    return inspectOk(text)
  }
  if (!parsed.usedBatch && parsed.values.length === 1) {
    const id = parsed.values[0] ?? ""
    const view = service.inspectFocus(id)
    if (view === undefined) return inspectFail(`focus ${id} not found`)
    return inspectOk(JSON.stringify(detail.value === "summary" ? inspectSummary(view) : compactInspectViewToFit(view)))
  }
  return inspectBatch(service, parsed.values, detail.value ?? "summary")
}
