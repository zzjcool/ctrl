import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { MAX_IMAGE_BYTES } from "../../src/media/images.ts"
import { IMAGE_PATH, IMAGE_POLICY, serveImage } from "../../src/server/image-routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

class FakeResponse {
  status = 0
  headers: Record<string, string> = {}
  body: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  ended = false

  get writableEnded(): boolean {
    return this.ended
  }

  writeHead(status: number, headers?: Record<string, string | number>): this {
    this.status = status
    for (const [name, value] of Object.entries(headers ?? {})) this.headers[name.toLowerCase()] = String(value)
    return this
  }

  setHeader(name: string, value: string | number): void {
    this.headers[name.toLowerCase()] = String(value)
  }

  end(body?: string | Buffer): void {
    this.ended = true
    this.body = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body)
  }
}

interface Fixture {
  base: string
  agentHome: string
  shot: string
}

function fixture(): Fixture {
  const base = mkdtempSync(path.join(tmpdir(), "ctrl-image-"))
  const agentHome = path.join(base, "agents", "main")
  const shots = path.join(agentHome, "shots")
  mkdirSync(shots, { recursive: true })
  const shot = path.join(shots, "shot.png")
  writeFileSync(shot, PNG_1X1)
  writeFileSync(path.join(agentHome, "notes.txt"), "not a picture")
  return { base, agentHome, shot }
}

async function call(fx: Fixture, requested: string, method = "GET"): Promise<FakeResponse> {
  const response = new FakeResponse()
  await serveImage(response as unknown as ServerResponse, { agentHome: fx.agentHome, requested, method })
  return response
}

test("the image route is /api/image and serves a png under the agent home", async () => {
  assert.equal(IMAGE_PATH, "/api/image")
  const fx = fixture()
  try {
    const response = await call(fx, fx.shot)
    assert.equal(response.status, 200)
    assert.equal(response.headers["content-type"], "image/png")
    assert.equal(response.headers["content-length"], String(PNG_1X1.byteLength))
    assert.equal(response.headers["cache-control"], "no-store")
    assert.equal(response.headers["x-content-type-options"], "nosniff")
    assert.equal(response.headers["content-security-policy"], IMAGE_POLICY)
    assert.match(response.headers["content-disposition"], /^inline; filename="shot\.png"$/)
    assert.deepEqual(response.body, PNG_1X1)
  } finally {
    rmTreeSync(fx.base)
  }
})

test("a picture under /tmp is served, and HEAD answers without a body", async () => {
  const fx = fixture()
  try {
    const outside = path.join(fx.base, "ctrl-live-shot-2.png")
    writeFileSync(outside, PNG_1X1)
    const response = await call(fx, outside)
    assert.equal(response.status, 200)
    assert.deepEqual(response.body, PNG_1X1)
    const head = await call(fx, outside, "HEAD")
    assert.equal(head.status, 200)
    assert.equal(head.headers["content-type"], "image/png")
    assert.equal(head.body.byteLength, 0)
  } finally {
    rmTreeSync(fx.base)
  }
})

test("jpeg and webp are the only other pictures, and a text file is not served", async () => {
  const fx = fixture()
  try {
    const jpeg = path.join(fx.agentHome, "shot.jpeg")
    writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    const jpg = await call(fx, jpeg)
    assert.equal(jpg.status, 200)
    assert.equal(jpg.headers["content-type"], "image/jpeg")
    const webp = path.join(fx.agentHome, "shot.webp")
    writeFileSync(webp, Buffer.from("RIFF"))
    const web = await call(fx, webp)
    assert.equal(web.status, 200)
    assert.equal(web.headers["content-type"], "image/webp")
    const text = await call(fx, path.join(fx.agentHome, "notes.txt"))
    assert.equal(text.status, 404)
    assert.equal(text.body.includes(Buffer.from("not a picture")), false)
  } finally {
    rmTreeSync(fx.base)
  }
})

test("a path outside the agent home and /tmp is refused, by traversal or by symlink", async () => {
  const fx = fixture()
  try {
    const direct = await call(fx, "/etc/passwd")
    assert.equal(direct.status, 403)
    assert.equal(direct.body.includes(Buffer.from("root:")), false)
    const traversal = await call(fx, path.join(fx.base, "..", "..", "etc", "passwd"))
    assert.equal(traversal.status, 403)
    const link = path.join(fx.base, "linked.png")
    symlinkSync("/etc/passwd", link)
    const through = await call(fx, link)
    assert.equal(through.status, 403, "a symlink named like a picture cannot step outside the roots")
    assert.equal(through.body.includes(Buffer.from("root:")), false)
    const nested = path.join(fx.base, "nested")
    mkdirSync(nested)
    symlinkSync("/etc/hostname", path.join(nested, "host.png"))
    assert.equal((await call(fx, path.join(nested, "host.png"))).status, 403)
  } finally {
    rmTreeSync(fx.base)
  }
})

test("an empty or relative path is refused before anything is read", async () => {
  const fx = fixture()
  try {
    assert.equal((await call(fx, "")).status, 400)
    assert.equal((await call(fx, "   ")).status, 400)
    assert.equal((await call(fx, "/tmp/shot\0.png")).status, 400, "a nul byte is not a path")
    assert.equal((await call(fx, "shots/shot.png")).status, 403)
    assert.equal((await call(fx, "shot.png")).status, 403)
  } finally {
    rmTreeSync(fx.base)
  }
})

test("a method other than GET or HEAD is refused with the methods it allows", async () => {
  const fx = fixture()
  try {
    const response = await call(fx, fx.shot, "POST")
    assert.equal(response.status, 405)
    assert.equal(response.headers.allow, "GET, HEAD")
  } finally {
    rmTreeSync(fx.base)
  }
})

test("a missing file is a 404 and an oversized picture is a 413", async () => {
  const fx = fixture()
  try {
    assert.equal((await call(fx, path.join(fx.agentHome, "gone.png"))).status, 404)
    assert.equal((await call(fx, fx.agentHome)).status, 404, "a directory is not a picture")
    const huge = path.join(fx.agentHome, "huge.png")
    writeFileSync(huge, Buffer.alloc(MAX_IMAGE_BYTES + 1))
    const response = await call(fx, huge)
    assert.equal(response.status, 413)
    assert.equal(response.body.byteLength < huge.length, true, "an oversized picture is refused, not sent")
  } finally {
    rmTreeSync(fx.base)
  }
})
