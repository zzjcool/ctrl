import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { etagMatches, serveStatic, weakEtag } from "../../src/server/http.ts"
import { rmTree } from "../support/scratch.ts"

const roots: string[] = []

after(async () => {
  for (const root of roots) await rmTree(root)
})

async function publicDir(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-static-"))
  roots.push(root)
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(root, name), body, "utf8")
  return root
}

class FakeResponse extends EventEmitter {
  status = 0

  headers: Record<string, string> = {}

  body = ""

  writableEnded = false

  writeHead(status: number, headers: Record<string, string>): this {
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

function request(pathname: string, headers: Record<string, string> = {}): IncomingMessage {
  return { method: "GET", url: pathname, headers } as unknown as IncomingMessage
}

test("a weak etag is derived from the size and the mtime, never the contents", () => {
  assert.equal(weakEtag(1024, 1_700_000_000_123), `W/"400-${(1_700_000_000_123).toString(16)}"`)
  assert.equal(weakEtag(0, 0), 'W/"0-0"')
  assert.equal(weakEtag(7, 1_700_000_000_123), weakEtag(7, 1_700_000_000_123))
  assert.notEqual(weakEtag(7, 1_700_000_000_123), weakEtag(7, 1_700_000_000_999))
  assert.match(weakEtag(3, 4), /^W\/"[0-9a-f]+-[0-9a-f]+"$/)
})

test("if-none-match matches the weak form, the strong form, a list, and the star", () => {
  const tag = weakEtag(10, 20)
  assert.equal(etagMatches(tag, tag), true)
  assert.equal(etagMatches(tag.slice(2), tag), true, "a strong comparison still matches a weak tag")
  assert.equal(etagMatches(`W/"nothing", ${tag}`, tag), true, "one entry in a list is enough")
  assert.equal(etagMatches("*", tag), true)
  assert.equal(etagMatches('W/"other"', tag), false)
  assert.equal(etagMatches(undefined, tag), false)
  assert.equal(etagMatches("", tag), false)
})

test("a matching if-none-match answers 304 and never reads the file", async () => {
  const root = await publicDir({ "app.js": "console.log(1)\n" })
  const first = new FakeResponse()
  await serveStatic(request("/app.js"), first as unknown as ServerResponse, "/app.js", root)
  assert.equal(first.status, 200)
  const tag = String(first.headers.etag)
  assert.match(tag, /^W\//)

  const second = new FakeResponse()
  await serveStatic(
    request("/app.js", { "if-none-match": tag }),
    second as unknown as ServerResponse,
    "/app.js",
    root,
  )
  assert.equal(second.status, 304, "the second read is a cheap 304")
  assert.equal(second.body, "", "a 304 carries no body")
  assert.equal(second.headers.etag, tag)
  assert.equal(second.headers["cache-control"], "no-cache")
})

test("a changed file never answers 304 to the old tag", async () => {
  const root = await publicDir({ "app.js": "console.log(1)\n" })
  const first = new FakeResponse()
  await serveStatic(request("/app.js"), first as unknown as ServerResponse, "/app.js", root)
  const tag = String(first.headers.etag)
  await writeFile(path.join(root, "app.js"), "console.log(22)\n", "utf8")
  const second = new FakeResponse()
  await serveStatic(
    request("/app.js", { "if-none-match": tag }),
    second as unknown as ServerResponse,
    "/app.js",
    root,
  )
  assert.equal(second.status, 200)
  assert.equal(second.body, "console.log(22)\n")
})
