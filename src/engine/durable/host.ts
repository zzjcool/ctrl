import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import type { Context } from "@earendil-works/chord/context"
import type { JsonValue } from "@earendil-works/chord/json"
import { Harness } from "@earendil-works/pi-durable"
import type { Conversation, ConversationId, Cursor, EntryId, EntryRecord, Registry } from "@earendil-works/pi-durable"
import type { Message } from "@earendil-works/pi-ai"
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node"
import { CTRL_MODEL_REF, createCtrlModels } from "./model.ts"
import type { CtrlModelHooks } from "./model.ts"
import { engineDatabase } from "./paths.ts"
import { createCtrlRegistry } from "./registry.ts"
import type { LlmClient, PromptTailNote, ToolContext } from "../types.ts"

const ENTRY_PAGE_SIZE = 500

export const DURABLE_USER_KIND = "ctrl.user"

export interface DurableHostOptions {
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
}

export interface DurableAnswer {
  status: "done" | "unanswered"
  answer?: string
}

export interface DurableAskOptions {
  promptTail?: string
}

export interface DurableEntryDraft {
  kind: string
  model?: readonly Message[]
  data?: JsonValue
}

export interface DurableRunOutcome {
  status: "done" | "unanswered"
  answerId?: EntryId
  reason?: string
  detail?: string
}

export interface DurableHost {
  readonly conversationId: ConversationId
  append(drafts: readonly DurableEntryDraft[]): Promise<EntryRecord[]>
  ask(text: string, options?: DurableAskOptions): Promise<DurableAnswer>
  run(text: string, options?: DurableAskOptions & { promptTailNote?: PromptTailNote }): Promise<DurableRunOutcome>
  entries(): Promise<EntryRecord[]>
  close(): Promise<void>
}

export async function openDurableHost(options: DurableHostOptions): Promise<DurableHost> {
  const context = BACKGROUND_CONTEXT
  const database = engineDatabase(options.home)
  await mkdir(dirname(database), { recursive: true })
  const storage = await openNodeSqliteStorage(database)
  const models = createCtrlModels(options.llm, {
    model: options.model,
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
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
  return hostOf(harness, root, context)
}

function hostOf(harness: Harness, root: Conversation, context: Context): DurableHost {
  const entries = async (): Promise<EntryRecord[]> => {
    const all: EntryRecord[] = []
    let cursor: Cursor | undefined
    for (;;) {
      const page = await root.entries({ order: "ascending" }, ENTRY_PAGE_SIZE, cursor, context)
      all.push(...page.items)
      if (page.next === undefined) return all
      cursor = page.next
    }
  }
  const contentOf = (text: string, tail: string | undefined): string =>
    tail === undefined || tail === "" ? text : `${text}\n\n${tail}`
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
            }),
          )
        }
        return written
      }, context)
    },
    async ask(text, options) {
      const settled = await runOnce(text, { promptTail: options?.promptTail })
      if (settled.status !== "done" || settled.answerId === undefined) return { status: "unanswered" }
      const answer = (await entries()).find((entry) => entry.id === settled.answerId)
      return { status: "done", ...(answer === undefined ? {} : { answer: entryText(answer) }) }
    },
    run(text, options) {
      return runOnce(text, { promptTail: options?.promptTail, promptTailNote: options?.promptTailNote })
    },
    entries,
    async close() {
      await harness.close(context)
    },
  }

  async function runOnce(text: string, options: DurableAskOptions & { promptTailNote?: PromptTailNote }): Promise<DurableRunOutcome> {
    const note = options.promptTailNote
    const submission = await root.submit(
      {
        type: "input",
        content: contentOf(text, options.promptTail),
        ...(note === undefined
          ? {}
          : { entry: { kind: DURABLE_USER_KIND, data: { text, promptTail: { ...note, ids: [...note.ids] } } } }),
      },
      context,
    )
    const settled = await submission.wait(context)
    if (settled.type !== "input") return { status: "unanswered", reason: "not_an_input" }
    if (settled.status === "done") return { status: "done", answerId: settled.answer }
    return {
      status: "unanswered",
      reason: settled.reason,
      ...(settled.detail === undefined ? {} : { detail: String(settled.detail) }),
    }
  }
}

export function entryText(entry: EntryRecord): string {
  const message = entry.model?.[0]
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  return message.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
}
