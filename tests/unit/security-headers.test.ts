import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { contentType } from "../../src/server/http.ts"
import { createAppServer } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const publicDir = path.join(repoRoot, "src/web/public")

const mermaidDir = path.join(publicDir, "vendor", "mermaid")

const MERMAID_ENTRY = "/vendor/mermaid/mermaid.esm.min.mjs"

const SECURITY = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const

const PAGE_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self'; connect-src 'self'; frame-src 'self' blob: data:; media-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"

const MEDIA_CSP = "default-src 'none'; sandbox"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const MEDIA_NAME = "20261127T045307Z-abcdef.png"

let server: Server
let base = ""
let home = ""
let mediaHome = ""
let closeContext: () => void = () => {}

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ctrl-security-headers-"))
  const app = createAppServer({ root: home, workspace: home, publicDir })
  server = app.server
  closeContext = () => app.ctx.memory.close()
  mediaHome = path.join(app.ctx.agentHome, "media")
  mkdirSync(mediaHome, { recursive: true })
  writeFileSync(path.join(mediaHome, MEDIA_NAME), PNG_1X1)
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

async function get(target: string, method = "GET"): Promise<Response> {
  return await fetch(`${base}${target}`, { method })
}

function assertBaselineHeaders(response: Response, label: string): void {
  for (const [name, value] of Object.entries(SECURITY)) {
    assert.equal(response.headers.get(name), value, `${label} response is missing ${name}: ${value}`)
  }
}

function assertSecurityHeaders(response: Response, label: string): void {
  assertBaselineHeaders(response, label)
  assert.equal(
    response.headers.get("content-security-policy"),
    PAGE_CSP,
    `${label} response is missing content-security-policy: ${PAGE_CSP}`,
  )
}

function assertMediaSecurityHeaders(response: Response, label: string): void {
  assertBaselineHeaders(response, label)
  assert.equal(
    response.headers.get("content-security-policy"),
    MEDIA_CSP,
    `${label} response is missing media content-security-policy: ${MEDIA_CSP}`,
  )
}

function mjsFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...mjsFiles(full))
    else if (entry.name.endsWith(".mjs")) found.push(full)
  }
  return found
}

test("a head response carries the security baseline", async () => {
  const response = await get("/", "HEAD")
  assert.equal(response.status, 200)
  assertSecurityHeaders(response, "head")
})

test("the document response carries the security baseline", async () => {
  const response = await get("/")
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/)
  assertSecurityHeaders(response, "document")
})

test("a static asset response carries the security baseline", async () => {
  const response = await get("/app.js")
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type") ?? "", /^text\/javascript/)
  assertSecurityHeaders(response, "static asset")
})

test("a media response carries the security baseline", async () => {
  const response = await get(`/media/${MEDIA_NAME}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "image/png")
  assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable")
  assertMediaSecurityHeaders(response, "media")
})

test("a missing media response carries the security baseline", async () => {
  const response = await get("/media/20261127T045307Z-aaaaaa.png")
  assert.equal(response.status, 404)
  assertMediaSecurityHeaders(response, "media 404")
})

test("an api response carries the security baseline", async () => {
  const response = await get("/api/agent")
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/)
  assertSecurityHeaders(response, "api")
})

test("an error response keeps the security baseline", async () => {
  const response = await get("/api/no-such-route")
  assert.equal(response.status, 404)
  assertSecurityHeaders(response, "error")
})

test("the mermaid entry is served as javascript so nosniff cannot block it", async () => {
  const response = await get(MERMAID_ENTRY)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8")
  assertSecurityHeaders(response, "mermaid entry")
})

test("every vendored mermaid shard maps to a javascript type", () => {
  const files = mjsFiles(mermaidDir)
  assert.ok(files.length > 100, `expected the mermaid shard set, found ${files.length} files`)
  const wrong = files.filter((file) => contentType(file) !== "text/javascript; charset=utf-8")
  assert.deepEqual(wrong, [], `shards served as a non-javascript type: ${wrong.join(", ")}`)
})
