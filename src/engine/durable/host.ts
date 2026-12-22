import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import type { Context } from "@earendil-works/chord/context"
import type { JsonValue } from "@earendil-works/chord/json"
import { Harness, LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import type {
  CompactionSettings,
  Conversation,
  ConversationId,
  Cursor,
  EntryId,
  EntryRecord,
  HarnessInspection,
  LiveState,
  Observation,
  Registry,
  SettledSubmissionRecord,
  SubmissionId,
} from "@earendil-works/pi-durable"
import { createModels } from "@earendil-works/pi-ai"
import type { Message } from "@earendil-works/pi-ai"
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node"
import { CTRL_MODEL_REF, createCtrlModels } from "./model.ts"
import type { CtrlModelHooks, CtrlTurnNotes } from "./model.ts"
import { engineDatabase } from "./paths.ts"
import { createCtrlRegistry } from "./registry.ts"
import type { LlmClient, PromptTailNote, ToolContext } from "../types.ts"

const ENTRY_PAGE_SIZE = 500

export const DURABLE_USER_KIND = "ctrl.user"

const DURABLE_RETRY_POLICY = { enabled: true, maxRetries: 1 } as const

interface DurableHostOptions {
  home: string
  llm: LlmClient
  model: string
  contextWindow: number
  maxTokens: number
  cwd?: string
  registry?: Registry
  instructions?: string
  toolContext?: Partial<ToolContext>
  hooks?: CtrlModelHooks
  notes?: CtrlTurnNotes
  compaction?: CompactionSettings
}

interface DurableAnswer {
  status: "done" | "unanswered"
  answer?: string
}

interface DurableAskOptions {
  promptTail?: string
  kind?: string
  logged?: string
  adopted?: readonly string[]
  signal?: AbortSignal
}

export interface DurableEntryDraft {
  kind: string
  model?: readonly Message[]
  data?: JsonValue
  head?: EntryId
}

export interface DurableRunOutcome {
  status: "done" | "unanswered"
  answerId?: EntryId
  reason?: string
  detail?: string
}

interface DurableSubmission {
  readonly id: SubmissionId
  wait(signal?: AbortSignal): Promise<SettledSubmissionRecord>
}

export interface DurableHost {
  readonly conversationId: ConversationId
  append(drafts: readonly DurableEntryDraft[]): Promise<EntryRecord[]>
  ask(text: string, options?: DurableAskOptions): Promise<DurableAnswer>
  run(text: string, options?: DurableAskOptions & { promptTailNote?: PromptTailNote }): Promise<DurableRunOutcome>
  entries(): Promise<EntryRecord[]>
  watchEntries(listener: (entries: readonly EntryRecord[]) => void): () => void
  watchLive(listener: (live: Readonly<LiveState>) => void): Promise<() => void>
  resume(): void
  inspect(): Promise<HarnessInspection>
  submission(id: SubmissionId): Promise<DurableSubmission | undefined>
  close(): Promise<void>
}

export async function openDurableHost(options: DurableHostOptions): Promise<DurableHost> {
  const context = BACKGROUND_CONTEXT
  const database = engineDatabase(options.home)
  await mkdir(dirname(database), { recursive: true })
  const storage = await openNodeSqliteStorage(database)
  const notes = options.notes ?? {}
  const models = createCtrlModels(options.llm, {
    model: options.model,
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    notes,
  })
  const harness = await Harness.open(
    storage,
    {
      models,
      registry:
        options.registry ??
        createCtrlRegistry({
          tools: [],
          ...(options.toolContext === undefined ? {} : { toolContext: options.toolContext }),
        }),
      settings: {
        retry: DURABLE_RETRY_POLICY,
        ...(options.compaction === undefined ? {} : { compaction: options.compaction }),
      },
    },
    context,
  )
  const root = await harness.root(context, {
    agent: {
      model: CTRL_MODEL_REF,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
    },
  })
  if (options.instructions !== undefined) {
    const agent = await root.agent(context)
    if (agent.instructions !== options.instructions) {
      await root.configure({ instructions: options.instructions }, context)
    }
  }
  await abortStaleCompactions(harness, context)
  return hostOf(harness, root, context, notes)
}

async function abortStaleCompactions(harness: Harness, context: Context): Promise<void> {
  let inspection: HarnessInspection
  try {
    inspection = await harness.inspect(context)
  } catch {
    return
  }
  for (const item of inspection.tasks) {
    const record = item.record
    if (record.kind !== "pi.compaction" || record.background !== true) continue
    if (record.state.status === "terminal") continue
    try {
      await harness.abortTask(record.id, context)
    } catch {
      continue
    }
  }
}

function hostOf(harness: Harness, root: Conversation, context: Context, notes: CtrlTurnNotes): DurableHost {
  const entries = (): Promise<EntryRecord[]> => allEntries(root, context)
  return {
    conversationId: root.id,
    async append(drafts) {
      if (drafts.length === 0) return []
      return harness.commit(async (tx) => {
        const written: EntryRecord[] = []
        for (const draft of drafts) {
          written.push(
            await tx.appendEntry(root.id, {
              kind: draft.kind,
              ...(draft.model === undefined ? {} : { model: draft.model }),
              ...(draft.data === undefined ? {} : { data: draft.data }),
              ...(draft.head === undefined ? {} : { head: draft.head }),
            }),
          )
        }
        return written
      }, context)
    },
    async ask(text, options) {
      const settled = await runOnce(root, context, text, notes, { promptTail: options?.promptTail })
      if (settled.status !== "done" || settled.answerId === undefined) return { status: "unanswered" }
      const answer = (await entries()).find((entry) => entry.id === settled.answerId)
      return { status: "done", ...(answer === undefined ? {} : { answer: entryText(answer) }) }
    },
    run(text, options) {
      return runOnce(root, context, text, notes, {
        promptTail: options?.promptTail,
        promptTailNote: options?.promptTailNote,
        kind: options?.kind,
        logged: options?.logged,
        ...(options?.adopted === undefined ? {} : { adopted: options.adopted }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      })
    },
    entries,
    watchLive(listener) {
      return observeLiveOf(harness, root.id, context, listener)
    },
    watchEntries(listener) {
      const observation = harness.observeCommits({
        advance: (publication) => {
          const stored: EntryRecord[] = []
          for (const change of publication.changes) {
            if (change.type !== "entry") continue
            if (change.value.conversationId !== root.id) continue
            stored.push(change.value)
          }
          if (stored.length === 0) return
          listener(stored)
        },
        end: () => undefined,
      })
      return () => {
        observation.detach()
      }
    },
    resume() {
      harness.resume()
    },
    inspect() {
      return harness.inspect(context)
    },
    submission(id) {
      return submissionOf(harness, id, context)
    },
    async close() {
      await harness.close(context)
    },
  }
}

async function observeLiveOf(
  harness: Harness,
  conversationId: ConversationId,
  context: Context,
  listener: (live: Readonly<LiveState>) => void,
): Promise<() => void> {
  let attached: Observation<Readonly<LiveState>> | undefined
  try {
    attached = await harness.observeDoc(
      LiveDoc,
      conversationId,
      {
        advance: (call) => {
          if (call.kind !== "value") return
          deliver(listener, call.value)
        },
        end: () => undefined,
      },
      context,
    )
  } catch {
    return () => undefined
  }
  if (attached === undefined) return () => undefined
  const observation = attached
  deliver(listener, observation.value)
  return () => {
    observation.detach()
  }
}

function deliver(listener: (live: Readonly<LiveState>) => void, live: Readonly<LiveState>): void {
  try {
    listener(live)
  } catch {
    return
  }
}

export async function durableRunInFlight(home: string): Promise<boolean> {
  const database = engineDatabase(home)
  if (!existsSync(database)) return false
  try {
    const storage = await openNodeSqliteStorage(database)
    const harness = await Harness.open(
      storage,
      { models: createModels(), registry: createCtrlRegistry({ tools: [] }), readOnly: true },
      BACKGROUND_CONTEXT,
    )
    try {
      const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
      return live?.run !== undefined
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
  } catch {
    return false
  }
}

async function allEntries(root: Conversation, context: Context): Promise<EntryRecord[]> {
  const all: EntryRecord[] = []
  let cursor: Cursor | undefined
  for (;;) {
    const page = await root.entries({ order: "ascending" }, ENTRY_PAGE_SIZE, cursor, context)
    all.push(...page.items)
    if (page.next === undefined) return all
    cursor = page.next
  }
}

async function submissionOf(
  harness: Harness,
  id: SubmissionId,
  context: Context,
): Promise<DurableSubmission | undefined> {
  const found = await harness.submission(id, context)
  if (found === undefined) return undefined
  return {
    id: found.id,
    wait: (signal) => found.wait(signal === undefined ? context : withAbortSignal(signal, context)),
  }
}

async function requestIdOf(root: Conversation, content: string, context: Context): Promise<string | undefined> {
  const newest = await root.entries({ order: "descending" }, 1, undefined, context)
  const previous = newest.items[0]
  if (previous !== undefined && (previous.kind === DURABLE_USER_KIND || previous.kind === "pi.user")) return undefined
  const digest = createHash("sha256")
    .update(`${String(root.id)}\u0000${content}\u0000${String(previous?.id ?? 0)}`)
    .digest("hex")
  return `ctrl-${digest.slice(0, 32)}`
}

async function runOnce(
  root: Conversation,
  context: Context,
  text: string,
  notes: CtrlTurnNotes,
  options: DurableAskOptions & { promptTailNote?: PromptTailNote },
): Promise<DurableRunOutcome> {
  const note = options.promptTailNote
  const kind = options.kind
  const logged = options.logged
  const content = contentWithTail(text, options.promptTail)
  notes.tail = undefined
  const requestId = await requestIdOf(root, content, context)
  const submission = await root.submit(
    {
      type: "input",
      content,
      ...(requestId === undefined ? {} : { requestId }),
      ...(note === undefined && kind === undefined && logged === undefined && options.adopted === undefined && content === text
        ? {}
        : { entry: userEntry(text, note, kind, logged, options.adopted) }),
    },
    context,
  )
  const stop = stopOnAbort(options.signal, () => {
    void root.abort(context).catch(() => undefined)
  })
  try {
    const settled = await submission.wait(context)
    return outcomeOf(settled)
  } finally {
    stop()
  }
}

function contentWithTail(text: string, tail: string | undefined): string {
  return tail === undefined || tail === "" ? text : `${text}\n\n${tail}`
}

function stopOnAbort(signal: AbortSignal | undefined, stop: () => void): () => void {
  if (signal === undefined) return () => undefined
  if (signal.aborted) {
    stop()
    return () => undefined
  }
  const listener = (): void => {
    stop()
  }
  signal.addEventListener("abort", listener, { once: true })
  if (signal.aborted) listener()
  return () => {
    signal.removeEventListener("abort", listener)
  }
}

function userEntry(
  text: string,
  note: PromptTailNote | undefined,
  kind: string | undefined,
  logged: string | undefined,
  adopted: readonly string[] | undefined,
): { kind: string; data: JsonValue } {
  const data: Record<string, JsonValue> = { text }
  if (note !== undefined) data.promptTail = { ...note, ids: [...note.ids] }
  if (kind !== undefined) data.kind = kind
  if (logged !== undefined) data.logged = logged
  if (adopted !== undefined && adopted.length > 0) data.adopted = [...adopted]
  return { kind: DURABLE_USER_KIND, data }
}

export function loggedSource(entry: EntryRecord): string | undefined {
  const data = entry.data
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined
  const logged = (data as Record<string, unknown>).logged
  return typeof logged === "string" && logged !== "" ? logged : undefined
}

export function adoptedSources(entry: EntryRecord): string[] {
  const data = entry.data
  if (data === null || typeof data !== "object" || Array.isArray(data)) return []
  const adopted = (data as Record<string, unknown>).adopted
  if (!Array.isArray(adopted)) return []
  return adopted.filter((id): id is string => typeof id === "string" && id !== "")
}

export function outcomeOf(settled: SettledSubmissionRecord): DurableRunOutcome {
  if (settled.type !== "input") return { status: "unanswered", reason: "not_an_input" }
  if (settled.status === "done") return { status: "done", answerId: settled.answer }
  return {
    status: "unanswered",
    reason: settled.reason,
    ...(settled.detail === undefined ? {} : { detail: String(settled.detail) }),
  }
}

export function entryText(entry: EntryRecord): string {
  const data = entry.data
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const text = (data as Record<string, unknown>).text
    if (typeof text === "string") return text
  }
  const message = entry.model?.[0]
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  return message.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
}
