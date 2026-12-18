import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from "node:zlib"
import { sendJson, sendText, serveStatic } from "../../src/server/http.ts"
import { rmTree } from "../support/scratch.ts"

const roots: string[] = []

const servers: Server[] = []

after(async () => {
  for (const server of servers) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const root of roots) await rmTree(root)
})

async function tempRoot(files: Record<string, string | Buffer>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-compression-"))
  roots.push(root)
  for (const [name, body] of Object.entries(files)) {
    const full = path.join(root, name)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, body)
  }
  return root
}

async function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<number> {
  const server = createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch((error: unknown) => {
      if (!response.headersSent) {
        response.writeHead(500)
        response.end(String(error))
      } else if (!response.writableEnded) {
        response.end()
      }
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}

async function serveRoot(root: string): Promise<number> {
  return await listen(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    await serveStatic(request, response, url.pathname, root)
  })
}

interface RawReply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

function rawRequest(
  port: number,
  target: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: target,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    req.on("error", reject)
    req.end()
  })
}

function headerText(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(",")
  return value ?? ""
}

class FakeResponse extends EventEmitter {
  status = 0

  headers: Record<string, string | number> = {}

  body = ""

  writableEnded = false

  destroyed = false

  writeHead(status: number, headers: Record<string, string | number>): this {
    this.status = status
    this.headers = { ...headers }
    return this
  }

  end(chunk?: string | Uint8Array): this {
    if (chunk !== undefined) this.body = String(chunk)
    this.writableEnded = true
    return this
  }
}

const BIG = "compressible text line 0123456789\n".repeat(200)

const FONT = "w".repeat(4096)

const JPEG = "j".repeat(4096)

test("static text negotiates br over gzip and falls back to identity", async () => {
  const root = await tempRoot({ "big.txt": BIG })
  const port = await serveRoot(root)

  const br = await rawRequest(port, "/big.txt", { headers: { "accept-encoding": "gzip, br" } })
  assert.equal(br.status, 200)
  assert.equal(br.headers["content-encoding"], "br")
  assert.equal(headerText(br.headers["vary"]), "Accept-Encoding")
  assert.equal(Number(br.headers["content-length"]), br.body.byteLength)
  assert.equal(brotliDecompressSync(br.body).toString("utf8"), BIG)

  const gzipReply = await rawRequest(port, "/big.txt", { headers: { "accept-encoding": "gzip" } })
  assert.equal(gzipReply.headers["content-encoding"], "gzip")
  assert.equal(headerText(gzipReply.headers["vary"]), "Accept-Encoding")
  assert.equal(Number(gzipReply.headers["content-length"]), gzipReply.body.byteLength)
  assert.equal(gunzipSync(gzipReply.body).toString("utf8"), BIG)

  const brRefused = await rawRequest(port, "/big.txt", { headers: { "accept-encoding": "br;q=0, gzip" } })
  assert.equal(brRefused.headers["content-encoding"], "gzip")
  assert.equal(gunzipSync(brRefused.body).toString("utf8"), BIG)

  const identity = await rawRequest(port, "/big.txt")
  assert.equal(identity.headers["content-encoding"], undefined)
  assert.equal(headerText(identity.headers["vary"]), "Accept-Encoding")
  assert.equal(identity.body.toString("utf8"), BIG)
})

test("a head request on a compressed asset sends headers without a body", async () => {
  const root = await tempRoot({ "big.txt": BIG })
  const port = await serveRoot(root)
  const head = await rawRequest(port, "/big.txt", {
    method: "HEAD",
    headers: { "accept-encoding": "br" },
  })
  assert.equal(head.status, 200)
  assert.equal(head.headers["content-encoding"], "br")
  assert.equal(head.body.byteLength, 0)
  assert.ok(Number(head.headers["content-length"]) > 0)
})

test("text below the threshold stays identity and text at the threshold compresses", async () => {
  const below = "b".repeat(1023)
  const limit = "a".repeat(1024)
  const root = await tempRoot({ "below.txt": below, "limit.txt": limit })
  const port = await serveRoot(root)

  const belowReply = await rawRequest(port, "/below.txt", { headers: { "accept-encoding": "br, gzip" } })
  assert.equal(belowReply.headers["content-encoding"], undefined)
  assert.equal(belowReply.body.toString("utf8"), below)

  const limitReply = await rawRequest(port, "/limit.txt", { headers: { "accept-encoding": "br, gzip" } })
  assert.equal(limitReply.headers["content-encoding"], "br")
  assert.equal(brotliDecompressSync(limitReply.body).toString("utf8"), limit)
})

test("fonts and images are served without compression", async () => {
  const root = await tempRoot({ "font.woff2": FONT, "photo.jpg": JPEG })
  const port = await serveRoot(root)
  for (const target of ["/font.woff2", "/photo.jpg"]) {
    const reply = await rawRequest(port, target, { headers: { "accept-encoding": "br, gzip" } })
    assert.equal(reply.status, 200)
    assert.equal(reply.headers["content-encoding"], undefined, target)
    assert.ok(reply.body.byteLength > 1024)
  }
})

test("sendJson and sendText negotiate compression and omit HEAD bodies", async () => {
  const payload = { data: "json payload ".repeat(500) }
  const textBody = "text body ".repeat(500)
  const port = await listen((request, response) => {
    if (request.url === "/small") sendJson(response, 200, { ok: true })
    else if (request.url === "/text") sendText(response, 200, textBody)
    else sendJson(response, 200, payload)
  })

  const br = await rawRequest(port, "/json", { headers: { "accept-encoding": "gzip, br" } })
  assert.equal(br.status, 200)
  assert.equal(br.headers["content-encoding"], "br")
  assert.equal(headerText(br.headers["vary"]), "Accept-Encoding")
  assert.equal(Number(br.headers["content-length"]), br.body.byteLength)
  assert.deepEqual(JSON.parse(brotliDecompressSync(br.body).toString("utf8")), payload)

  const gzipReply = await rawRequest(port, "/json", { headers: { "accept-encoding": "gzip" } })
  assert.equal(gzipReply.headers["content-encoding"], "gzip")
  assert.deepEqual(JSON.parse(gunzipSync(gzipReply.body).toString("utf8")), payload)

  const identity = await rawRequest(port, "/json")
  assert.equal(identity.headers["content-encoding"], undefined)
  assert.deepEqual(JSON.parse(identity.body.toString("utf8")), payload)

  const small = await rawRequest(port, "/small", { headers: { "accept-encoding": "br" } })
  assert.equal(small.headers["content-encoding"], undefined)
  assert.deepEqual(JSON.parse(small.body.toString("utf8")), { ok: true })

  const text = await rawRequest(port, "/text", { headers: { "accept-encoding": "gzip" } })
  assert.equal(text.headers["content-encoding"], "gzip")
  assert.equal(gunzipSync(text.body).toString("utf8"), textBody)

  const head = await rawRequest(port, "/json", {
    method: "HEAD",
    headers: { "accept-encoding": "br" },
  })
  assert.equal(head.status, 200)
  assert.equal(head.body.byteLength, 0)
})

test("sendJson and sendText finish small responses synchronously and skip closed responses", () => {
  const json = new FakeResponse()
  sendJson(json as unknown as ServerResponse, 200, { ok: true })
  assert.equal(json.status, 200)
  assert.equal(json.writableEnded, true)
  assert.equal(json.headers["content-length"], Buffer.byteLength('{"ok":true}'))
  assert.equal(json.body, '{"ok":true}')

  const text = new FakeResponse()
  sendText(text as unknown as ServerResponse, 201, "hello")
  assert.equal(text.status, 201)
  assert.equal(text.writableEnded, true)
  assert.equal(text.body, "hello")

  const ended = new FakeResponse()
  ended.writableEnded = true
  sendJson(ended as unknown as ServerResponse, 200, { ignored: true })
  assert.equal(ended.status, 0)

  const destroyed = new FakeResponse()
  destroyed.destroyed = true
  sendText(destroyed as unknown as ServerResponse, 200, "ignored")
  assert.equal(destroyed.status, 0)
})

test("the static compression cache does not return old content after the file changes", async () => {
  const first = "A".repeat(3000)
  const second = "B".repeat(3000)
  const root = await tempRoot({ "cache.txt": first })
  const port = await serveRoot(root)

  const before = await rawRequest(port, "/cache.txt", { headers: { "accept-encoding": "br" } })
  assert.equal(before.headers["content-encoding"], "br")
  assert.equal(brotliDecompressSync(before.body).toString("utf8"), first)

  const file = path.join(root, "cache.txt")
  await writeFile(file, second, "utf8")
  const future = new Date(Date.now() + 5000)
  await utimes(file, future, future)

  const afterChange = await rawRequest(port, "/cache.txt", { headers: { "accept-encoding": "br" } })
  assert.equal(afterChange.headers["content-encoding"], "br")
  assert.equal(brotliDecompressSync(afterChange.body).toString("utf8"), second)
})

test("precompressed sibling files win when the client accepts them", async () => {
  const original = "original ".repeat(400)
  const markerBr = "marker-brotli ".repeat(50)
  const markerGzip = "marker-gzip ".repeat(50)
  const root = await tempRoot({
    "pre.txt": original,
    "pre.txt.br": brotliCompressSync(Buffer.from(markerBr)),
    "pre.txt.gz": gzipSync(Buffer.from(markerGzip)),
    "gzonly.txt": original,
    "gzonly.txt.gz": gzipSync(Buffer.from(markerGzip)),
    "smallpre.txt": "tiny",
    "smallpre.txt.br": brotliCompressSync(Buffer.from(markerBr)),
  })
  const port = await serveRoot(root)

  const br = await rawRequest(port, "/pre.txt", { headers: { "accept-encoding": "gzip, br" } })
  assert.equal(br.headers["content-encoding"], "br")
  assert.equal(brotliDecompressSync(br.body).toString("utf8"), markerBr)
  assert.equal(Number(br.headers["content-length"]), br.body.byteLength)
  assert.equal(headerText(br.headers["vary"]), "Accept-Encoding")

  const gzipReply = await rawRequest(port, "/pre.txt", { headers: { "accept-encoding": "gzip" } })
  assert.equal(gzipReply.headers["content-encoding"], "gzip")
  assert.equal(gunzipSync(gzipReply.body).toString("utf8"), markerGzip)

  const gzOnly = await rawRequest(port, "/gzonly.txt", { headers: { "accept-encoding": "br, gzip" } })
  assert.equal(gzOnly.headers["content-encoding"], "gzip")
  assert.equal(gunzipSync(gzOnly.body).toString("utf8"), markerGzip)

  const smallPre = await rawRequest(port, "/smallpre.txt", { headers: { "accept-encoding": "br" } })
  assert.equal(smallPre.headers["content-encoding"], "br")
  assert.equal(brotliDecompressSync(smallPre.body).toString("utf8"), markerBr)
})

test("a directory named like a precompressed sibling is ignored", async () => {
  const original = "original-body ".repeat(200)
  const root = await tempRoot({ "dir.txt": original })
  await mkdir(path.join(root, "dir.txt.br"))
  const port = await serveRoot(root)

  const reply = await rawRequest(port, "/dir.txt", { headers: { "accept-encoding": "br" } })
  assert.equal(reply.status, 200)
  assert.equal(reply.headers["content-encoding"], "br")
  assert.equal(brotliDecompressSync(reply.body).toString("utf8"), original)
})
