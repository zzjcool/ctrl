import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { probeImageDimensions } from "../../src/media/image-probe.ts"
import { createAppServer } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const publicDir = path.join(repoRoot, "src/web/public")

const PNG_16_12 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAYAAABr5z2BAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAGklEQVR4nGNkYPhfz0ABYKFE86gBowYMHgMA0EsBrO0bd+gAAAAASUVORK5CYII=",
  "base64",
)

const PNG_CORRUPT = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

function riffChunk(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.write(type, 0, "ascii")
  head.writeUInt32LE(payload.length, 4)
  const pad = payload.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)
  return Buffer.concat([head, payload, pad])
}

function animatedWebp(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10)
  payload[0] = 0x02
  const w = width - 1
  const h = height - 1
  payload[4] = w & 0xff
  payload[5] = (w >>> 8) & 0xff
  payload[6] = (w >>> 16) & 0xff
  payload[7] = h & 0xff
  payload[8] = (h >>> 8) & 0xff
  payload[9] = (h >>> 16) & 0xff
  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), riffChunk("VP8X", payload)])
  const head = Buffer.alloc(8)
  head.write("RIFF", 0, "ascii")
  head.writeUInt32LE(body.length, 4)
  return Buffer.concat([head, body])
}

const NAMES = {
  valid: "20260101T000000Z-aaaaaa.png",
  fallbackTool: "20260101T000000Z-bbbbbb.png",
  animated: "20260101T000000Z-cccccc.webp",
  corrupt: "20260101T000000Z-dddddd.png",
}

const ANIMATED = animatedWebp(800, 600)

const FFMPEG = ["/usr/sbin/ffmpeg", "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((candidate) => existsSync(candidate))

let server: Server
let base = ""
let home = ""
let mediaHome = ""
let thumbsHome = ""
let closeContext: () => void = () => {}

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ctrl-media-thumb-"))
  const app = createAppServer({ root: home, workspace: home, publicDir })
  server = app.server
  closeContext = () => app.ctx.memory.close()
  mediaHome = path.join(app.ctx.agentHome, "media")
  thumbsHome = path.join(home, "cache", "media-thumbs", "main")
  mkdirSync(mediaHome, { recursive: true })
  writeFileSync(path.join(mediaHome, NAMES.valid), PNG_16_12)
  writeFileSync(path.join(mediaHome, NAMES.fallbackTool), PNG_16_12)
  writeFileSync(path.join(mediaHome, NAMES.animated), ANIMATED)
  writeFileSync(path.join(mediaHome, NAMES.corrupt), PNG_CORRUPT)
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address() as AddressInfo
  base = `http://127.0.0.1:${address.port}`
})

after(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
  closeContext()
  rmTreeSync(home)
})

async function get(target: string): Promise<Response> {
  return await fetch(`${base}${target}`)
}

test("a width query generates and caches a WebP thumbnail under media-thumbs", { skip: FFMPEG === undefined }, async () => {
  const response = await get(`/media/${NAMES.valid}?w=386`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "image/webp")
  assert.equal(response.headers.get("content-disposition"), `inline; filename="${NAMES.valid}"`)
  assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable")
  assert.equal(response.headers.get("x-content-type-options"), "nosniff")
  assert.match(response.headers.get("content-security-policy") ?? "", /^default-src 'none'; sandbox$/)
  const body = Buffer.from(await response.arrayBuffer())
  assert.equal(body.subarray(0, 4).toString("ascii"), "RIFF")
  assert.equal(body.subarray(8, 12).toString("ascii"), "WEBP")
  assert.deepEqual(probeImageDimensions(body), { width: 16, height: 12 })
  const files = readdirSync(thumbsHome).filter((name) => name.endsWith(".webp"))
  assert.equal(files.length, 1)
  assert.deepEqual(readFileSync(path.join(thumbsHome, files[0] ?? "")), body)

  const cached = await get(`/media/${NAMES.valid}?w=386`)
  assert.equal(cached.status, 200)
  assert.deepEqual(Buffer.from(await cached.arrayBuffer()), body)
  assert.equal(readdirSync(thumbsHome).filter((name) => name.endsWith(".webp")).length, 1)
})

test("an unavailable tool falls back to the original image with 200", async () => {
  const previous = process.env.CTRL_FFMPEG
  process.env.CTRL_FFMPEG = "/nonexistent/ctrl-ffmpeg"
  try {
    const response = await get(`/media/${NAMES.fallbackTool}?w=772`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("content-type"), "image/png")
    assert.equal(response.headers.get("content-disposition"), `inline; filename="${NAMES.fallbackTool}"`)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG_16_12)
  } finally {
    if (previous === undefined) delete process.env.CTRL_FFMPEG
    else process.env.CTRL_FFMPEG = previous
  }
})

test("a failing conversion falls back to the original image with 200", async () => {
  const response = await get(`/media/${NAMES.corrupt}?w=386`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "image/png")
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG_CORRUPT)
})

test("an animated picture skips thumbnailing and answers the original bytes", async () => {
  const response = await get(`/media/${NAMES.animated}?w=386`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "image/webp")
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), ANIMATED)
})

test("an unsupported width is ignored and serves the original image", async () => {
  const response = await get(`/media/${NAMES.valid}?w=999`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "image/png")
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG_16_12)
})
