import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import type { FocusItem, FocusState } from "../kernel/focus/types.ts"
import type { WorkerCommandAck, WorkerImage, WorkerSteerInput } from "../ports/worker.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"
import { dropFocusLease, getFocus, transitionFocus } from "./focus.ts"
import { appendFocusRevision, markFocusRevisionSteered, recordFocusOrigins } from "./focus-ledger.ts"
import type { FocusRevision } from "./focus-ledger.ts"
import { bumpLoopMetric } from "./metrics.ts"
import type { MemoryDb } from "./store-ask.ts"

export const FOCUS_AMEND_TOOL = "focus_amend"

export const FOCUS_AMEND_MODES = ["append", "redirect"] as const

export type FocusAmendMode = (typeof FOCUS_AMEND_MODES)[number]

const MAX_AMEND_IMAGES = 4

const MAX_AMEND_EVIDENCE = 200

export interface FocusAmendWorker {
  isSteerable(jobId: string): boolean
  steer(jobId: string, input: WorkerSteerInput): Promise<WorkerCommandAck>
  abortJob(jobId: string, opts?: { clearQueue?: boolean }): Promise<WorkerCommandAck>
  stop(jobId: string): Promise<{ ok: boolean; output: string }>
}

export interface FocusAmendOptions {
  db: MemoryDb | undefined
  worker?: FocusAmendWorker
  runningJobIds?: (focusId: string) => string[]
  loadImages?: (names: readonly string[]) => WorkerImage[] | string
  onFocusChange?: (id: string) => void
}

export interface FocusAmendInput {
  focusId: string
  text: string
  mode?: unknown
  images?: unknown
  originSeqs?: readonly number[]
}

export type FocusAmendFailure = "empty-text" | "bad-mode" | "not-found" | "settled" | "unavailable"

export interface FocusAmendOutcome {
  focusId: string
  message: string
  failure?: FocusAmendFailure
  revision?: FocusRevision
  steered?: boolean
  jobId?: string
  state?: FocusState
}

const FOCUS_AMEND_DESCRIPTION =
  "Add a requirement to a focus item, or overturn its direction, without opening a second item. " +
  "`mode: append` (the default) is the everyday case: the human adds a detail, corrects a misunderstanding or asks for " +
  "one more thing on work that is already open. The words become a revision of that item and, when a worker is running " +
  "on it, are injected into that worker at once; with no running worker the revision stays pending and the next " +
  "dispatch carries it. `mode: redirect` overturns the direction: it supersedes the revisions nobody consumed, stops the " +
  "worker that is running on the item and reopens it so the next dispatch starts from the new words. " +
  "`focus_id` names the item and `text` is what to add. `images` takes path names of screenshots to hand the worker along " +
  "with the words. An item that is already done or dropped is never rewritten: a follow-up is a new item opened with " +
  "focus_set and `parent` set to this id."

export const FOCUS_AMEND_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    focus_id: { type: "string", description: "Id of the focus item to amend, as focus_set or focus_list returned it." },
    text: { type: "string", description: "What to add: the new requirement, the correction, or the new direction." },
    mode: {
      type: "string",
      enum: [...FOCUS_AMEND_MODES],
      description:
        "append (default) adds to the work in flight; redirect overturns the direction, stopping the running worker.",
    },
    images: {
      type: "array",
      maxItems: MAX_AMEND_IMAGES,
      items: { type: "string" },
      description: `Absolute paths of at most ${MAX_AMEND_IMAGES} screenshots to hand the running worker with the words.`,
    },
  },
  required: ["focus_id", "text"],
  additionalProperties: false,
}

export function createFocusAmendTool(opts: FocusAmendOptions): ToolSpec {
  return {
    name: FOCUS_AMEND_TOOL,
    description: FOCUS_AMEND_DESCRIPTION,
    parameters: FOCUS_AMEND_PARAMETERS,
    async execute(args, ctx): Promise<ToolResult> {
      const outcome = await amendFocus(opts, {
        focusId: textArg(args.focus_id),
        text: textArg(args.text),
        mode: args.mode,
        images: args.images,
        ...(ctx.originSeqs === undefined ? {} : { originSeqs: ctx.originSeqs }),
      })
      return { ok: true, output: outcome.message }
    },
  }
}

export async function amendFocus(opts: FocusAmendOptions, input: FocusAmendInput): Promise<FocusAmendOutcome> {
  const focusId = input.focusId
  const db = opts.db
  if (db === undefined) {
    return { focusId, failure: "unavailable", message: "focus_amend is unavailable: the memory database is not open" }
  }
  if (focusId === "") {
    return { focusId, failure: "not-found", message: "focus_amend requires focus_id" }
  }
  if (input.text === "") {
    return { focusId, failure: "empty-text", message: "focus_amend requires text" }
  }
  const mode = modeArg(input.mode)
  if (mode === undefined) {
    return {
      focusId,
      failure: "bad-mode",
      message: `focus_amend failed: unknown mode "${String(input.mode)}": use one of ${FOCUS_AMEND_MODES.join(", ")}`,
    }
  }
  const item = getFocus(db, focusId)
  if (item === undefined) {
    return { focusId, failure: "not-found", message: `focus_amend failed: focus ${focusId} does not exist` }
  }
  if (item.state === "done" || item.state === "dropped") {
    return { focusId, failure: "settled", message: settledReply(focusId, item.state, mode) }
  }
  const seqs = originSeqs(input.originSeqs ?? [])
  const seq = seqs.length === 0 ? undefined : seqs[seqs.length - 1]
  let revision: FocusRevision
  try {
    revision = appendFocusRevision(db, {
      focusId,
      kind: mode,
      text: input.text,
      ...(seq === undefined ? {} : { seq }),
    })
    if (seqs.length > 0) recordFocusOrigins(db, focusId, seqs)
  } catch (error) {
    return { focusId, message: `focus_amend failed: ${errorMessage(error)}` }
  }
  if (mode === "append") {
    return await appendToWorker({ db, opts, item, text: input.text, revision, images: input.images })
  }
  return await redirectReply({ db, opts, item, text: input.text, revision })
}

interface AppendInput {
  db: MemoryDb
  opts: FocusAmendOptions
  item: FocusItem
  text: string
  revision: FocusRevision
  images: unknown
}

async function appendToWorker(input: AppendInput): Promise<FocusAmendOutcome> {
  const { db, opts, item, text, revision } = input
  const base = { focusId: item.id, revision, state: item.state }
  const worker = opts.worker
  const jobId = steerableJobId(item, opts)
  if (jobId === undefined || worker === undefined) {
    notify(opts, item.id)
    return { ...base, message: pendingReply(item, revision.id) }
  }
  const images = imagesFor(opts, input.images)
  if (typeof images === "string") {
    notify(opts, item.id)
    return { ...base, message: `${pendingReply(item, revision.id)}\n图片没有交给 worker：${images}` }
  }
  let ack: WorkerCommandAck
  try {
    ack = await worker.steer(jobId, {
      id: revision.id,
      text,
      mode: "steer",
      ...(images.length === 0 ? {} : { images }),
    })
  } catch (error) {
    bumpLoopMetric(db, "steerFailed")
    notify(opts, item.id)
    return { ...base, message: `${pendingReply(item, revision.id)}\n实时注入失败：${errorMessage(error)}` }
  }
  notify(opts, item.id)
  if (ack.ok === true) {
    const steered = markFocusRevisionSteered(db, revision.id, jobId) ?? revision
    return {
      focusId: item.id,
      revision: steered,
      steered: true,
      jobId,
      state: item.state,
      message: `已实时注入运行中 worker ${jobId}（revision ${revision.id}, disposition=${ack.disposition}）`,
    }
  }
  bumpLoopMetric(db, "steerFailed")
  return {
    ...base,
    jobId,
    message: `worker ${jobId} 正在收尾/不可实时注入（${ack.reason}），修订 ${revision.id} 已持久化为 pending，将自动排入下一步续跑`,
  }
}

interface RedirectInput {
  db: MemoryDb
  opts: FocusAmendOptions
  item: FocusItem
  text: string
  revision: FocusRevision
}

async function redirectReply(input: RedirectInput): Promise<FocusAmendOutcome> {
  const { db, opts, item, text, revision } = input
  const worker = opts.worker
  const jobId = runningJobId(item, opts)
  if (jobId !== undefined && worker !== undefined) await abortWorker(worker, jobId)
  let state = item.state
  try {
    state = reopenFocus(db, item, text, jobId).state
  } catch (error) {
    notify(opts, item.id)
    return {
      focusId: item.id,
      revision,
      jobId: jobId ?? undefined,
      state: item.state,
      message: `修订 ${revision.id} 已生效：focus ${item.id} 重新派单失败（${errorMessage(error)}），修订已持久化`,
    }
  }
  notify(opts, item.id)
  const stopped = jobId === undefined ? "" : `已中止 worker ${jobId}，`
  return {
    focusId: item.id,
    revision,
    jobId: jobId ?? undefined,
    state,
    message: `${stopped}修订 ${revision.id} 已生效：focus ${item.id} 现在为 ${state}，已触发重新派单`,
  }
}

async function abortWorker(worker: FocusAmendWorker, jobId: string): Promise<void> {
  if (worker.isSteerable(jobId)) {
    try {
      const ack = await worker.abortJob(jobId, { clearQueue: true })
      if (ack.ok === true) return
    } catch (error) {
      process.stderr.write(`ctrl: focus_amend could not abort worker ${jobId} over rpc: ${errorMessage(error)}\n`)
    }
  }
  const stopped = await worker.stop(jobId)
  if (stopped.ok !== true) {
    process.stderr.write(`ctrl: focus_amend could not stop worker ${jobId}: ${stopped.output}\n`)
  }
}

function reopenFocus(
  db: MemoryDb,
  item: FocusItem,
  text: string,
  abortedJobId: string | undefined,
): FocusItem {
  const refs = (item.blockedBy ?? []).filter((ref) => !(ref.kind === "job" && ref.id === abortedJobId))
  const droppedRef = refs.length !== (item.blockedBy ?? []).length
  if (item.state === "blocked") {
    if (!droppedRef) return item
    return transitionFocus(db, {
      id: item.id,
      state: refs.length === 0 ? "open" : "blocked",
      blockedBy: refs,
      evidence: [redirectEvidence(text)],
      ...(refs.length === 0 ? { clearWhy: true } : {}),
      system: true,
      systemKind: "lease-reclaim",
      systemReason: "focus_amend redirected the item and dropped the worker it stopped",
    })
  }
  const wasRunning = item.state === "doing" || item.state === "review" || item.leaseJobId !== undefined
  if (!wasRunning && !droppedRef) return item
  dropFocusLease(db, item.id)
  if (item.state === "open" && !droppedRef) return getFocus(db, item.id) ?? item
  return transitionFocus(db, {
    id: item.id,
    state: "open",
    blockedBy: refs,
    evidence: [redirectEvidence(text)],
    clearWhy: true,
    system: true,
    systemKind: "lease-reclaim",
    systemReason: "focus_amend redirected the item and released its worker",
  })
}

function redirectEvidence(text: string): string {
  return `redirect by focus_amend: ${oneLine(text).slice(0, MAX_AMEND_EVIDENCE)}`
}

function steerableJobId(item: FocusItem, opts: FocusAmendOptions): string | undefined {
  const worker = opts.worker
  if (worker === undefined) return undefined
  const candidates = [item.leaseJobId, ...(opts.runningJobIds?.(item.id) ?? [])]
  for (const candidate of candidates) {
    if (candidate !== undefined && worker.isSteerable(candidate)) return candidate
  }
  return undefined
}

function runningJobId(item: FocusItem, opts: FocusAmendOptions): string | undefined {
  if (opts.worker === undefined) return undefined
  return item.leaseJobId ?? opts.runningJobIds?.(item.id)[0]
}

function imagesFor(opts: FocusAmendOptions, value: unknown): WorkerImage[] | string {
  if (value === undefined) return []
  if (!Array.isArray(value)) return "images must be an array of paths"
  const names = value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
  if (names.length !== value.length) return "every image must be a non-empty path"
  if (names.length === 0) return []
  if (names.length > MAX_AMEND_IMAGES) return `at most ${MAX_AMEND_IMAGES} images per amend`
  if (opts.loadImages === undefined) return "this turn cannot read images"
  return opts.loadImages(names)
}

function pendingReply(item: FocusItem, revisionId: string): string {
  return `修订 ${revisionId} 已追加到 focus ${item.id}（状态 ${item.state}），下次派单自动生效`
}

function settledReply(focusId: string, state: string, mode: FocusAmendMode): string {
  const head = `focus ${focusId} 已经 ${state}：已结案的历史不会被静默改写`
  if (mode === "redirect") {
    return `${head}，redirect 也不会。请用 focus_set 带 parent="${focusId}" 新建一条跟进项，再对那条跟进项 amend。`
  }
  return `${head}。接着做请用 focus_set 带 parent="${focusId}" 新建一条跟进项，把这次的要求写进它的 text。`
}

function notify(opts: FocusAmendOptions, focusId: string): void {
  try {
    opts.onFocusChange?.(focusId)
  } catch (error) {
    process.stderr.write(`ctrl: focus_amend change hook failed: ${errorMessage(error)}\n`)
  }
}

function originSeqs(value: readonly number[]): number[] {
  const seqs: number[] = []
  for (const entry of value) {
    if (!Number.isInteger(entry) || entry < 0) continue
    if (!seqs.includes(entry)) seqs.push(entry)
  }
  return seqs
}

function textArg(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function modeArg(value: unknown): FocusAmendMode | undefined {
  if (value === undefined) return "append"
  if (value === "append" || value === "redirect") return value
  return undefined
}
