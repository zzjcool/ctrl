import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent"
import { createCtrlModels } from "../../src/engine/durable/model.ts"
import type { LlmClient, LlmCompleteRequest, LlmContentPart, LlmMessage, LlmResponse } from "../../src/engine/types.ts"
import { createAttachmentLlm } from "../../src/media/files.ts"
import { createImageLlm } from "../../src/media/images.ts"
import { retainRecentImages } from "../../src/runtime/pi-image-retention.ts"
import { createCtrlProviderExtension } from "../../src/runtime/pi-provider-extension.ts"
import { viewImageNote } from "../../src/shared/media-markers.ts"
import {
  DEFAULT_IMAGE_KEEP_RECENT,
  IMAGE_KEEP_RECENT_ENV,
  imageOmittedPlaceholder,
  parseImageKeepRecent,
  resolveImageKeepRecent,
  selectRetainedImages,
  withoutAttachmentMarkers,
} from "../../src/shared/image-retention.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

function captureClient(): { client: LlmClient; requests: LlmCompleteRequest[] } {
  const requests: LlmCompleteRequest[] = []
  const reply: LlmResponse = {
    text: "ok",
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: "stop",
  }
  const client: LlmClient = {
    model: "fake-model",
    complete: async (request) => {
      requests.push(request)
      return reply
    },
  }
  return { client, requests }
}

function writeImages(): { home: string; files: string[] } {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-image-retention-"))
  const files: string[] = []
  for (let index = 0; index < 12; index += 1) {
    const file = path.join(home, `shot-${String(index).padStart(2, "0")}.png`)
    writeFileSync(file, PNG_1X1)
    files.push(file)
  }
  return { home, files }
}

function imagePartsOf(messages: readonly LlmMessage[]): number {
  let count = 0
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type === "image") count += 1
    }
  }
  return count
}

function textOf(messages: readonly LlmMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    if (typeof message.content === "string") {
      parts.push(message.content)
      continue
    }
    for (const part of message.content) {
      if (part.type === "text") parts.push(part.text)
    }
  }
  return parts.join("\n")
}

function assertLegal(messages: readonly LlmMessage[]): void {
  for (const message of messages) {
    if (typeof message.content === "string") {
      assert.ok(message.content.length > 0 || message.role !== "user")
      continue
    }
    assert.ok(message.content.length > 0, `${message.role} has an empty content array`)
    for (const part of message.content) {
      if (part.type === "text") assert.ok(part.text.length > 0, "empty text part")
      if (part.type === "image") {
        assert.ok(part.dataBase64.length > 0)
        assert.ok(part.mimeType.length > 0)
      }
    }
  }
}

function historicalMessages(files: readonly string[], count: number): LlmMessage[] {
  const messages: LlmMessage[] = []
  for (let index = 0; index < count; index += 1) {
    messages.push({ role: "user", content: `look at ${index} [image:${files[index]}]` })
    messages.push({ role: "assistant", content: `seen ${index}` })
  }
  messages.push({ role: "user", content: "now answer" })
  return messages
}

test("image retention config parses the env value and defaults to two", () => {
  assert.equal(DEFAULT_IMAGE_KEEP_RECENT, 2)
  assert.equal(parseImageKeepRecent("0"), 0)
  assert.equal(parseImageKeepRecent("1"), 1)
  assert.equal(parseImageKeepRecent("6"), 6)
  assert.equal(parseImageKeepRecent(""), DEFAULT_IMAGE_KEEP_RECENT)
  assert.equal(parseImageKeepRecent("-1"), DEFAULT_IMAGE_KEEP_RECENT)
  assert.equal(parseImageKeepRecent("abc"), DEFAULT_IMAGE_KEEP_RECENT)
  assert.equal(resolveImageKeepRecent({ [IMAGE_KEEP_RECENT_ENV]: "3" }), 3)
  assert.equal(resolveImageKeepRecent({}), DEFAULT_IMAGE_KEEP_RECENT)
})

test("retention keeps the newest K images and always keeps current-turn images", () => {
  const images = [
    { currentTurn: false },
    { currentTurn: false },
    { currentTurn: false },
    { currentTurn: true },
    { currentTurn: true },
  ]
  assert.deepEqual(selectRetainedImages(images, 2), [false, false, false, true, true])
  assert.deepEqual(selectRetainedImages(images, 0), [false, false, false, true, true])
  assert.deepEqual(selectRetainedImages(images, 4), [false, true, true, true, true])
  assert.deepEqual(selectRetainedImages(images, 10), [true, true, true, true, true])
  assert.deepEqual(
    selectRetainedImages(
      [
        { currentTurn: false },
        { currentTurn: false },
        { currentTurn: true },
      ],
      2,
    ),
    [false, true, true],
  )
})

test("main request keeps the newest K historical images as image parts and turns the rest into deterministic placeholders", async () => {
  const { home, files } = writeImages()
  try {
    const { client, requests } = captureClient()
    const wrapped = createAttachmentLlm(client, { env: { [IMAGE_KEEP_RECENT_ENV]: "2" } })
    const messages = historicalMessages(files, 5)
    await wrapped.complete({ messages })
    await wrapped.complete({ messages })
    const sent = requests[0]?.messages ?? []
    const again = requests[1]?.messages ?? []
    assert.equal(imagePartsOf(sent), 2)
    assert.deepEqual(sent, again, "the same request produces the same placeholders")
    const text = textOf(sent)
    assert.ok(text.includes(`[image omitted: ${files[0]}`))
    assert.ok(text.includes(`[image omitted: ${files[1]}`))
    assert.ok(text.includes(`[image omitted: ${files[2]}`))
    assert.equal(text.includes(files[3] ?? "missing"), false)
    assert.equal(text.includes(`[image:${files[3]}`), false)
    assert.match(text, /view_image/u)
    assert.equal(JSON.stringify(sent).includes(`[image:${files[0]}`), false)
    assertLegal(sent)
  } finally {
    rmTreeSync(home)
  }
})

test("main request never omits an image from the current user turn even when the turn has more than K images", async () => {
  const { home, files } = writeImages()
  try {
    const { client, requests } = captureClient()
    const wrapped = createAttachmentLlm(client, { env: { [IMAGE_KEEP_RECENT_ENV]: "1" } })
    const messages: LlmMessage[] = [
      { role: "user", content: `old [image:${files[0]}]` },
      { role: "assistant", content: "old answer" },
      { role: "user", content: `new [image:${files[1]}] [image:${files[2]}] [image:${files[3]}]` },
    ]
    await wrapped.complete({ messages })
    const sent = requests[0]?.messages ?? []
    assert.equal(imagePartsOf(sent), 3)
    assert.equal(textOf(sent).includes("[image omitted:"), true)
    assert.ok(textOf(sent).includes(files[0] ?? "missing"))
    assertLegal(sent)
  } finally {
    rmTreeSync(home)
  }
})

test("main keeps the user's latest-turn images even after the assistant has started a tool loop", async () => {
  const { home, files } = writeImages()
  try {
    const { client, requests } = captureClient()
    const wrapped = createAttachmentLlm(client, { env: { [IMAGE_KEEP_RECENT_ENV]: "0" } })
    const messages: LlmMessage[] = [
      { role: "user", content: `old [image:${files[0]}]` },
      { role: "assistant", content: "old answer" },
      { role: "user", content: `new [image:${files[1]}] [image:${files[2]}]` },
      { role: "assistant", content: "", toolCalls: [{ callId: "c1", name: "view_image", args: { path: files[3] } }] },
      { role: "tool", content: "attached", toolCallId: "c1" },
      { role: "user", content: viewImageNote(files[3] ?? "") },
    ]
    await wrapped.complete({ messages })
    const sent = requests[0]?.messages ?? []
    assert.equal(imagePartsOf(sent), 3)
    const text = textOf(sent)
    assert.ok(text.includes(`[image omitted: ${files[0]}`))
    assert.equal(text.includes(files[1] ?? "missing"), false)
    assert.equal(text.includes(files[2] ?? "missing"), false)
    assertLegal(sent)
  } finally {
    rmTreeSync(home)
  }
})

test("main retention handles K=0, K=1, K beyond the total, and the env switch", async () => {
  const { home, files } = writeImages()
  try {
    const messages = historicalMessages(files, 3)
    for (const [raw, expected] of [
      ["0", 0],
      ["1", 1],
      ["10", 3],
    ] as const) {
      const { client, requests } = captureClient()
      const wrapped = createAttachmentLlm(client, { env: { [IMAGE_KEEP_RECENT_ENV]: raw } })
      await wrapped.complete({ messages })
      const sent = requests[0]?.messages ?? []
      assert.equal(imagePartsOf(sent), expected, `IMAGE_KEEP_RECENT=${raw}`)
      assert.equal(textOf(sent).includes("[image omitted:"), expected < 3)
      assertLegal(sent)
    }
    const { client, requests } = captureClient()
    const imageOnly = createImageLlm(client, { keepRecent: 1 })
    const two: LlmMessage[] = [
      { role: "user", content: `[image:${files[0]}]` },
      { role: "assistant", content: "ok" },
      { role: "user", content: `[image:${files[1]}]` },
    ]
    await imageOnly.complete({ messages: two })
    assert.equal(imagePartsOf(requests[0]?.messages ?? []), 1, "K=1 counts the current-turn image, so the older image is omitted")
    assert.ok(textOf(requests[0]?.messages ?? []).includes(`[image omitted: ${files[0]}`))
    const { client: older, requests: olderRequests } = captureClient()
    const olderOnly = createImageLlm(older, { keepRecent: 1 })
    await olderOnly.complete({
      messages: [
        { role: "user", content: `[image:${files[0]}]` },
        { role: "assistant", content: "ok" },
        { role: "user", content: "no new picture" },
      ],
    })
    assert.equal(imagePartsOf(olderRequests[0]?.messages ?? []), 1)
  } finally {
    rmTreeSync(home)
  }
})

test("main request leaves K current-turn plus K-capable old images in a mixed history and keeps message structure legal", async () => {
  const { home, files } = writeImages()
  try {
    const { client, requests } = captureClient()
    const wrapped = createAttachmentLlm(client, { env: { [IMAGE_KEEP_RECENT_ENV]: "2" } })
    const messages: LlmMessage[] = [
      { role: "user", content: `[image:${files[0]}]` },
      { role: "assistant", content: "ok" },
      { role: "user", content: `[image:${files[1]}] [image:${files[2]}]` },
      { role: "assistant", content: "ok" },
      { role: "user", content: `latest [image:${files[3]}]` },
    ]
    await wrapped.complete({ messages })
    const sent = requests[0]?.messages ?? []
    assert.equal(imagePartsOf(sent), 2)
    const text = textOf(sent)
    assert.ok(text.includes(`[image omitted: ${files[0]}`))
    assert.ok(text.includes(`[image omitted: ${files[1]}`))
    assert.equal(text.includes(files[2] ?? "missing"), false)
    assert.equal(text.includes(files[3] ?? "missing"), false)
    assertLegal(sent)
  } finally {
    rmTreeSync(home)
  }
})

test("main summarization requests never re-attach historical images or files", async () => {
  const { home, files } = writeImages()
  try {
    const notesFile = path.join(home, "notes.md")
    writeFileSync(notesFile, "notes")
    const { client, requests } = captureClient()
    const wrapped = createAttachmentLlm(client, { env: { [IMAGE_KEEP_RECENT_ENV]: "4" } })
    const raw: LlmMessage = {
      role: "user",
      content: `[User]: look [image:${files[0]}] and [image:${files[1]}] [file:${notesFile}]`,
    }
    const messages: LlmMessage[] = [
      { role: "system", content: "You are a context summarization assistant." },
      raw,
    ]
    await wrapped.complete({ messages })
    const sent = requests[0]?.messages ?? []
    assert.equal(imagePartsOf(sent), 0)
    assert.equal(textOf(sent).includes("[image omitted:"), true)
    assert.equal(textOf(sent).includes("[file omitted:"), true)
    assert.equal(JSON.stringify(sent).includes("[image:"), false)

    const models = createCtrlModels(wrapped, { model: "ctrl/ctrl", contextWindow: 1_000_000, maxTokens: 8_192 })
    const model = models.getModel("ctrl", "ctrl")
    assert.ok(model)
    await models.completeSimple(
      model,
      {
        messages: [
          { role: "system", content: "You are a context summarization assistant. Summarize.", timestamp: 1 },
          { role: "user", content: [{ type: "text", text: `[User]: see [image:${files[0]}]` }], timestamp: 2 },
        ],
      },
      {},
    )
    const summaryRequest = requests.at(-1)?.messages ?? []
    assert.equal(imagePartsOf(summaryRequest), 0)
    assert.equal(JSON.stringify(summaryRequest).includes("[image:"), false)
    assert.match(textOf(summaryRequest), /\[image omitted:/u)
  } finally {
    rmTreeSync(home)
  }
})

test("retention after a compaction keeps only recent tail images in the main request", async () => {
  const { home, files } = writeImages()
  try {
    const { client, requests } = captureClient()
    const wrapped = createAttachmentLlm(client, { env: { [IMAGE_KEEP_RECENT_ENV]: "2" } })
    const messages: LlmMessage[] = [
      { role: "system", content: "you are helpful" },
      { role: "user", content: "The conversation history before this point was compacted..." },
      { role: "user", content: `tail old [image:${files[0]}]` },
      { role: "assistant", content: "ok" },
      { role: "user", content: `tail newer [image:${files[1]}]` },
      { role: "assistant", content: "ok" },
      { role: "user", content: "latest question" },
    ]
    await wrapped.complete({ messages })
    const sent = requests[0]?.messages ?? []
    assert.equal(imagePartsOf(sent), 2)
    assert.equal(textOf(sent).includes("[image omitted:"), false)
    const withThree: LlmMessage[] = [
      ...messages.slice(0, 2),
      { role: "user", content: `tail oldest [image:${files[2]}]` },
      { role: "assistant", content: "ok" },
      ...messages.slice(2),
    ]
    await wrapped.complete({ messages: withThree })
    const after = requests[1]?.messages ?? []
    assert.equal(imagePartsOf(after), 2)
    assert.ok(textOf(after).includes(`[image omitted: ${files[2]}`))
    assertLegal(after)
  } finally {
    rmTreeSync(home)
  }
})

function userMessage(text: string) {
  return { role: "user" as const, content: text, timestamp: 1 }
}

function assistantRead(callId: string, file: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "toolCall" as const, id: callId, name: "read", arguments: { path: file } }],
    api: "openai-responses",
    provider: "any-endpoint",
    model: "probe",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
    stopReason: "toolUse" as const,
    timestamp: 2,
  }
}

function readResult(callId: string, file: string, data: string) {
  return {
    role: "toolResult" as const,
    toolCallId: callId,
    toolName: "read",
    content: [
      { type: "text" as const, text: "Read image file [image/png]" },
      { type: "image" as const, data, mimeType: "image/png" },
    ],
    isError: false,
    timestamp: 3,
  }
}

function focusHistory(files: readonly string[], turns: number): unknown[] {
  const messages: unknown[] = []
  for (let index = 0; index < turns; index += 1) {
    const file = files[index] ?? ""
    const callId = `call-${index}`
    messages.push(userMessage(`look at ${index}`))
    messages.push(assistantRead(callId, file))
    messages.push(readResult(callId, file, `BASE64-${index}`))
    messages.push({ role: "assistant", content: [{ type: "text", text: "done" }], api: "openai-responses", provider: "any-endpoint", model: "probe", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} }, stopReason: "stop", timestamp: 4 })
  }
  return messages
}

function imageBlockCount(messages: readonly unknown[]): number {
  let count = 0
  for (const message of messages) {
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if ((block as { type?: unknown }).type === "image") count += 1
    }
  }
  return count
}

function allText(messages: readonly unknown[]): string {
  const parts: string[] = []
  for (const message of messages) {
    const content = (message as { content?: unknown }).content
    if (typeof content === "string") {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if ((block as { type?: unknown }).type === "text") parts.push(String((block as { text?: unknown }).text ?? ""))
    }
  }
  return parts.join("\n")
}

function assertPiLegal(messages: readonly unknown[]): void {
  for (const message of messages) {
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    assert.ok(content.length > 0)
    for (const block of content) {
      if ((block as { type?: unknown }).type === "text") {
        assert.ok(String((block as { text?: unknown }).text ?? "").length > 0)
      }
      if ((block as { type?: unknown }).type === "image") {
        assert.ok(String((block as { data?: unknown }).data ?? "").length > 0)
        assert.ok(String((block as { mimeType?: unknown }).mimeType ?? "").length > 0)
      }
    }
  }
}

test("focus and worker replay keeps recent K read images and replaces older tool images with read placeholders", () => {
  const { home, files } = writeImages()
  try {
    const history = focusHistory(files, 4)
    const before = JSON.stringify(history)
    const retained = retainRecentImages(history as Array<{ role: string }>, 2)
    assert.equal(JSON.stringify(history), before, "stored session messages are not mutated")
    assert.equal(imageBlockCount(retained), 2)
    const text = allText(retained)
    assert.ok(text.includes(`[image omitted: ${files[0]}`))
    assert.ok(text.includes(`[image omitted: ${files[1]}`))
    assert.match(text, /call read/u)
    assert.equal(text.includes(`[image omitted: ${files[2]}`), false)
    assert.equal(text.includes(`[image omitted: ${files[3]}`), false)
    assert.equal(JSON.stringify(retained).includes("BASE64-0"), false)
    assert.equal(JSON.stringify(retained).includes("BASE64-1"), false)
    assert.equal(JSON.stringify(retained).includes("BASE64-2"), true)
    assert.equal(JSON.stringify(retained).includes("BASE64-3"), true)
    assertPiLegal(retained)

    const twice = retainRecentImages(history as Array<{ role: string }>, 2)
    assert.deepEqual(twice, retained)
  } finally {
    rmTreeSync(home)
  }
})

test("focus current-turn read images are always kept even over K, with zero or a larger K handled", () => {
  const { home, files } = writeImages()
  try {
    const history = focusHistory(files, 3)
    const current = [
      ...history.slice(0, 8),
      userMessage("current turn"),
      {
        ...assistantRead("call-current-a", files[6] ?? ""),
        content: [
          { type: "toolCall" as const, id: "call-current-a", name: "read", arguments: { path: files[6] ?? "" } },
          { type: "toolCall" as const, id: "call-current-b", name: "read", arguments: { path: files[7] ?? "" } },
          { type: "toolCall" as const, id: "call-current-c", name: "read", arguments: { path: files[8] ?? "" } },
        ],
      },
      readResult("call-current-a", files[6] ?? "", "CURRENT-A"),
      readResult("call-current-b", files[7] ?? "", "CURRENT-B"),
      readResult("call-current-c", files[8] ?? "", "CURRENT-C"),
    ]
    const zero = retainRecentImages(current as Array<{ role: string }>, 0)
    assert.equal(imageBlockCount(zero), 3)
    assert.equal(JSON.stringify(zero).includes("BASE64-"), false)
    assertPiLegal(zero)
    const one = retainRecentImages(current as Array<{ role: string }>, 1)
    assert.equal(imageBlockCount(one), 3)
    const large = retainRecentImages(current as Array<{ role: string }>, 99)
    assert.equal(imageBlockCount(large), 5)
    const direct = [
      {
        role: "user",
        content: [
          { type: "text", text: "pasted" },
          { type: "image", data: "USER-IMAGE", mimeType: "image/png" },
        ],
        timestamp: 1,
      },
    ]
    const kept = retainRecentImages(direct as Array<{ role: string }>, 0)
    assert.equal(imageBlockCount(kept), 1)
    assert.equal(JSON.stringify(kept).includes("USER-IMAGE"), true)
  } finally {
    rmTreeSync(home)
  }
})

test("focus keeps current-step tool images and the latest user's attached image even with K=0", () => {
  const direct = [
    userMessage("older"),
    assistantRead("call-old", "/tmp/old.png"),
    readResult("call-old", "/tmp/old.png", "OLD"),
    userMessage("current"),
    assistantRead("call-current", "/tmp/current.png"),
    readResult("call-current", "/tmp/current.png", "CURRENT"),
  ]
  const withUserImage = [
    ...direct.slice(0, 3),
    {
      ...userMessage("current with attachment"),
      content: [
        { type: "text", text: "current with attachment" },
        { type: "image", data: "USER-NOW", mimeType: "image/png" },
      ],
    },
    {
      ...assistantRead("call-step", "/tmp/step.png"),
      content: [
        { type: "toolCall" as const, id: "call-step", name: "read", arguments: { path: "/tmp/step.png" } },
        { type: "toolCall" as const, id: "call-next", name: "read", arguments: { path: "/tmp/next.png" } },
      ],
    },
    readResult("call-step", "/tmp/step.png", "STEP-IMAGE"),
    readResult("call-next", "/tmp/next.png", "NEXT-IMAGE"),
  ]
  const retained = retainRecentImages(withUserImage as Array<{ role: string }>, 0)
  assert.equal(imageBlockCount(retained), 3)
  const json = JSON.stringify(retained)
  assert.equal(json.includes("OLD"), false)
  assert.equal(json.includes("USER-NOW"), true)
  assert.equal(json.includes("STEP-IMAGE"), true)
  assert.equal(json.includes("NEXT-IMAGE"), true)
  assert.ok(allText(retained).includes(`[image omitted: /tmp/old.png`))
  assertPiLegal(retained)
})

test("the ctrl provider extension registers a context handler that applies IMAGE_KEEP_RECENT to focus and worker requests", () => {
  const handlers = new Map<string, Array<(event: { type: string; messages: unknown[] }) => unknown>>()
  const piApi = {
    on(event: string, handler: (event: { type: string; messages: unknown[] }) => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => undefined
    },
    registerProvider(_id: string, _config: ProviderConfig) {},
  } as unknown as ExtensionAPI
  createCtrlProviderExtension("/tmp/ctrl-image-retention-missing-agent-dir", undefined, {
    env: { [IMAGE_KEEP_RECENT_ENV]: "1" },
  })(piApi)
  const contextHandlers = handlers.get("context") ?? []
  assert.equal(contextHandlers.length, 1)
  const { home, files } = writeImages()
  try {
    const messages = focusHistory(files, 3)
    const result = contextHandlers[0]?.({ type: "context", messages }) as { messages?: unknown[] } | undefined
    const output = result?.messages ?? []
    assert.equal(imageBlockCount(output), 1)
    const text = allText(output)
    assert.ok(text.includes(`[image omitted: ${files[0]}`))
    assert.ok(text.includes(`[image omitted: ${files[1]}`))
    assert.equal(text.includes(`[image omitted: ${files[2]}`), false)
    assertPiLegal(output)
  } finally {
    rmTreeSync(home)
  }
})

test("the omitted placeholder text is clear, deterministic and avoids a re-expandable image marker", () => {
  const marker = imageOmittedPlaceholder("/tmp/a.png", "view_image")
  assert.equal(marker, imageOmittedPlaceholder("/tmp/a.png", "view_image"))
  assert.match(marker, /^\[image omitted: /u)
  assert.match(marker, /view_image/u)
  assert.equal(/\[image:[^\[\]\r\n]+\]/u.test(marker), false)
  const read = imageOmittedPlaceholder("/tmp/a.png", "read")
  assert.match(read, /call read/u)
  assert.equal(
    withoutAttachmentMarkers(`[image:/tmp/a.png] [file:/tmp/a.md]`),
    `${imageOmittedPlaceholder("/tmp/a.png", "view_image")} [file omitted: /tmp/a.md]`,
  )
})
