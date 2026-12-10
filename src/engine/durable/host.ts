import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import type { Context } from "@earendil-works/chord/context"
import { createRegistry, Harness } from "@earendil-works/pi-durable"
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable"
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node"
import { CTRL_MODEL_REF, createCtrlModels } from "./model.ts"
import { engineDatabase } from "./paths.ts"
import type { LlmClient } from "../types.ts"

const ENTRY_PAGE_SIZE = 500

export interface DurableHostOptions {
  home: string
  llm: LlmClient
  model: string
  contextWindow: number
  maxTokens: number
  cwd?: string
}

export interface DurableAnswer {
  status: "done" | "unanswered"
  answer?: string
}

export interface DurableHost {
  ask(text: string): Promise<DurableAnswer>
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
  })
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, context)
  const root = await harness.root(context, {
    agent: {
      model: CTRL_MODEL_REF,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    },
  })
  return hostOf(harness, root, context)
}

function hostOf(harness: Harness, root: Conversation, context: Context): DurableHost {
  const entries = async (): Promise<EntryRecord[]> => {
    const page = await root.entries({ order: "ascending" }, ENTRY_PAGE_SIZE, undefined, context)
    return [...page.items]
  }
  return {
    async ask(text) {
      const submission = await root.submit({ type: "input", content: text }, context)
      const settled = await submission.wait(context)
      if (settled.type !== "input" || settled.status !== "done") return { status: "unanswered" }
      const answer = (await entries()).find((entry) => entry.id === settled.answer)
      return { status: "done", ...(answer === undefined ? {} : { answer: entryText(answer) }) }
    },
    entries,
    async close() {
      await harness.close(context)
    },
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
