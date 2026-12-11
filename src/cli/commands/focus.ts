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

export interface CliFocusItem {
  id?: string
  text?: string
  state?: string
  updatedAt?: string
  parent?: string | null
  source?: string | null
  children?: string[]
  ready?: boolean
  asking?: boolean
  blockedBy?: CliFocusRef[]
  whyNotDispatchable?: string
  jobs?: CliFocusJob[]
}

export interface CliFocusPage {
  items?: CliFocusItem[]
}

export interface CliFocusReply {
  item?: CliFocusItem
}

export interface FocusListOptions extends ClientOptions {
  state?: string
}

export interface FocusTargetOptions extends ClientOptions {
  id: string
}

export function focusListPath(state?: string): string {
  const wanted = state?.trim() ?? ""
  return wanted === "" ? FOCUS_PATH : `${FOCUS_PATH}?state=${encodeURIComponent(wanted)}`
}

export function focusDetailPath(): string {
  return `${FOCUS_PATH}?all=1&limit=all`
}

export function focusItemPath(id: string): string {
  return `${FOCUS_PATH}/${encodeURIComponent(id)}`
}

export async function runFocusListCommand(options: FocusListOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const page = await apiRequest<CliFocusPage>(focusListPath(options.state), requestOf(options))
    out(options.json ? JSON.stringify(page, null, 2) : formatFocusList(page, options.state))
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

export function formatFocusList(page: CliFocusPage, state?: string): string {
  const items = page.items ?? []
  if (items.length === 0) {
    const wanted = state?.trim() ?? ""
    return wanted === "" ? "no focus items" : `no focus items in state ${wanted}`
  }
  const width = Math.max(...items.map((item) => (item.state ?? "unknown").length))
  return items
    .map((item) => {
      const badge = focusBadge(item)
      return `${item.id ?? "?"}  ${(item.state ?? "unknown").padEnd(width)}  ${flatLine(item.text ?? "", FOCUS_TEXT_CHARS)}${badge}`
    })
    .join("\n")
}

export function formatFocusItem(item: CliFocusItem): string {
  const lines = [`${item.id ?? "focus"} — ${item.state ?? "unknown"}`]
  lines.push(`  text: ${flatLine(item.text ?? "", FOCUS_TEXT_CHARS)}`)
  lines.push(`  updated: ${item.updatedAt ?? "-"}${item.parent === undefined || item.parent === null ? "" : `   parent: ${item.parent}`}`)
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
  return lines.join("\n")
}

export function formatFocusDone(reply: CliFocusReply, id: string): string {
  const state = reply.item?.state
  return state === undefined || state === "done" ? `done ${reply.item?.id ?? id}` : `done ${reply.item?.id ?? id} (${state})`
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
