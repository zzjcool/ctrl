import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { contentDisposition } from "../../src/server/media-routes.ts"
import { createAppServer } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const publicDir = path.join(repoRoot, "src/web/public")

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const HTML = Buffer.from("<script>alert(1)</script>", "utf8")

const MARKDOWN = Buffer.from("# notes\n\nplain text\n", "utf8")

const IMAGE = "20260101T000000Z-aaaaaa.png"

const MARKDOWN_NAME = "20260101T000000Z-bbbbbb.md"

const BIN_NAME = "20260101T000000Z-eeeeee.bin"

const HTML_NAME = "20260101T000000Z-cccccc.html"

const EXECUTABLE_NAMES = ["20260101T000000Z-dddddd.svg", "20260101T000000Z-ffffff.xml"]

let server: Server
let base = ""
let home = ""
let closeContext: () => void = () => {}

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ctrl-media-headers-"))
  const app = createAppServer({ root: home, workspace: home, publicDir })
  server = app.server
  closeContext = () => app.ctx.memory.close()
  const mediaHome = path.join(app.ctx.agentHome, "media")
  mkdirSync(mediaHome, { recursive: true })
  writeFileSync(path.join(mediaHome, IMAGE), PNG_1X1)
  writeFileSync(path.join(mediaHome, MARKDOWN_NAME), MARKDOWN)
  writeFileSync(path.join(mediaHome, BIN_NAME), HTML)
  writeFileSync(path.join(mediaHome, HTML_NAME), HTML)
  for (const name of EXECUTABLE_NAMES) writeFileSync(path.join(mediaHome, name), HTML)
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

function assertHardened(response: Response, label: string): void {
  assert.equal(response.headers.get("x-content-type-options"), "nosniff", `${label} must be served nosniff`)
  const policy = response.headers.get("content-security-policy") ?? ""
  assert.match(policy, /^default-src 'none'/, `${label} must deny every resource type (got ${policy})`)
  assert.match(policy, /(^|;\s*)sandbox( |$)/, `${label} must sandbox whatever the browser is handed (got ${policy})`)
}

test("every media answer carries nosniff and a sandboxing policy", async () => {
  const replies: Array<[Response, string]> = [
    [await get(`/media/${IMAGE}`), "image"],
    [await get(`/media/${MARKDOWN_NAME}`), "document"],
    [await get(`/media/${BIN_NAME}`), "binary"],
    [await get(`/media/${HTML_NAME}`), "html"],
    [await get("/media/20260101T000000Z-999999.png"), "missing"],
    [await get("/media/..%2Fagent.json"), "traversal"],
    [await get("/media/%E0%A4%A"), "bad encoding"],
    [await get(`/media/${IMAGE}`, "POST"), "refused method"],
  ]
  for (const [response, label] of replies) assertHardened(response, label)
})

test("an image keeps its real type and opens inline", async () => {
  const response = await get(`/media/${IMAGE}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "image/png")
  assert.equal(response.headers.get("content-disposition"), `inline; filename="${IMAGE}"`)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG_1X1)
})

test("a stored document is a plain-text attachment, never executable content", async () => {
  const response = await get(`/media/${MARKDOWN_NAME}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8")
  assert.equal(response.headers.get("content-disposition"), `attachment; filename="${MARKDOWN_NAME}"`)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), MARKDOWN)
})

test("a binary blob holding html is still delivered as a download", async () => {
  const response = await get(`/media/${BIN_NAME}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "application/octet-stream")
  assert.match(response.headers.get("content-disposition") ?? "", /^attachment; filename="20260101T000000Z-eeeeee\.bin"$/)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), HTML)
})

test("a stored html page is a plain-text attachment, never executable content", async () => {
  const response = await get(`/media/${HTML_NAME}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8")
  assert.equal(response.headers.get("content-disposition"), `attachment; filename="${HTML_NAME}"`)
  assertHardened(response, "html")
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), HTML)
})

test("an executable extension on disk is not servable at all", async () => {
  for (const name of EXECUTABLE_NAMES) {
    const response = await get(`/media/${name}`)
    assert.equal(response.status, 404, `${name} must not be served`)
    assert.doesNotMatch(response.headers.get("content-type") ?? "", /html|svg|xml/)
  }
})

test("the media route stays inside its directory", async () => {
  for (const attempt of [
    "/media/..%2Fagent.json",
    "/media/..%2F..%2Fagent.json",
    "/media/%2e%2e%2fagent.json",
    "/media/..%2Fsessions%2Fmain%2Fevents.jsonl",
  ]) {
    const response = await get(attempt)
    assert.ok(response.status === 400 || response.status === 404, `${attempt} returned ${response.status}`)
    const text = await response.text()
    assert.doesNotMatch(text, /"name": "media"/)
    assert.doesNotMatch(text, /session_created/)
  }
})

test("the disposition names the file and picks inline for images only", () => {
  assert.equal(contentDisposition(IMAGE), `inline; filename="${IMAGE}"`)
  assert.equal(contentDisposition(MARKDOWN_NAME), `attachment; filename="${MARKDOWN_NAME}"`)
  assert.equal(contentDisposition(BIN_NAME), `attachment; filename="${BIN_NAME}"`)
  assert.equal(contentDisposition(HTML_NAME), `attachment; filename="${HTML_NAME}"`)
  assert.equal(contentDisposition("/root/.ctrl/agents/main/media/20260101T000000Z-aaaaaa.png"), `inline; filename="${IMAGE}"`)
})

test("a hostile name cannot inject a header line or close the quote", () => {
  const hostile = contentDisposition('20260101T000000Z-aaaaaa"b\r\nx-evil: 1.png')
  assert.equal(hostile.includes("\r"), false, "no carriage return may reach the header")
  assert.equal(hostile.includes("\n"), false, "no line feed may reach the header")
  assert.equal(hostile, 'inline; filename="20260101T000000Z-aaaaaa_b__x-evil__1.png"')
  assert.equal(contentDisposition(""), 'attachment; filename="media"')
})
