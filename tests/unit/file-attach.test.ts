import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { test } from "node:test"
import type { IncomingMessage, ServerResponse } from "node:http"
import {
  FILE_MAX_BYTES,
  FILE_TEXT_MAX_BYTES,
  expandAttachmentText,
  fileKindFor,
  fileMaxBytes,
  mediaContentType,
  readTextPart,
  saveFile,
  withAttachmentParts,
  createAttachmentLlm,
} from "../../src/media/files.ts"
import { bareExtension, attachmentKind, blockedExtension } from "../../src/media/extensions.ts"
import { MAX_IMAGE_BYTES, mediaPath } from "../../src/media/images.ts"
import { serveMedia } from "../../src/server/media-routes.ts"
import type { LlmClient, LlmCompleteRequest, LlmContentPart, LlmResponse } from "../../src/engine/durable.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const STAMP = /^\d{8}T\d{6}Z-[0-9a-f]{6}\.[a-z0-9]{1,8}$/

function workspace(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-files-"))
}

interface FakeResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
  writeHead: (status: number, headers: Record<string, string>) => void
  end: (body?: Buffer) => void
  setHeader: (name: string, value: string) => void
  writableEnded: boolean
}

function fakeResponse(): FakeResponse {
  const response: FakeResponse = {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    writableEnded: false,
    writeHead(status, headers) {
      response.status = status
      response.headers = { ...response.headers, ...headers }
    },
    end(body) {
      response.body = body ?? Buffer.alloc(0)
      response.writableEnded = true
    },
    setHeader(name, value) {
      response.headers[name] = String(value)
    },
  }
  return response
}

function request(method: string): IncomingMessage {
  return Object.assign(Readable.from([]), { method, headers: {}, socket: {} }) as unknown as IncomingMessage
}

async function fetchMedia(home: string, pathname: string): Promise<FakeResponse> {
  const response = fakeResponse()
  await serveMedia(request("GET"), response as unknown as ServerResponse, pathname, home)
  return response
}

test("an uploaded markdown file lands in media with a text kind and a stamped name", () => {
  const home = workspace()
  try {
    const body = Buffer.from("# notes\n\nhello\n")
    const saved = saveFile({
      agentHome: home,
      name: "notes.md",
      bytes: body,
      now: new Date("2024-03-04T05:06:07.890Z"),
    })
    assert.equal(saved.kind, "text")
    assert.equal(path.dirname(saved.path), path.join(home, "media"))
    assert.equal(path.basename(saved.path), `${saved.id}.md`)
    assert.match(path.basename(saved.path), STAMP)
    assert.match(path.basename(saved.path), /^20240304T050607Z-[0-9a-f]{6}\.md$/)
    assert.equal(saved.bytes, body.byteLength)
    assert.deepEqual(readFileSync(saved.path), body)
  } finally {
    rmTreeSync(home)
  }
})

test("an archive is stored as a binary attachment and an image keeps its own kind", () => {
  const home = workspace()
  try {
    const archive = saveFile({ agentHome: home, name: "bundle.ZIP", bytes: Buffer.from("PK\u0003\u0004") })
    assert.equal(archive.kind, "binary")
    assert.match(path.basename(archive.path), /\.zip$/, "the stored extension is the lowercased one")
    const picture = saveFile({ agentHome: home, name: "shot.png", bytes: PNG_1X1 })
    assert.equal(picture.kind, "image")
  } finally {
    rmTreeSync(home)
  }
})

test("an executable, over-long or missing extension is stored as bin instead of refused", () => {
  const home = workspace()
  try {
    for (const name of ["run.php", "logo.svg", "a.verylongextension", "noextension", ".md", "a."]) {
      assert.equal(bareExtension(name) === undefined || fileKindFor(name) === undefined, true, name)
      const saved = saveFile({ agentHome: home, name, bytes: Buffer.from("x") })
      assert.equal(path.extname(saved.path), ".bin", name)
      assert.equal(saved.kind, "binary", name)
      assert.equal(mediaPath(home, path.basename(saved.path)), saved.path, name)
    }
    assert.equal(bareExtension("Report.MD"), "md", "the stored extension is case-folded")
    assert.equal(bareExtension("archive.tar.gz"), "gz")
    assert.equal(blockedExtension("svg"), true)
    assert.equal(attachmentKind("md"), "text")
    assert.equal(attachmentKind("zip"), "binary")
  } finally {
    rmTreeSync(home)
  }
})

test("an uploaded html page is accepted as a text attachment", () => {
  const home = workspace()
  try {
    const saved = saveFile({ agentHome: home, name: "page.html", bytes: Buffer.from("<!doctype html><script>alert(1)</script>") })
    assert.equal(saved.kind, "text")
    assert.match(path.basename(saved.path), /\.html$/)
    assert.equal(fileKindFor("page.html"), "text")
    assert.equal(bareExtension("page.html"), "html")
    assert.equal(blockedExtension("html"), false)
    assert.equal(blockedExtension("svg"), true)
    assert.equal(mediaContentType("/m/page.html"), "text/plain; charset=utf-8")
  } finally {
    rmTreeSync(home)
  }
})

test("an uploaded html page is served as a plain-text attachment with nosniff and sandbox", async () => {
  const home = workspace()
  try {
    const body = Buffer.from("<!doctype html><script>alert(1)</script>")
    const saved = saveFile({ agentHome: home, name: "page.html", bytes: body })
    assert.equal(saved.kind, "text")
    assert.equal(path.extname(saved.path), ".html")
    const response = await fetchMedia(home, `/media/${encodeURIComponent(path.basename(saved.path))}`)
    assert.equal(response.status, 200)
    assert.equal(response.headers["content-type"], "text/plain; charset=utf-8")
    assert.match(String(response.headers["content-disposition"]), /^attachment;/)
    assert.equal(response.headers["x-content-type-options"], "nosniff")
    assert.match(String(response.headers["content-security-policy"]), /sandbox/)
    assert.deepEqual(response.body, body)
  } finally {
    rmTreeSync(home)
  }
})

test("the body limit is 5 MB for a picture and 25 MB for everything else, and a file over it is refused", () => {
  const home = workspace()
  try {
    assert.equal(fileMaxBytes("image"), MAX_IMAGE_BYTES)
    assert.equal(fileMaxBytes("text"), FILE_MAX_BYTES)
    assert.equal(fileMaxBytes("binary"), FILE_MAX_BYTES)
    assert.equal(FILE_MAX_BYTES, 25 * 1024 * 1024)
    assert.throws(
      () => saveFile({ agentHome: home, name: "big.bin", bytes: Buffer.alloc(FILE_MAX_BYTES + 1, 1) }),
      /over the 26214400-byte limit/,
    )
    assert.throws(
      () => saveFile({ agentHome: home, name: "big.png", bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1, 1) }),
      /over the 5242880-byte limit/,
    )
    assert.throws(() => saveFile({ agentHome: home, name: "empty.md", bytes: Buffer.alloc(0) }), /empty/)
  } finally {
    rmTreeSync(home)
  }
})

test("the media route serves a stored markdown file as text/plain and never as a page", async () => {
  const home = workspace()
  try {
    const saved = saveFile({ agentHome: home, name: "notes.md", bytes: Buffer.from("# hi\n") })
    const response = await fetchMedia(home, `/media/${encodeURIComponent(path.basename(saved.path))}`)
    assert.equal(response.status, 200)
    assert.match(String(response.headers["content-type"]), /^text\/plain/)
    assert.equal(response.headers["content-type"].includes("html"), false)
    assert.deepEqual(response.body, Buffer.from("# hi\n"))

    assert.equal(mediaContentType("/m/shot.png"), "image/png")
    assert.equal(mediaContentType("/m/notes.md"), "text/plain; charset=utf-8")
    assert.equal(mediaContentType("/m/run.zip"), "application/octet-stream")
    assert.equal(mediaContentType("/m/page.html"), "text/plain; charset=utf-8", "a page name reaches a browser only as plain text")
  } finally {
    rmTreeSync(home)
  }
})

test("a media name still cannot escape its directory, and a blocked extension is not served", async () => {
  const home = workspace()
  try {
    assert.equal(mediaPath(home, "../agent.json"), undefined)
    assert.equal(mediaPath(home, "sub/20240304T050607Z-abcdef.md"), undefined)
    assert.equal(mediaPath(home, "20240304T050607Z-abcdef.exe"), undefined, "a blocked extension is refused")
    assert.equal(mediaPath(home, "20240304T050607Z-abcdef.svg"), undefined, "an svg is still refused")
    const notes = mediaPath(home, "20240304T050607Z-abcdef.md")
    assert.equal(notes, path.join(home, "media", "20240304T050607Z-abcdef.md"))

    const escaped = await fetchMedia(home, "/media/..%2Fagent.json")
    assert.equal(escaped.status, 404)
    const blocked = await fetchMedia(home, "/media/20240304T050607Z-abcdef.exe")
    assert.equal(blocked.status, 404)
  } finally {
    rmTreeSync(home)
  }
})

test("a text attachment becomes a text part, and one over the ceiling says so instead", () => {
  const home = workspace()
  try {
    const notes = path.join(home, "notes.md")
    writeFileSync(notes, "# plan\n\n- one\n")
    assert.deepEqual(readTextPart(notes), { type: "text", text: "--- notes.md ---\n# plan\n\n- one\n" })

    const huge = path.join(home, "huge.log")
    writeFileSync(huge, Buffer.alloc(FILE_TEXT_MAX_BYTES + 1, 0x41))
    assert.deepEqual(readTextPart(huge), `[file too large: ${huge}]`)

    assert.deepEqual(expandAttachmentText(`read it [file:${notes}] please`), [
      { type: "text", text: "read it please" },
      { type: "text", text: "--- notes.md ---\n# plan\n\n- one\n" },
    ])
    assert.deepEqual(expandAttachmentText(`[file:${path.join(home, "gone.md")}]`), [
      { type: "text", text: `[file missing: ${path.join(home, "gone.md")}]` },
    ])
    assert.deepEqual(expandAttachmentText("[file:relative.md]"), [
      { type: "text", text: "[file missing: relative.md]" },
    ])
    assert.equal(expandAttachmentText("no markers"), "no markers")
  } finally {
    rmTreeSync(home)
  }
})

test("a message with a file and a picture carries both, as parts the llm client sees", async () => {
  const home = workspace()
  try {
    const notes = path.join(home, "notes.md")
    writeFileSync(notes, "line\n")
    const shot = path.join(home, "shot.png")
    writeFileSync(shot, PNG_1X1)

    const parts = expandAttachmentText(`both [file:${notes}] and [image:${shot}]`) as LlmContentPart[]
    assert.deepEqual(parts[0], { type: "text", text: "both and" })
    assert.deepEqual(parts[1], { type: "text", text: "--- notes.md ---\nline\n" })
    assert.equal(parts[2]?.type, "image")

    const requests: LlmCompleteRequest[] = []
    const reply: LlmResponse = {
      text: "ok",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: "stop",
    }
    const base: LlmClient = {
      model: "fake-model",
      complete: async (request) => {
        requests.push(request)
        return reply
      },
    }
    const wrapped = createAttachmentLlm(base)
    await wrapped.complete({ messages: [{ role: "user", content: `[file:${notes}]` }] })
    assert.deepEqual(requests[0]?.messages[0]?.content, [{ type: "text", text: "--- notes.md ---\nline\n" }])

    const untouched = withAttachmentParts({ role: "assistant", content: `[file:${notes}]` })
    assert.equal(untouched.content, `[file:${notes}]`, "an assistant message keeps its own text")
  } finally {
    rmTreeSync(home)
  }
})
