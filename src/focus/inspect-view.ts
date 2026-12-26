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

export const INSPECT_SECTION_DEFAULT_LIMIT = 6_000
export const INSPECT_SECTION_MAX_LIMIT = 6_000

type InspectDetail = "summary" | "full"
type InspectSection = "report" | "deliverable" | "evidence"
type ReportSection = "deliverable" | "evidence"

function charLength(text: string): number {
  return Array.from(text).length
}

function clipHead(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, max).join("")}… [省略 ${chars.length - max} 字]`
}

function clipMiddle(text: string, max: number, hint?: string): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  const omitted = chars.length - max
  const marker = hint === undefined
    ? ` … [省略 ${omitted} 字，保留首尾] … `
    : ` … [省略 ${omitted} 字，保留首尾；${hint}] … `
  const markerLength = charLength(marker)
  if (max <= markerLength + 2) return clipHead(text, max)
  const keep = max - markerLength
  const head = Math.ceil(keep / 2)
  const tail = keep - head
  return `${chars.slice(0, head).join("")}${marker}${chars.slice(chars.length - tail).join("")}`
}

function sectionReadHint(section: ReportSection): string {
  return `用 focus_inspect(section="${section}", offset=0, limit=${INSPECT_SECTION_DEFAULT_LIMIT}) 分段读取`
}

function pageArgs(
  focusId: string,
  section: InspectSection,
  offset: number,
  limit: number = INSPECT_SECTION_DEFAULT_LIMIT,
): Record<string, unknown> {
  return { focus_id: focusId, section, offset, limit }
}

function pageHint(args: Record<string, unknown>): string {
  return `focus_inspect(${JSON.stringify(args)})`
}

function evidenceCharLength(evidence: readonly string[]): number {
  return evidence.reduce((sum, item) => sum + charLength(item), 0)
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
    ...(view.machineId === undefined ? {} : { machineId: view.machineId }),
    ...(view.machineName === undefined ? {} : { machineName: view.machineName }),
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

function inspectShellView(view: FocusActorView, scale: number): Record<string, unknown> {
  const fieldMax = Math.max(80, Math.floor(400 * scale))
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

function reportPagingFor(
  view: FocusActorView,
  complete: { deliverable: boolean; evidence: boolean },
): Record<string, unknown> | undefined {
  const paging: Record<string, unknown> = {}
  if (!complete.deliverable && view.deliverable !== undefined) {
    const next = pageArgs(view.id, "deliverable", 0)
    paging.deliverable = {
      totalChars: charLength(view.deliverable),
      next,
      hint: pageHint(next),
    }
  }
  if (!complete.evidence) {
    const next = pageArgs(view.id, "evidence", 0)
    paging.evidence = {
      totalChars: evidenceCharLength(view.evidence),
      evidenceCount: view.evidence.length,
      next,
      hint: pageHint(next),
    }
  }
  return Object.keys(paging).length === 0 ? undefined : paging
}

function completeReportView(view: FocusActorView, shell: Record<string, unknown>): Record<string, unknown> {
  return {
    ...shell,
    ...(view.deliverable === undefined ? {} : { deliverable: view.deliverable }),
    evidence: view.evidence,
  }
}

function clippedReportView(
  view: FocusActorView,
  shell: Record<string, unknown>,
  scale: number,
): Record<string, unknown> {
  const deliverableMax = Math.max(120, Math.floor(1_800 * scale))
  const evidenceMax = Math.max(120, Math.floor(280 * scale))
  const evidenceLimit = Math.max(2, Math.min(12, Math.ceil(12 * scale)))
  const shownEvidence = view.evidence.slice(-evidenceLimit)
  const dropped = view.evidence.length - shownEvidence.length
  const deliverableComplete = view.deliverable === undefined || charLength(view.deliverable) <= deliverableMax
  const evidenceComplete = dropped === 0 && shownEvidence.every((item) => charLength(item) <= evidenceMax)
  const evidence = [
    ...(dropped > 0 ? [`… [省略前 ${dropped} 条 evidence；${sectionReadHint("evidence")}]`] : []),
    ...shownEvidence.map((item) => clipMiddle(item, evidenceMax, sectionReadHint("evidence"))),
  ]
  const paging = reportPagingFor(view, { deliverable: deliverableComplete, evidence: evidenceComplete })
  return {
    ...shell,
    ...(view.deliverable === undefined
      ? {}
      : { deliverable: clipMiddle(view.deliverable, deliverableMax, sectionReadHint("deliverable")) }),
    evidence,
    ...(paging === undefined ? {} : { reportPaging: paging }),
  }
}

function fallbackInspectView(view: FocusActorView): Record<string, unknown> {
  const evidenceMax = 120
  const shownEvidence = view.evidence.slice(-4)
  const dropped = view.evidence.length - shownEvidence.length
  const deliverableComplete = view.deliverable === undefined || charLength(view.deliverable) <= 400
  const evidenceComplete = dropped === 0 && shownEvidence.every((item) => charLength(item) <= evidenceMax)
  const evidence = [
    ...(dropped > 0 ? [`… [省略前 ${dropped} 条 evidence；${sectionReadHint("evidence")}]`] : []),
    ...shownEvidence.map((item) => clipMiddle(item, evidenceMax, sectionReadHint("evidence"))),
  ]
  const paging = reportPagingFor(view, { deliverable: deliverableComplete, evidence: evidenceComplete })
  return {
    ...inspectSummary(view),
    goal: clipHead(view.goal, 300),
    ...(view.deliverable === undefined
      ? {}
      : { deliverable: clipMiddle(view.deliverable, 400, sectionReadHint("deliverable")) }),
    evidence,
    ...(paging === undefined ? {} : { reportPaging: paging }),
  }
}

function compactInspectViewToFit(view: FocusActorView): Record<string, unknown> {
  for (const scale of [1, 0.7, 0.5, 0.35, 0.25, 0.15, 0.1]) {
    const candidate = completeReportView(view, inspectShellView(view, scale))
    if (JSON.stringify(candidate).length <= INSPECT_OUTPUT_BUDGET) return candidate
  }
  for (const scale of [1, 0.7, 0.5, 0.35, 0.25]) {
    const candidate = clippedReportView(view, inspectShellView(view, scale), scale)
    if (JSON.stringify(candidate).length <= INSPECT_OUTPUT_BUDGET) return candidate
  }
  return fallbackInspectView(view)
}

function readInspectDetail(args: Record<string, unknown>): { value?: InspectDetail; problem?: string } {
  if (args.detail === undefined) return {}
  if (args.detail === "summary" || args.detail === "full") return { value: args.detail }
  return { problem: `detail must be "summary" or "full" (got ${JSON.stringify(args.detail)})` }
}

function readInspectSection(args: Record<string, unknown>): { value?: InspectSection; problem?: string } {
  if (args.section === undefined) return {}
  if (args.section === "report" || args.section === "deliverable" || args.section === "evidence") {
    return { value: args.section }
  }
  return { problem: `section must be "report", "deliverable" or "evidence" (got ${JSON.stringify(args.section)})` }
}

function readOffset(args: Record<string, unknown>): { value?: number; problem?: string } {
  if (args.offset === undefined) return {}
  const value = args.offset
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return { problem: `offset must be a non-negative integer (got ${JSON.stringify(value)}); 请传 0 或更大的 Unicode 字符偏移` }
  }
  return { value }
}

function readSectionLimit(args: Record<string, unknown>): { value?: number; problem?: string } {
  if (args.limit === undefined) return {}
  const value = args.limit
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > INSPECT_SECTION_MAX_LIMIT) {
    return {
      problem:
        `limit must be an integer 1–${INSPECT_SECTION_MAX_LIMIT} (got ${JSON.stringify(value)}); ` +
        `请传 1–${INSPECT_SECTION_MAX_LIMIT} 之间的字符数，或省略使用默认 ${INSPECT_SECTION_DEFAULT_LIMIT}`,
    }
  }
  return { value }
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

interface StreamSegment {
  kind: ReportSection
  index?: number
  chars: string[]
  start: number
}

interface SectionStream {
  segments: StreamSegment[]
  totalChars: number
}

function sectionStream(view: FocusActorView, section: InspectSection): SectionStream {
  const segments: StreamSegment[] = []
  let start = 0
  if ((section === "deliverable" || section === "report") && view.deliverable !== undefined) {
    const chars = Array.from(view.deliverable)
    segments.push({ kind: "deliverable", chars, start })
    start += chars.length
  }
  if (section === "evidence" || section === "report") {
    for (const [index, item] of view.evidence.entries()) {
      const chars = Array.from(item)
      segments.push({ kind: "evidence", index, chars, start })
      start += chars.length
    }
  }
  return { segments, totalChars: start }
}

function sliceSegment(segment: StreamSegment, start: number, end: number): { offset: number; text: string } | undefined {
  const segmentEnd = segment.start + segment.chars.length
  if (segmentEnd <= start || segment.start >= end) return undefined
  const localStart = Math.max(0, start - segment.start)
  const localEnd = Math.min(segment.chars.length, end - segment.start)
  if (localEnd <= localStart) return undefined
  return { offset: localStart, text: segment.chars.slice(localStart, localEnd).join("") }
}

function reportCounts(stream: SectionStream): { deliverableChars: number; evidenceChars: number; evidenceCount: number } {
  let deliverableChars = 0
  let evidenceChars = 0
  let evidenceCount = 0
  for (const segment of stream.segments) {
    if (segment.kind === "deliverable") deliverableChars += segment.chars.length
    else {
      evidenceChars += segment.chars.length
      evidenceCount += 1
    }
  }
  return { deliverableChars, evidenceChars, evidenceCount }
}

function pageResponse(
  view: FocusActorView,
  section: InspectSection,
  stream: SectionStream,
  offset: number,
  limit: number,
  count: number,
  counts: { deliverableChars: number; evidenceChars: number; evidenceCount: number },
): Record<string, unknown> {
  const end = offset + count
  const totalChars = stream.totalChars
  const hasMore = end < totalChars
  const next = hasMore ? pageArgs(view.id, section, end, limit) : undefined
  let deliverableSlice: { offset: number; text: string } | undefined
  const evidenceItems: Array<{ index: number; offset: number; text: string }> = []
  for (const segment of stream.segments) {
    const sliced = sliceSegment(segment, offset, end)
    if (sliced === undefined) continue
    if (segment.kind === "deliverable") deliverableSlice = sliced
    else evidenceItems.push({ index: segment.index ?? 0, ...sliced })
  }
  const base: Record<string, unknown> = {
    id: view.id,
    section,
    offset,
    limit,
    totalChars,
    returnedChars: count,
    hasMore,
    nextOffset: hasMore ? end : null,
    ...(next === undefined ? {} : { next, hint: pageHint(next) }),
    ...(offset > totalChars ? { note: `offset ${offset} is past the end (totalChars ${totalChars})` } : {}),
  }
  if (section === "deliverable") {
    return { ...base, text: deliverableSlice?.text ?? "" }
  }
  if (section === "evidence") {
    return { ...base, evidenceCount: counts.evidenceCount, evidence: evidenceItems }
  }
  return {
    ...base,
    deliverableChars: counts.deliverableChars,
    evidenceChars: counts.evidenceChars,
    evidenceCount: counts.evidenceCount,
    ...(deliverableSlice === undefined ? {} : { deliverable: deliverableSlice }),
    evidence: evidenceItems,
  }
}

function fittedSectionResponse(
  view: FocusActorView,
  section: InspectSection,
  offset: number,
  limit: number,
): Record<string, unknown> {
  const stream = sectionStream(view, section)
  const counts = reportCounts(stream)
  const available = Math.max(0, stream.totalChars - offset)
  const requested = Math.min(limit, available)
  const build = (count: number): Record<string, unknown> =>
    pageResponse(view, section, stream, offset, limit, count, counts)
  const full = build(requested)
  if (JSON.stringify(full).length <= INSPECT_OUTPUT_BUDGET) return full
  let low = 0
  let high = requested === available ? Math.max(0, requested - 1) : requested
  let best = build(0)
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const candidate = build(middle)
    if (JSON.stringify(candidate).length <= INSPECT_OUTPUT_BUDGET) {
      best = candidate
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return best
}

function inspectSectionRead(
  service: FocusActorService,
  id: string,
  section: InspectSection,
  offset: number,
  limit: number,
): ToolResult {
  const view = service.inspectFocus(id)
  if (view === undefined) return inspectFail(`focus ${id} not found`)
  return inspectOk(JSON.stringify(fittedSectionResponse(view, section, offset, limit)))
}

export function executeInspect(service: FocusActorService, args: Record<string, unknown>, batchLimit: number): ToolResult {
  const extra = unexpectedParameter(args, ["focus_id", "focus_ids", "detail", "section", "offset", "limit"])
  if (extra !== undefined) return inspectFail(extra)
  const detail = readInspectDetail(args)
  if (detail.problem !== undefined) return inspectFail(detail.problem)
  const section = readInspectSection(args)
  if (section.problem !== undefined) return inspectFail(section.problem)
  const offset = readOffset(args)
  if (offset.problem !== undefined) return inspectFail(offset.problem)
  const limit = readSectionLimit(args)
  if (limit.problem !== undefined) return inspectFail(limit.problem)
  const parsed = parseStringBatch(args, {
    singleKey: "focus_id",
    batchKey: "focus_ids",
    maxItems: batchLimit,
    rejectOverflow: true,
    allowEmpty: true,
  })
  if (!parsed.ok) return inspectFail(parsed.error)
  const pagingRequested = section.value !== undefined || offset.value !== undefined || limit.value !== undefined
  if (pagingRequested) {
    if (detail.value === "summary") return inspectFail("detail=summary cannot be combined with section/offset/limit; omit detail to read report pages")
    if (parsed.values.length !== 1 || parsed.usedBatch) {
      return inspectFail("section/offset/limit require a single focus_id (not focus_ids or all); pass focus_inspect({focus_id, section, offset, limit})")
    }
    return inspectSectionRead(
      service,
      parsed.values[0] ?? "",
      section.value ?? "report",
      offset.value ?? 0,
      limit.value ?? INSPECT_SECTION_DEFAULT_LIMIT,
    )
  }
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
