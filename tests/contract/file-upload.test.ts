import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "upload-contract"

const MAX_IMAGE_BYTES = 5 * 1024 * 1024

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n")

const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypisom"),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from("isomiso2mp41"),
  Buffer.from("contract-video-body"),
])

const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(24, 1)])

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
  text: string
  json: any
}

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  agentHome: string
}

let fixture: Fixture

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-upload-contract-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-upload-contract-work-"))
  const running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    env: { ...process.env, PI_DURABLE_API_KEY: "contract-key", PI_DURABLE_MODEL: "fake-model" },
  })
  fixture = { running, root, workspace, agentHome: path.join(root, "agents", AGENT) }
})

after(async () => {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

function send(
  method: string,
  requestPath: string,
  body?: Buffer,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: fixture.running.port,
        method,
        path: requestPath,
        headers: {
          ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) as unknown as string }),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const payload = Buffer.concat(chunks)
          const text = payload.toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: payload, text, json })
        })
      },
    )
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function uploadFile(
  bytes: Buffer,
  name: string,
  contentType: string,
  extra: Record<string, string> = {},
): Promise<Reply> {
  return send("POST", "/api/v1/agent/files", bytes, {
    "content-type": contentType,
    "x-file-name": encodeURIComponent(name),
    ...extra,
  })
}

async function mediaFiles(): Promise<string[]> {
  try {
    return (await readdir(path.join(fixture.agentHome, "media"))).sort()
  } catch {
    return []
  }
}

test("extensionless png with empty mime is stored as an image", async () => {
  const reply = await uploadFile(PNG, "dropped-image", "")
  assert.equal(reply.status, 200, reply.text)
  const saved = reply.json as { id: string; path: string; bytes: number; kind: string }
  assert.equal(saved.kind, "image")
  assert.equal(saved.bytes, PNG.byteLength)
  assert.match(path.basename(saved.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.png$/)
  assert.equal(path.basename(saved.path, ".png"), saved.id)
  assert.deepEqual(await readFile(saved.path), PNG)
})

test("temp-named pdf with octet-stream mime is stored as a pdf", async () => {
  const reply = await uploadFile(PDF, "upload.tmp", "application/octet-stream")
  assert.equal(reply.status, 200, reply.text)
  const saved = reply.json as { path: string; bytes: number; kind: string }
  assert.equal(saved.kind, "binary")
  assert.equal(saved.bytes, PDF.byteLength)
  assert.equal(path.extname(saved.path), ".pdf")
  assert.deepEqual(await readFile(saved.path), PDF)
})

test("temp-named mp4 with octet-stream mime is stored as a video", async () => {
  const reply = await uploadFile(MP4, "upload.tmp", "application/octet-stream")
  assert.equal(reply.status, 200, reply.text)
  const saved = reply.json as { path: string; bytes: number; kind: string }
  assert.equal(saved.kind, "video")
  assert.equal(saved.bytes, MP4.byteLength)
  assert.equal(path.extname(saved.path), ".mp4")
  assert.deepEqual(await readFile(saved.path), MP4)
})

test("extensionless mp3 with empty mime is stored as an mp3", async () => {
  const reply = await uploadFile(MP3, "track", "")
  assert.equal(reply.status, 200, reply.text)
  const saved = reply.json as { path: string; bytes: number; kind: string }
  assert.equal(saved.kind, "binary")
  assert.equal(saved.bytes, MP3.byteLength)
  assert.equal(path.extname(saved.path), ".mp3")
  assert.deepEqual(await readFile(saved.path), MP3)
})

test("empty upload body returns 400 with upload.empty", async () => {
  const reply = await uploadFile(Buffer.alloc(0), "empty.txt", "text/plain")
  assert.equal(reply.status, 400, reply.text)
  assert.equal(typeof reply.json?.error, "string")
  assert.equal(reply.json?.code, "upload.empty")
})

test("unsupported avi upload returns 415 with upload.unsupportedVideo and params", async () => {
  const reply = await uploadFile(MP4, "clip.avi", "video/x-msvideo")
  assert.equal(reply.status, 415, reply.text)
  assert.equal(typeof reply.json?.error, "string")
  assert.equal(reply.json?.code, "upload.unsupportedVideo")
  assert.deepEqual(reply.json?.params, [".avi"])
  const mimeOnly = await uploadFile(MP4, "clip", "video/x-msvideo")
  assert.equal(mimeOnly.status, 415, mimeOnly.text)
  assert.equal(mimeOnly.json?.code, "upload.unsupportedVideo")
  assert.deepEqual(mimeOnly.json?.params, ["video/x-msvideo"])
})

test("forged mp4 returns 415 with upload.invalidVideo", async () => {
  const reply = await uploadFile(Buffer.from("not a video"), "fake.mp4", "video/mp4")
  assert.equal(reply.status, 415, reply.text)
  assert.equal(typeof reply.json?.error, "string")
  assert.equal(reply.json?.code, "upload.invalidVideo")
  assert.match(reply.json?.error, /invalid video content/)
})

test("oversized unknown png returns 413 with upload.tooLarge and leaves no temp file", async () => {
  const before = await mediaFiles()
  const oversized = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES + 1 - PNG.byteLength, 7)])
  const reply = await uploadFile(oversized, "upload.tmp", "application/octet-stream")
  assert.equal(reply.status, 413, reply.text)
  assert.equal(reply.json?.code, "upload.tooLarge")
  assert.deepEqual(reply.json?.params, [String(MAX_IMAGE_BYTES)])
  assert.equal(reply.json?.error, `file is over the ${MAX_IMAGE_BYTES}-byte limit`)
  const after = await mediaFiles()
  assert.deepEqual(after, before)
  assert.equal(after.some((name) => name.startsWith(".upload-")), false)
})

test("malformed x-file-name returns 400 with upload.invalidName", async () => {
  const reply = await send("POST", "/api/v1/agent/files", Buffer.from("x"), {
    "content-type": "application/octet-stream",
    "x-file-name": "%E0%A4%A",
  })
  assert.equal(reply.status, 400, reply.text)
  assert.equal(typeof reply.json?.error, "string")
  assert.equal(reply.json?.code, "upload.invalidName")
})

test("en-US and zh-CN language headers keep error codes stable", async () => {
  for (const language of ["en-US", "zh-CN"]) {
    const forged = await uploadFile(Buffer.from("not a video"), "fake.mp4", "video/mp4", {
      "accept-language": language,
    })
    assert.equal(forged.status, 415, forged.text)
    assert.equal(forged.json?.code, "upload.invalidVideo", language)
    const avi = await uploadFile(MP4, "clip.avi", "video/x-msvideo", { "accept-language": language })
    assert.equal(avi.status, 415, avi.text)
    assert.equal(avi.json?.code, "upload.unsupportedVideo", language)
    assert.deepEqual(avi.json?.params, [".avi"])
    const invalidName = await send("POST", "/api/v1/agent/files", Buffer.from("x"), {
      "content-type": "application/octet-stream",
      "x-file-name": "%E0%A4%A",
      "accept-language": language,
    })
    assert.equal(invalidName.status, 400, invalidName.text)
    assert.equal(invalidName.json?.code, "upload.invalidName", language)
  }
})
