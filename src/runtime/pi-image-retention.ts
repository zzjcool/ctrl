import { imageOmittedPlaceholder, selectRetainedImages } from "../shared/image-retention.ts"

interface ContentBlockRecord {
  type?: unknown
  text?: unknown
  data?: unknown
  mimeType?: unknown
  id?: unknown
  name?: unknown
  arguments?: unknown
  [key: string]: unknown
}

interface MessageRecord {
  role: string
  content?: unknown
  toolCallId?: unknown
  toolName?: unknown
  [key: string]: unknown
}

interface ImageSlot {
  messageIndex: number
  blockIndex: number
  currentTurn: boolean
  path?: string
  toolName?: string
}

function contentBlocks(content: unknown): ContentBlockRecord[] | undefined {
  if (!Array.isArray(content)) return undefined
  return content
    .filter((block): block is ContentBlockRecord => typeof block === "object" && block !== null && !Array.isArray(block))
}

function readPathOf(block: ContentBlockRecord): string | undefined {
  if (block.type !== "toolCall") return undefined
  const name = typeof block.name === "string" ? block.name : ""
  if (name !== "read") return undefined
  const args = block.arguments
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined
  const file = (args as Record<string, unknown>).path
  return typeof file === "string" && file.trim() !== "" ? file.trim() : undefined
}

function toolCallPaths(messages: readonly MessageRecord[]): Map<string, string> {
  const paths = new Map<string, string>()
  for (const message of messages) {
    if (message.role !== "assistant") continue
    for (const block of contentBlocks(message.content) ?? []) {
      const id = typeof block.id === "string" ? block.id : ""
      const file = readPathOf(block)
      if (id !== "" && file !== undefined) paths.set(id, file)
    }
  }
  return paths
}

function currentTurnStart(messages: readonly MessageRecord[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "assistant") return index + 1
  }
  return 0
}

function latestUserIndex(messages: readonly MessageRecord[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return index
  }
  return -1
}

export function retainRecentImages<M extends { role: string }>(
  messages: readonly M[],
  keepRecent: number,
): M[] {
  const records = messages as unknown as readonly MessageRecord[]
  const turnStart = currentTurnStart(records)
  const latestUser = latestUserIndex(records)
  const inCurrentTurn = (index: number): boolean => index >= turnStart || index === latestUser
  const paths = toolCallPaths(records)
  const slots: ImageSlot[] = []
  for (let messageIndex = 0; messageIndex < records.length; messageIndex += 1) {
    const message = records[messageIndex]
    if (message === undefined) continue
    const blocks = contentBlocks(message.content)
    if (blocks === undefined) continue
    const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : ""
    const toolName = typeof message.toolName === "string" ? message.toolName : undefined
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
      const block = blocks[blockIndex]
      if (block?.type !== "image") continue
      const file = toolCallId === "" ? undefined : paths.get(toolCallId)
      slots.push({
        messageIndex,
        blockIndex,
        currentTurn: inCurrentTurn(messageIndex),
        ...(file === undefined ? {} : { path: file }),
        ...(toolName === undefined ? {} : { toolName }),
      })
    }
  }
  if (slots.length === 0) return [...messages]
  const kept = selectRetainedImages(slots, keepRecent)
  const decisionsByMessage = new Map<number, boolean[]>()
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index]
    if (slot === undefined) continue
    const list = decisionsByMessage.get(slot.messageIndex) ?? []
    list.push(kept[index] === true)
    decisionsByMessage.set(slot.messageIndex, list)
  }
  let changed = false
  const output = records.map((message, messageIndex) => {
    const decisions = decisionsByMessage.get(messageIndex)
    const blocks = contentBlocks(message.content)
    if (decisions === undefined || blocks === undefined) return message as unknown as M
    const toolName = typeof message.toolName === "string" ? message.toolName : undefined
    const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : ""
    const file = toolCallId === "" ? undefined : paths.get(toolCallId)
    let decisionIndex = 0
    const nextBlocks = blocks.map((block) => {
      if (block.type !== "image") return block
      const keep = decisions[decisionIndex] === true
      decisionIndex += 1
      if (keep) return block
      changed = true
      const slotPath = file
      const reread: "view_image" | "read" = message.role === "toolResult" || toolName === "read" ? "read" : "view_image"
      const label = slotPath ?? (typeof block.mimeType === "string" ? `image/${block.mimeType.replace(/^image\//u, "")}` : "")
      return { type: "text", text: imageOmittedPlaceholder(label, reread) }
    })
    const next: MessageRecord = { ...message, content: nextBlocks }
    return next as unknown as M
  })
  return changed ? output : [...messages]
}
