import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { Message } from "@earendil-works/pi-ai"
import { isInboxUserMessage } from "../../src/kernel/queue/inbox.ts"
import { eventRole } from "../../src/memory/events.ts"
import { wireOf } from "../../src/engine/durable/model.ts"
import { expandImageText } from "../../src/media/images.ts"
import {
  VIEW_IMAGE_KIND,
  VIEW_IMAGE_LEAD,
  imageMarkerPaths,
  isViewImageNote,
  legacyViewImageNotes,
  viewImageNote,
  withViewImageNotes,
} from "../../src/shared/media-markers.ts"
import { element, flatText, loadApp } from "./app-module.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const HUMAN_SHOT = "/root/.ctrl/agents/main/media/20240101T000000Z-abcdef.png"

const LOOKED_AT = "/tmp/after-1280.png"

function receipt(file: string): string {
  return `attached ${file} — you will see it on the next step`
}

function userMessage(content: string, timestamp: number): Message {
  return { role: "user", content, timestamp } as unknown as Message
}

function viewCall(callId: string, file: string, timestamp: number): Message {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id: callId, name: "view_image", arguments: { path: file } }],
    api: "ctrl",
    provider: "ctrl",
    model: "ctrl",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
    stopReason: "toolUse",
    timestamp,
  } as unknown as Message
}

function viewResult(callId: string, file: string, timestamp: number): Message {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName: "view_image",
    content: [{ type: "text", text: receipt(file) }],
    isError: false,
    timestamp,
  } as unknown as Message
}

function wireText(message: { content: unknown }): string {
  return typeof message.content === "string" ? message.content : ""
}

test("the view_image note names the reader, keeps the marker and is never read as a human message", () => {
  const note = viewImageNote(LOOKED_AT)
  assert.equal(note, `${VIEW_IMAGE_LEAD}\n[image:${LOOKED_AT}]`)
  assert.deepEqual(imageMarkerPaths(note), [LOOKED_AT])
  assert.equal(isViewImageNote(note), true)
  assert.match(VIEW_IMAGE_LEAD, /yourself/)
  assert.match(VIEW_IMAGE_LEAD, /not sent by the user/)
  assert.equal(isViewImageNote(`看这个 [image:${LOOKED_AT}]`), false, "a human message is not a view_image note")

  const event = { id: "ev-7", seq: 7, ts: "2026-01-01T00:00:00.000Z", type: "user_message", data: { text: note, kind: VIEW_IMAGE_KIND } }
  assert.equal(isInboxUserMessage(event), false, "the picture never waits in the human's inbox as a pending message")
  assert.equal(eventRole(event), "tool", "the memory index files it under the tool, not the user")
  const human = { id: "ev-8", seq: 8, ts: "2026-01-01T00:00:01.000Z", type: "user_message", data: { text: `[image:${HUMAN_SHOT}]` } }
  assert.equal(isInboxUserMessage(human), true, "a picture the human sent with no words still reaches the inbox")
  assert.equal(eventRole(human), "user")
})

test("the note expands into the provenance sentence beside the picture itself", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-view-note-"))
  try {
    const file = path.join(home, "shot.png")
    writeFileSync(file, PNG_1X1)
    assert.deepEqual(expandImageText(viewImageNote(file)), [
      { type: "text", text: VIEW_IMAGE_LEAD },
      { type: "image", mimeType: "image/png", dataBase64: PNG_1X1.toString("base64") },
    ])
    const human = expandImageText(`看这个 [image:${file}]`)
    assert.deepEqual(human, [
      { type: "text", text: "看这个" },
      { type: "image", mimeType: "image/png", dataBase64: PNG_1X1.toString("base64") },
    ])
  } finally {
    rmTreeSync(home)
  }
})

test("the turn's wire carries the note as a user message and the prompt tail skips it", () => {
  const note = viewImageNote(LOOKED_AT)
  const wire = wireOf([userMessage("look at it", 1)], { tail: "PROMPT TAIL", notes: () => [note] })
  assert.deepEqual(wire[0], { role: "user", content: "look at it\n\nPROMPT TAIL" })
  assert.deepEqual(wire.at(-1), { role: "user", content: note })
})

test("a legacy marker-only echo after a view_image result is renamed, a human image is left alone", () => {
  const legacy = wireOf(
    [
      userMessage("look at it", 1),
      viewCall("call-1", LOOKED_AT, 2),
      viewResult("call-1", LOOKED_AT, 3),
      userMessage(`[image:${LOOKED_AT}]`, 4),
      viewCall("call-2", LOOKED_AT, 5),
      viewResult("call-2", LOOKED_AT, 6),
      userMessage(`[image:${HUMAN_SHOT}]`, 7),
    ],
    undefined,
  )
  assert.equal(wireText(legacy[3] ?? {}), viewImageNote(LOOKED_AT), "the echo is renamed as the agent's own picture")
  assert.equal(
    wireText(legacy[6] ?? {}),
    `[image:${HUMAN_SHOT}]`,
    "a picture the human sent keeps its own marker untouched",
  )

  const plain = wireOf([userMessage(`[image:${LOOKED_AT}]`, 1)], undefined)
  assert.equal(wireText(plain[0] ?? {}), `[image:${LOOKED_AT}]`, "no view_image result ahead means no renaming")
})

test("a legacy log row is renamed once, and a human image row is not", () => {
  const events = [
    { seq: 1, type: "tool_result", data: { callId: "c1", name: "view_image", ok: true, output: receipt(LOOKED_AT) } },
    { seq: 2, type: "user_message", data: { text: `[image:${LOOKED_AT}]` } },
    { seq: 3, type: "tool_result", data: { callId: "c2", name: "view_image", ok: true, output: receipt(LOOKED_AT) } },
    { seq: 4, type: "user_message", data: { text: `看这个 [image:${LOOKED_AT}]` } },
    { seq: 5, type: "user_message", data: { text: `[image:${HUMAN_SHOT}]` } },
  ]
  assert.deepEqual([...legacyViewImageNotes(events).keys()], [2], "only the marker-only echo is renamed")

  const marked = withViewImageNotes(events)
  assert.deepEqual(marked[1]?.data, { text: viewImageNote(LOOKED_AT), kind: VIEW_IMAGE_KIND })
  assert.deepEqual(marked[3]?.data, { text: `看这个 [image:${LOOKED_AT}]` }, "a message with words is the user's own")
  assert.deepEqual(marked[4]?.data, { text: `[image:${HUMAN_SHOT}]` }, "an uploaded picture stays the human's")
  assert.deepEqual(withViewImageNotes(marked), marked, "renaming again changes nothing")
})

test("the timeline paints a view_image note as a folded tool block, never as the user's bubble", async () => {
  await loadApp()
  const timeline = (await import(new URL("../../src/web/public/timeline.js", import.meta.url).href)) as Record<string, any>
  const row = timeline.buildRow({
    seq: 11,
    ts: "2026-01-01T00:00:00.000Z",
    type: "user_message",
    data: { kind: VIEW_IMAGE_KIND, text: viewImageNote(LOOKED_AT) },
  })
  assert.ok(row, "the note keeps its row")
  const root = row.el as ReturnType<typeof element>
  assert.ok(root)
  assert.equal(root.className.includes("row-view-image"), true, "the row says where the picture came from")
  assert.equal(root.className.includes("row-user"), false, "the picture is never drawn as the user's own line")
  const block = root.querySelector(".view-image-block") as ReturnType<typeof element>
  assert.ok(block, "the picture sits in its own folded block")
  assert.equal(block.tagName, "DETAILS")
  const summary = block.querySelector(".view-image-summary") as ReturnType<typeof element>
  assert.ok(summary)
  assert.equal(flatText(summary).includes("view_image"), true, "the block names the tool that read it")
  assert.equal(flatText(summary).includes("不是你发送的"), true, "the block says the human did not send it")
  const images = block.querySelector(".view-image-images") as ReturnType<typeof element>
  assert.ok(images)
  assert.equal(images.children.length, 1, "the block still shows the picture it read")

  const human = timeline.buildRow({
    seq: 12,
    ts: "2026-01-01T00:00:01.000Z",
    type: "user_message",
    data: { text: `看这个 [image:${HUMAN_SHOT}]` },
  })
  assert.ok(human)
  const humanRoot = human.el as ReturnType<typeof element>
  assert.ok(humanRoot)
  assert.equal(humanRoot.className.includes("row-user"), true, "a picture the human sent keeps its own bubble")
  assert.ok(humanRoot.querySelector(".user-text"), "the words beside it are painted as before")
  assert.ok(humanRoot.querySelector(".user-images"), "the human's picture still lands in the attachment strip")
  assert.equal(humanRoot.querySelector(".view-image-block"), null, "a human message never grows a view_image block")
})
