import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { serveStatic, staticErrnoStatus, staticStatusWord } from "../../src/server/http.ts"

class FakeResponse extends EventEmitter {
  status = 0

  body = ""

  writableEnded = false

  writeHead(status: number): this {
    this.status = status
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

function workspace(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-static-errno-"))
}

test("the static errno table separates missing, denied, bad path and unknown", () => {
  assert.equal(staticErrnoStatus({ code: "ENOENT" }), 404)
  assert.equal(staticErrnoStatus({ code: "EACCES" }), 403)
  assert.equal(staticErrnoStatus({ code: "EPERM" }), 403)
  assert.equal(staticErrnoStatus({ code: "ELOOP" }), 400)
  assert.equal(staticErrnoStatus({ code: "ENOTDIR" }), 400)
  assert.equal(staticErrnoStatus({ code: "EIO" }), 500)
  assert.equal(staticErrnoStatus(new Error("no code")), 500)
  assert.equal(staticErrnoStatus(undefined), 500)
  assert.equal(staticStatusWord(400), "bad path")
  assert.equal(staticStatusWord(403), "forbidden")
  assert.equal(staticStatusWord(404), "not found")
  assert.equal(staticStatusWord(500), "server error")
  assert.equal(staticStatusWord(418), "request failed")
})

test("a symlink loop answers 400 instead of pretending the file is missing", async () => {
  const root = workspace()
  try {
    symlinkSync(path.join(root, "loop-b.js"), path.join(root, "loop-a.js"))
    symlinkSync(path.join(root, "loop-a.js"), path.join(root, "loop-b.js"))
    const response = await serve(root, "/loop-a.js")
    assert.equal(response.status, 400)
    assert.equal(response.body, "bad path")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a path component that is a file answers 400 instead of 404", async () => {
  const root = workspace()
  try {
    writeFileSync(path.join(root, "app.js"), "console.log(1)\n", "utf8")
    const response = await serve(root, "/app.js/below.js")
    assert.equal(response.status, 400)
    assert.equal(response.body, "bad path")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a genuinely missing file is still 404 not found", async () => {
  const root = workspace()
  try {
    const response = await serve(root, "/nope.js")
    assert.equal(response.status, 404)
    assert.equal(response.body, "not found")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an escaping symlink is still 403 and never leaks the target", async () => {
  const root = workspace()
  const outside = workspace()
  try {
    const secret = path.join(outside, "secret.txt")
    writeFileSync(secret, "top-secret\n", "utf8")
    symlinkSync(secret, path.join(root, "leak.txt"))
    const response = await serve(root, "/leak.txt")
    assert.equal(response.status, 403)
    assert.equal(response.body, "forbidden")
    assert.ok(!response.body.includes("top-secret"))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
