import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, flatLine, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const FOCUS_PATH = `${API_ROOT}/focus`

export const FOCUS_TEXT_CHARS = 120

export const FOCUS_JOB_TASK_CHARS = 80

export interface CliFocusRef {
  kind?: string
  id?: string
  met?: boolean
  note?: string
  question?: { text?: string; status?: string; askedAt?: string }
}

export interface CliFocusJob {
  id?: string
  state?: string
  task?: string
  elapsedMs?: number
}

export interface CliFocusRevision {
  id?: string
  seq?: number | null
  kind?: string
  text?: string
  status?: string
  deliveredJobId?: string | null
  createdAt?: string
  consumedAt?: string | null
}

export interface CliFocusLease {
  jobId?: string
  until?: string | null
  attempt?: number
}

export interface CliFocusItem {
  id?: string
  text?: string
  title?: string
  state?: string
  updatedAt?: string
  unread?: boolean
  deliveredAt?: string
  ackedAt?: string
  noticeSeq?: number
  noticeSummary?: string
  parent?: string | null
  source?: string | null
  children?: string[]
  ready?: boolean
  asking?: boolean
  blockedBy?: CliFocusRef[]
  whyNotDispatchable?: string
  jobs?: CliFocusJob[]
  originSeqs?: number[]
  revisions?: CliFocusRevision[]
  lease?: CliFocusLease | null
  relayCount?: number
  nextCheckAt?: string
  watchdogRenewals?: number
  watchdogNote?: string
  transientRetries?: number
}

export interface CliFocusPage {
  items?: CliFocusItem[]
  unreadCount?: number
}

export interface CliFocusReply {
  item?: CliFocusItem
}

export interface FocusListOptions extends ClientOptions {
  state?: string
  unread?: boolean
}

export interface FocusTargetOptions extends ClientOptions {
  id: string
}

export interface FocusAckOptions extends ClientOptions {
  id?: string
  all: boolean
}

export interface CliFocusAckReply {
  ok?: boolean
  item?: CliFocusItem
  acked?: number
  unreadCount?: number
}

export interface FocusAmendOptions extends ClientOptions {
  id: string
  text: string
  redirect: boolean
}

export interface CliFocusAmendReply {
  ok?: boolean
  focusId?: string
  revision?: CliFocusRevision | null
  steered?: boolean
  jobId?: string | null
  state?: string | null
  voidedQuestions?: string[]
}

export function focusListPath(state?: string, unread = false): string {
  const wanted = state?.trim() ?? ""
  const params = new URLSearchParams()
  if (wanted !== "") params.set("state", wanted)
  if (unread) params.set("unread", "1")
  const query = params.toString()
  return query === "" ? FOCUS_PATH : `${FOCUS_PATH}?${query}`
}

export function focusDetailPath(): string {
  return `${FOCUS_PATH}?all=1&limit=all`
}

export function focusItemPath(id: string): string {
  return `${FOCUS_PATH}/${encodeURIComponent(id)}`
}

export function focusAmendPath(id: string): string {
  return `${focusItemPath(id)}/amend`
}

export function focusAckPath(id?: string): string {
  return id === undefined || id.trim() === "" ? `${FOCUS_PATH}/ack` : `${focusItemPath(id)}/ack`
}

export function focusAmendBody(text: string, redirect: boolean): { text: string; mode: "append" | "redirect" } {
  return { text, mode: redirect ? "redirect" : "append" }
}

export async function runFocusListCommand(options: FocusListOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const page = await apiRequest<CliFocusPage>(focusListPath(options.state, options.unread === true), requestOf(options))
    out(options.json ? JSON.stringify(page, null, 2) : formatFocusList(page, options.state, options.unread === true))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runFocusShowCommand(options: FocusTargetOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const page = await apiRequest<CliFocusPage>(focusDetailPath(), requestOf(options))
    const item = (page.items ?? []).find((entry) => entry.id === options.id)
    if (item === undefined) {
      err(`ctrl: no focus item ${options.id}`)
      return 1
    }
    out(options.json ? JSON.stringify(item, null, 2) : formatFocusItem(item))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runFocusAmendCommand(options: FocusAmendOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliFocusAmendReply>(focusAmendPath(options.id), {
      ...requestOf(options),
      method: "POST",
      body: focusAmendBody(options.text, options.redirect),
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatFocusAmend(reply, options.id))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatFocusAmend(reply: CliFocusAmendReply, id: string): string {
  const focusId = reply.focusId ?? id
  const state = reply.state ?? "unknown"
  const revision = reply.revision ?? undefined
  const voided = reply.voidedQuestions ?? []
  const trail = voided.length === 0 ? "" : `  voided ${voided.join(",")}`
  const head = `amended ${focusId}  ${state}`
  if (revision === undefined) return `${head}${trail}`
  const parts = [revision.id ?? "?", revision.kind ?? "append", revision.status ?? "pending"]
  const delivered = revision.deliveredJobId ?? undefined
  if (reply.steered === true && delivered !== undefined) parts.push(`steered ${delivered}`)
  return `${head}  ${parts.join(" ")}${trail}`
}

export async function runFocusDoneCommand(options: FocusTargetOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliFocusReply>(focusItemPath(options.id), {
      ...requestOf(options),
      method: "DELETE",
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatFocusDone(reply, options.id))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatFocusList(page: CliFocusPage, state?: string, unread = false): string {
  const items = page.items ?? []
  if (items.length === 0) {
    const wanted = state?.trim() ?? ""
    if (wanted !== "") return `no focus items in state ${wanted}`
    return unread ? "no unread focus deliveries" : "no focus items"
  }
  const width = Math.max(...items.map((item) => (item.state ?? "unknown").length))
  return items
    .map((item) => {
      const badge = focusBadge(item)
      return `${item.id ?? "?"}  ${(item.state ?? "unknown").padEnd(width)}  ${flatLine(item.text ?? "", FOCUS_TEXT_CHARS)}${badge}${deliveryBadge(item)}`
    })
    .join("\n")
}

export function formatFocusItem(item: CliFocusItem): string {
  const lines = [`${item.id ?? "focus"} — ${item.state ?? "unknown"}`]
  lines.push(`  text: ${flatLine(item.text ?? "", FOCUS_TEXT_CHARS)}`)
  lines.push(`  updated: ${item.updatedAt ?? "-"}${item.parent === undefined || item.parent === null ? "" : `   parent: ${item.parent}`}`)
  if (item.deliveredAt !== undefined) {
    const seq = item.noticeSeq === undefined ? "" : `  seq: ${item.noticeSeq}`
    lines.push(
      `  delivery: ${item.unread === true ? "unread" : "read"}  delivered: ${item.deliveredAt}  acked: ${item.ackedAt ?? "-"}${seq}`,
    )
  }
  if (item.noticeSummary !== undefined) lines.push(`  delivery summary: ${flatLine(item.noticeSummary, FOCUS_TEXT_CHARS)}`)
  const children = item.children ?? []
  if (children.length > 0) lines.push(`  children: ${children.join(", ")}`)
  const blocked = item.blockedBy ?? []
  if (blocked.length > 0) {
    lines.push(`  blocked by: ${blocked.map(blockedLine).join("; ")}`)
  }
  if (item.ready === false && item.whyNotDispatchable !== undefined && item.whyNotDispatchable !== "") {
    lines.push(`  not dispatchable: ${item.whyNotDispatchable}`)
  }
  for (const job of item.jobs ?? []) {
    lines.push(`  job: ${job.id ?? "?"} ${job.state ?? "unknown"}  ${flatLine(job.task ?? "", FOCUS_JOB_TASK_CHARS)}`)
  }
  lines.push(...watchdogLines(item))
  lines.push(...revisionLines(item))
  return lines.join("\n")
}

function watchdogLines(item: CliFocusItem): string[] {
  const renewals = numberOrZero(item.watchdogRenewals)
  const nextCheckAt = typeof item.nextCheckAt === "string" ? item.nextCheckAt.trim() : ""
  const note = typeof item.watchdogNote === "string" ? item.watchdogNote.trim() : ""
  const lines: string[] = []
  if (nextCheckAt !== "" || renewals > 0 || note !== "") {
    const parts = [`next ${nextCheckAt === "" ? "-" : nextCheckAt}`, `renewals ${renewals}`]
    if (note !== "") parts.push(`note ${flatLine(note, FOCUS_TEXT_CHARS)}`)
    lines.push(`  watchdog: ${parts.join("  ")}`)
  }
  const retries = numberOrZero(item.transientRetries)
  if (retries > 0) lines.push(`  retries: ${retries}`)
  return lines
}

function numberOrZero(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function revisionLines(item: CliFocusItem): string[] {
  const lines: string[] = []
  const origins = item.originSeqs ?? []
  if (origins.length > 0) lines.push(`  origins: ${origins.join(", ")}`)
  const revisions = item.revisions ?? []
  if (revisions.length > 0) {
    lines.push(`  revisions: ${revisions.length}`)
    for (const revision of revisions) lines.push(`    ${revisionLine(revision)}`)
  }
  const lease = item.lease ?? undefined
  if (lease !== undefined && lease.jobId !== undefined) {
    const attempt = lease.attempt === undefined ? "" : ` attempt ${lease.attempt}`
    lines.push(`  lease: ${lease.jobId} until ${lease.until ?? "-"}${attempt}`)
  }
  lines.push(`  relays: ${item.relayCount ?? 0}`)
  return lines
}

function revisionLine(revision: CliFocusRevision): string {
  const parts = [revision.id ?? "?", revision.kind ?? "append", revision.status ?? "pending"]
  if (revision.seq !== undefined && revision.seq !== null) parts.push(`seq ${revision.seq}`)
  if (revision.deliveredJobId !== undefined && revision.deliveredJobId !== null) {
    parts.push(`job ${revision.deliveredJobId}`)
  }
  if (revision.createdAt !== undefined) parts.push(revision.createdAt)
  parts.push(flatLine(revision.text ?? "", FOCUS_TEXT_CHARS))
  return parts.join("  ")
}

export function formatFocusDone(reply: CliFocusReply, id: string): string {
  const state = reply.item?.state
  return state === undefined || state === "done" ? `done ${reply.item?.id ?? id}` : `done ${reply.item?.id ?? id} (${state})`
}

export async function runFocusAckCommand(options: FocusAckOptions): Promise<number> {
  const { out, err } = writers(options)
  const id = options.all ? undefined : options.id
  try {
    const reply = await apiRequest<CliFocusAckReply>(focusAckPath(id), {
      ...requestOf(options),
      method: "POST",
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatFocusAck(reply, id))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatFocusAck(reply: CliFocusAckReply, id?: string): string {
  const tail = reply.unreadCount === undefined ? "" : `  unread=${reply.unreadCount}`
  if (reply.acked !== undefined) return `acked ${reply.acked}${tail}`
  return `acked ${reply.item?.id ?? id ?? "?"}${tail}`
}

function deliveryBadge(item: CliFocusItem): string {
  if (item.unread !== true) return ""
  const summary = item.noticeSummary === undefined ? "" : `  交付: ${flatLine(item.noticeSummary, FOCUS_TEXT_CHARS)}`
  return `  [未读]${summary}`
}

function focusBadge(item: CliFocusItem): string {
  if (item.asking === true) return "  waiting on a question"
  const blocked = (item.blockedBy ?? []).filter((ref) => ref.met !== true)
  return blocked.length === 0 ? "" : `  blocked×${blocked.length}`
}

function blockedLine(ref: CliFocusRef): string {
  const head = `${ref.kind ?? "ref"} ${ref.id ?? "?"}`
  const question = ref.question
  if (question === undefined) return head
  return `${head} (${question.status ?? "open"}: ${flatLine(question.text ?? "", 60)})`
}
