import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { createAppServer } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const publicDir = path.join(repoRoot, "src/web/public")

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const PNG_CHANGED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAYAAABr5z2BAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAGklEQVR4nGNkYPhfz0ABYKFE86gBowYMHgMA0EsBrO0bd+gAAAAASUVORK5CYII=",
  "base64",
)

const NAME = "20260101T000000Z-aaaaaa.png"

let server: Server
let base = ""
let home = ""
let mediaHome = ""
let closeContext: () => void = () => {}

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ctrl-media-cache-"))
  const app = createAppServer({ root: home, workspace: home, publicDir })
  server = app.server
  closeContext = () => app.ctx.memory.close()
  mediaHome = path.join(app.ctx.agentHome, "media")
  mkdirSync(mediaHome, { recursive: true })
  writeFileSync(path.join(mediaHome, NAME), PNG_1X1)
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

async function request(target: string, options: RequestInit = {}): Promise<Response> {
  return await fetch(`${base}${target}`, options)
}

test("a media response carries immutable cache metadata and the hardened headers", async () => {
  const response = await request(`/media/${NAME}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable")
  assert.equal(response.headers.get("x-content-type-options"), "nosniff")
  assert.match(response.headers.get("content-security-policy") ?? "", /^default-src 'none'; sandbox$/)
  assert.equal(response.headers.get("content-disposition"), `inline; filename="${NAME}"`)
  const etag = response.headers.get("etag")
  const lastModified = response.headers.get("last-modified")
  assert.match(etag ?? "", /^W\/"[0-9a-f]+-[0-9a-f]+"$/)
  assert.equal(Number.isFinite(Date.parse(lastModified ?? "")), true)
  assert.equal(response.headers.get("content-length"), String(PNG_1X1.byteLength))
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG_1X1)
})

test("if-none-match and if-modified-since answer 304 with no body and keep the cache headers", async () => {
  const first = await request(`/media/${NAME}`)
  const etag = String(first.headers.get("etag"))
  const lastModified = String(first.headers.get("last-modified"))

  const byEtag = await request(`/media/${NAME}`, { headers: { "if-none-match": etag } })
  assert.equal(byEtag.status, 304)
  assert.equal(byEtag.headers.get("etag"), etag)
  assert.equal(byEtag.headers.get("last-modified"), lastModified)
  assert.equal(byEtag.headers.get("cache-control"), "public, max-age=31536000, immutable")
  assert.equal((await byEtag.arrayBuffer()).byteLength, 0)

  const byDate = await request(`/media/${NAME}`, { headers: { "if-modified-since": lastModified } })
  assert.equal(byDate.status, 304)
  assert.equal(byDate.headers.get("etag"), etag)
  assert.equal((await byDate.arrayBuffer()).byteLength, 0)

  const stale = await request(`/media/${NAME}`, { headers: { "if-none-match": 'W/"other"' } })
  assert.equal(stale.status, 200)
  assert.deepEqual(Buffer.from(await stale.arrayBuffer()), PNG_1X1)
})

test("HEAD carries the headers and lengths without streaming a body", async () => {
  const head = await request(`/media/${NAME}`, { method: "HEAD" })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get("content-type"), "image/png")
  assert.equal(head.headers.get("content-length"), String(PNG_1X1.byteLength))
  assert.equal(head.headers.get("cache-control"), "public, max-age=31536000, immutable")
  assert.match(head.headers.get("etag") ?? "", /^W\//)
  assert.equal((await head.arrayBuffer()).byteLength, 0)
})

test("a changed file invalidates the old etag and serves the new bytes", async () => {
  const changedName = "20260101T000000Z-bbbbbb.png"
  const file = path.join(mediaHome, changedName)
  writeFileSync(file, PNG_1X1)
  const first = await request(`/media/${changedName}`)
  const oldTag = String(first.headers.get("etag"))
  writeFileSync(file, PNG_CHANGED)
  const second = await request(`/media/${changedName}`, { headers: { "if-none-match": oldTag } })
  assert.equal(second.status, 200)
  assert.notEqual(second.headers.get("etag"), oldTag)
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), PNG_CHANGED)
})
