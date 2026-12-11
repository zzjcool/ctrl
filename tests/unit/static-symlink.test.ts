import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { serveStatic } from "../../src/server/http.ts"
import { rmTreeSync } from "../support/scratch.ts"

const roots: string[] = []

const OUTSIDE_PARENT = existsSync("/var/tmp") ? "/var/tmp" : "/dev/shm"

after(() => {
  for (const root of roots) rmTreeSync(root)
})

function workspace(prefix: string, parent: string = tmpdir()): string {
  const root = mkdtempSync(path.join(parent, prefix))
  roots.push(root)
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

function request(pathname: string): IncomingMessage {
  return { method: "GET", url: pathname, headers: {} } as unknown as IncomingMessage
}

async function serve(root: string, pathname: string): Promise<FakeResponse> {
  const response = new FakeResponse()
  await serveStatic(request(pathname), response as unknown as ServerResponse, pathname, root)
  return response
}

test("a file inside the web root is served", async () => {
  const root = workspace("ctrl-static-ok-")
  writeFileSync(path.join(root, "app.js"), "console.log(1)\n", "utf8")
  const response = await serve(root, "/app.js")
  assert.equal(response.status, 200)
  assert.equal(response.body, "console.log(1)\n")
})

test("a file inside the web root still serves through an in-root symlink", async () => {
  const root = workspace("ctrl-static-inner-")
  writeFileSync(path.join(root, "real.js"), "console.log(2)\n", "utf8")
  symlinkSync(path.join(root, "real.js"), path.join(root, "alias.js"))
  const response = await serve(root, "/alias.js")
  assert.equal(response.status, 200)
  assert.equal(response.body, "console.log(2)\n")
})

test("a symlink that escapes the web root is refused", async () => {
  const root = workspace("ctrl-static-escape-")
  const outside = workspace("ctrl-static-outside-", OUTSIDE_PARENT)
  const secret = path.join(outside, "secret.txt")
  writeFileSync(secret, "top-secret\n", "utf8")
  symlinkSync(secret, path.join(root, "leak.txt"))
  const response = await serve(root, "/leak.txt")
  assert.equal(response.status, 403)
  assert.equal(response.body, "forbidden")
  assert.ok(!response.body.includes("top-secret"))
})

test("a symlinked directory that escapes the web root is refused", async () => {
  const root = workspace("ctrl-static-dir-")
  const outside = workspace("ctrl-static-outdir-", OUTSIDE_PARENT)
  writeFileSync(path.join(outside, "secret.txt"), "top-secret\n", "utf8")
  symlinkSync(outside, path.join(root, "docs"))
  const response = await serve(root, "/docs/secret.txt")
  assert.equal(response.status, 403)
  assert.equal(response.body, "forbidden")
})

test("a missing target answers 404 and never 500", async () => {
  const root = workspace("ctrl-static-missing-")
  writeFileSync(path.join(root, "app.js"), "console.log(1)\n", "utf8")
  const dangling = await serve(root, "/nope.js")
  assert.equal(dangling.status, 404)
  assert.equal(dangling.body, "not found")
  symlinkSync(path.join(root, "gone.js"), path.join(root, "broken.js"))
  const broken = await serve(root, "/broken.js")
  assert.equal(broken.status, 404)
  assert.equal(broken.body, "not found")
  const noRoot = path.join(tmpdir(), `ctrl-static-absent-${process.pid}-${Date.now()}`)
  const missingRoot = await serve(noRoot, "/app.js")
  assert.equal(missingRoot.status, 404)
})
