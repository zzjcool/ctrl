import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { isPublicPath } from "../../src/server/auth.ts"
import {
  PREVIEW_MAX_BYTES,
  PREVIEW_PATH,
  PREVIEW_POLICY,
  previewRoot,
  servePreview,
} from "../../src/server/preview-routes.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

class FakeResponse {
  status = 0
  headers: Record<string, string> = {}
  body = ""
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
    this.body = body === undefined ? "" : String(body)
  }
}

interface Fixture {
  base: string
  root: string
  outside: string
  secret: string
}

function fixture(): Fixture {
  const base = mkdtempSync(path.join(tmpdir(), "ctrl-preview-"))
  const root = path.join(base, "preview")
  mkdirSync(root, { recursive: true })
  const secret = "the-bytes-outside-the-root"
  const outside = path.join(base, "outside.html")
  writeFileSync(outside, secret)
  writeFileSync(path.join(root, "demo.html"), "<h1>demo</h1>")
  mkdirSync(path.join(root, "sub"), { recursive: true })
  writeFileSync(path.join(root, "sub", "deep.htm"), "<h1>deep</h1>")
  return { base, root, outside, secret }
}

async function call(fx: Fixture, requested: string, method = "GET"): Promise<FakeResponse> {
  const response = new FakeResponse()
  await servePreview(response as unknown as ServerResponse, { root: fx.root, requested, method })
  return response
}

function outsideBody(response: FakeResponse): string {
  return response.body
}

const ESCAPES = [
  ["../../etc/passwd", "parent segments"],
  ["/etc/passwd", "an absolute path"],
  ["~/.ctrl/auth-token", "a home path"],
  ["sub/../../agents/scout/memory.db", "a nested escape"],
  ["../auth-token", "a single parent segment"],
  ["../outside.html", "a file that exists outside the root"],
  ["sub/../../outside.html", "a nested path to that file"],
]

test("the preview root is <root>/preview and the route is /api/preview", () => {
  assert.equal(previewRoot({ root: "/tmp/agent-home" }), path.join("/tmp/agent-home", "preview"))
  assert.equal(PREVIEW_PATH, "/api/preview")
})

test("the panel stylesheet is public, so an unpaired device can paint the panel", () => {
  assert.equal(isPublicPath("/preview.css"), true)
})

test("a preview under the root comes back as html with the sandbox policy headers", async () => {
  const fx = fixture()
  try {
    const response = await call(fx, "demo.html")
    assert.equal(response.status, 200)
    assert.equal(response.body, "<h1>demo</h1>")
    assert.equal(response.headers["content-type"], "text/html; charset=utf-8")
    assert.equal(response.headers["cache-control"], "no-store")
    assert.equal(response.headers["content-security-policy"], PREVIEW_POLICY)
    const deep = await call(fx, "sub/deep.htm")
    assert.equal(deep.status, 200, "an .htm under a subdirectory is served too")
    assert.equal(deep.body, "<h1>deep</h1>")
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test("the preview policy is the one html.js already enforces for an embedded frame", () => {
  const source = readFileSync(path.join(repoRoot, "src/web/public/html.js"), "utf8")
  const block = /const HTML_POLICY = \[([\s\S]*?)\]\.join\("; "\)/.exec(source)
  assert.ok(block, "html.js still declares HTML_POLICY as an array joined by a semicolon")
  const parts = [...String(block[1]).matchAll(/"([^"]*)"/g)].map((match) => match[1])
  assert.equal(PREVIEW_POLICY, parts.join("; "))
})

test("a missing file, a missing root and a directory are all 404", async () => {
  const fx = fixture()
  try {
    assert.equal((await call(fx, "absent.html")).status, 404)
    mkdirSync(path.join(fx.root, "folder.html"))
    assert.equal((await call(fx, "folder.html")).status, 404, "a directory is not a file to preview")
    const missingRoot = path.join(fx.base, "nothing", "preview")
    const response = new FakeResponse()
    await servePreview(response as unknown as ServerResponse, { root: missingRoot, requested: "demo.html", method: "GET" })
    assert.equal(response.status, 404)
    assert.equal(existsSync(missingRoot), false, "the route never creates the preview directory")
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test("every escape out of the preview root is refused and reads no byte outside it", async () => {
  const fx = fixture()
  try {
    for (const [requested, why] of ESCAPES) {
      const response = await call(fx, requested)
      assert.ok(
        response.status === 403 || response.status === 404,
        `${requested} (${why}) answered ${response.status}`,
      )
      assert.equal(response.body.includes(fx.secret), false, `${requested} read a file outside the root`)
      assert.equal(response.body.includes("root:"), false, `${requested} read /etc/passwd`)
    }
    const absolute = await call(fx, fx.outside)
    assert.ok(absolute.status === 403 || absolute.status === 404)
    assert.equal(absolute.body.includes(fx.secret), false, "an absolute path outside the root reads nothing")
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test("a symlink inside the root that points outside it is refused", async () => {
  const fx = fixture()
  try {
    symlinkSync(fx.outside, path.join(fx.root, "link.html"))
    const response = await call(fx, "link.html")
    assert.equal(response.status, 403, "realpath resolves the link before the read")
    assert.equal(response.body.includes(fx.secret), false)
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test("a method that is not GET is 405 and never opens a file", async () => {
  const fx = fixture()
  try {
    for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
      const response = await call(fx, "demo.html", method)
      assert.equal(response.status, 405, `${method} is not a preview read`)
      assert.equal(response.body.includes("<h1>demo</h1>"), false)
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test("only .html and .htm are previewable", async () => {
  const fx = fixture()
  try {
    writeFileSync(path.join(fx.root, "notes.txt"), "plain")
    writeFileSync(path.join(fx.root, "app.js"), "alert(1)")
    assert.equal((await call(fx, "notes.txt")).status, 404)
    assert.equal((await call(fx, "app.js")).status, 404)
    assert.equal((await call(fx, "noext")).status, 404)
    assert.equal((await call(fx, "")).status, 403, "an empty path is not a file name")
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test("a file past the size limit is 413 and is not sent", async () => {
  const fx = fixture()
  try {
    writeFileSync(path.join(fx.root, "big.html"), `${"x".repeat(PREVIEW_MAX_BYTES + 1)}`)
    const response = await call(fx, "big.html")
    assert.equal(response.status, 413)
    assert.equal(response.body.includes("xxxx"), false, "the oversized file never reaches the response body")
    writeFileSync(path.join(fx.root, "limit.html"), "<p>ok</p>")
    assert.equal((await call(fx, "limit.html")).status, 200)
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test("a refused read never leaks the outside content through the error body", async () => {
  const fx = fixture()
  try {
    for (const [requested] of ESCAPES) {
      const response = await call(fx, requested)
      assert.equal(outsideBody(response).includes("<h1>"), false, `${requested} answered with a document`)
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})
