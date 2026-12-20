import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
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
  PREVIEW_SANDBOX,
  PREVIEW_SANDBOX_POLICY,
  handlePreviewRoute,
  previewRoot,
  servePreview,
  servePreviewMeta,
  workspacePreviewRoot,
} from "../../src/server/preview-routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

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

async function callWith(fx: Fixture, requested: string, fallbackRoot: string, method = "GET"): Promise<FakeResponse> {
  const response = new FakeResponse()
  await servePreview(response as unknown as ServerResponse, { root: fx.root, fallbackRoot, requested, method })
  return response
}

async function metaWith(fx: Fixture, requested: string, fallbackRoot: string, method = "GET"): Promise<FakeResponse> {
  const response = new FakeResponse()
  await servePreviewMeta(response as unknown as ServerResponse, { root: fx.root, fallbackRoot, requested, method })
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
    assert.equal(response.headers["content-security-policy"], PREVIEW_SANDBOX_POLICY)
    const deep = await call(fx, "sub/deep.htm")
    assert.equal(deep.status, 200, "an .htm under a subdirectory is served too")
    assert.equal(deep.body, "<h1>deep</h1>")
  } finally {
    rmTreeSync(fx.base)
  }
})

test("leading and trailing whitespace is trimmed once before lookup", async () => {
  const fx = fixture()
  try {
    const direct = await call(fx, "  demo.html  ")
    assert.equal(direct.status, 200)
    assert.equal(direct.body, "<h1>demo</h1>")
    const routed = new FakeResponse()
    await handlePreviewRoute(
      routed as unknown as ServerResponse,
      new URL("http://localhost/api/preview?path=%20demo.html%20"),
      "GET",
      { root: fx.base } as Parameters<typeof handlePreviewRoute>[3],
    )
    assert.equal(routed.status, 200)
    assert.equal(routed.body, "<h1>demo</h1>")
  } finally {
    rmTreeSync(fx.base)
  }
})

test("the preview policy is the one html.js already enforces for an embedded frame", () => {
  const source = readFileSync(path.join(repoRoot, "src/web/public/html.js"), "utf8")
  const block = /const HTML_POLICY = \[([\s\S]*?)\]\.join\("; "\)/.exec(source)
  assert.ok(block, "html.js still declares HTML_POLICY as an array joined by a semicolon")
  const parts = [...String(block[1]).matchAll(/"([^"]*)"/g)].map((match) => match[1])
  assert.equal(PREVIEW_POLICY, parts.join("; "))
})

test("the served page is an opaque origin, so it reads no token and calls no api", async () => {
  const fx = fixture()
  try {
    const response = await call(fx, "demo.html")
    const header = response.headers["content-security-policy"]
    assert.equal(PREVIEW_SANDBOX, "sandbox allow-scripts")
    assert.equal(header, PREVIEW_SANDBOX_POLICY)
    assert.equal(header.startsWith("sandbox allow-scripts; "), true, "the sandbox leads the policy it wraps")
    assert.equal(header.slice(PREVIEW_SANDBOX.length + 2), PREVIEW_POLICY, "and the frame's own policy still rides behind it")
    for (const token of [
      "allow-same-origin",
      "allow-top-navigation",
      "allow-top-navigation-by-user-activation",
      "allow-popups",
      "allow-modals",
      "allow-forms",
      "allow-downloads",
      "allow-storage-access-by-user-activation",
    ]) {
      assert.equal(header.includes(token), false, `${token} would hand the agent's html a ctrl capability`)
    }
    assert.equal(header.includes("connect-src 'none'"), true, "the page may not reach /api on its own either")
    const escape = await call(fx, "../outside.html")
    assert.equal(escape.headers["content-security-policy"], undefined, "a refusal carries no document at all")
  } finally {
    rmTreeSync(fx.base)
  }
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
    rmTreeSync(fx.base)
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
    rmTreeSync(fx.base)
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
    rmTreeSync(fx.base)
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
    rmTreeSync(fx.base)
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
    rmTreeSync(fx.base)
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
    rmTreeSync(fx.base)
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
    rmTreeSync(fx.base)
  }
})

test("the workspace preview root is <workspace>/.previews and a missing primary file falls back to it", async () => {
  assert.equal(workspacePreviewRoot({ workspace: "/tmp/workspace" }), path.join("/tmp/workspace", ".previews"))
  const fx = fixture()
  try {
    const workspace = path.join(fx.base, "workspace")
    const fallback = workspacePreviewRoot({ workspace })
    mkdirSync(fallback, { recursive: true })
    writeFileSync(path.join(fallback, "probe.html"), "<h1>probe</h1>")
    const response = await callWith(fx, "probe.html", fallback)
    assert.equal(response.status, 200)
    assert.equal(response.body, "<h1>probe</h1>")
    assert.equal(response.headers["content-security-policy"], PREVIEW_SANDBOX_POLICY)
    const meta = await metaWith(fx, "probe.html", fallback)
    assert.equal(meta.status, 200)
    assert.deepEqual(JSON.parse(meta.body), { exists: true, bytes: "<h1>probe</h1>".length })
    const missing = await metaWith(fx, "absent.html", fallback)
    assert.equal(missing.status, 200)
    assert.deepEqual(JSON.parse(missing.body), { exists: false })
    const escape = await callWith(fx, "../outside.html", fallback)
    assert.ok(escape.status === 403 || escape.status === 404)
    assert.equal(escape.body.includes(fx.secret), false)
    symlinkSync(fx.outside, path.join(fallback, "link.html"))
    const linked = await callWith(fx, "link.html", fallback)
    assert.equal(linked.status, 403, "a symlink under the workspace fallback is refused too")
    assert.equal(linked.body.includes(fx.secret), false)
  } finally {
    rmTreeSync(fx.base)
  }
})

test("the preview route resolves the workspace .previews folder through ctx.workspace", async () => {
  const fx = fixture()
  try {
    const workspace = path.join(fx.base, "workspace")
    mkdirSync(path.join(workspace, ".previews"), { recursive: true })
    writeFileSync(path.join(workspace, ".previews", "report.html"), "<h1>report</h1>")
    const routed = new FakeResponse()
    await handlePreviewRoute(
      routed as unknown as ServerResponse,
      new URL("http://localhost/api/preview?path=report.html&meta=1"),
      "GET",
      { root: fx.base, workspace } as Parameters<typeof handlePreviewRoute>[3],
    )
    assert.equal(routed.status, 200)
    assert.deepEqual(JSON.parse(routed.body), { exists: true, bytes: "<h1>report</h1>".length })
    const served = new FakeResponse()
    await handlePreviewRoute(
      served as unknown as ServerResponse,
      new URL("http://localhost/api/preview?path=report.html"),
      "GET",
      { root: fx.base, workspace } as Parameters<typeof handlePreviewRoute>[3],
    )
    assert.equal(served.status, 200)
    assert.equal(served.body, "<h1>report</h1>")
    const refused = new FakeResponse()
    await handlePreviewRoute(
      refused as unknown as ServerResponse,
      new URL("http://localhost/api/preview?path=..%2Foutside.html&meta=1"),
      "GET",
      { root: fx.base, workspace } as Parameters<typeof handlePreviewRoute>[3],
    )
    assert.equal(refused.status, 403)
    assert.equal(refused.body.includes(fx.secret), false)
    const post = new FakeResponse()
    await handlePreviewRoute(
      post as unknown as ServerResponse,
      new URL("http://localhost/api/preview?path=report.html&meta=1"),
      "POST",
      { root: fx.base, workspace } as Parameters<typeof handlePreviewRoute>[3],
    )
    assert.equal(post.status, 405)
  } finally {
    rmTreeSync(fx.base)
  }
})
