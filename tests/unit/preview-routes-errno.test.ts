import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { serveMedia } from "../../src/server/media-routes.ts"
import { errnoStatus, handlePreviewRoute, sendErrno, servePreview, statusWord } from "../../src/server/preview-routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

class FakeResponse extends Writable {
  status = 0
  headers: Record<string, string> = {}
  headersSent = false
  chunks: Buffer[] = []

  get body(): string {
    return Buffer.concat(this.chunks).toString("utf8")
  }

  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    callback()
  }

  writeHead(status: number, headers?: Record<string, string | number>): this {
    this.status = status
    this.headersSent = true
    for (const [name, value] of Object.entries(headers ?? {})) this.headers[name.toLowerCase()] = String(value)
    return this
  }

  setHeader(name: string, value: string | number): void {
    this.headers[name.toLowerCase()] = String(value)
  }

  end(chunk?: string | Buffer | (() => void), encoding?: BufferEncoding | (() => void), callback?: () => void): this {
    let data: string | Buffer | undefined
    let done: (() => void) | undefined
    if (typeof chunk === "function") done = chunk
    else if (chunk !== undefined) {
      data = chunk
      done = typeof encoding === "function" ? encoding : callback
    } else if (typeof encoding === "function") done = encoding
    else done = callback
    if (data !== undefined) this.chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
    super.end(done)
    return this
  }
}

function errno(code: string): Error {
  return Object.assign(new Error(`${code}: simulated`), { code })
}

interface Fixture {
  base: string
  root: string
}

function fixture(): Fixture {
  const base = mkdtempSync(path.join(tmpdir(), "ctrl-preview-errno-"))
  const root = path.join(base, "preview")
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, "demo.html"), "<h1>demo</h1>")
  return { base, root }
}

async function call(fx: Fixture, requested: string, method = "GET"): Promise<FakeResponse> {
  const response = new FakeResponse()
  await servePreview(response as unknown as ServerResponse, { root: fx.root, requested, method })
  return response
}

function request(method: string): IncomingMessage {
  return Object.assign(Readable.from([]), { method, headers: {}, socket: {} }) as unknown as IncomingMessage
}

function mediaHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-media-errno-"))
  mkdirSync(path.join(home, "media"), { recursive: true })
  return home
}

async function fetchMedia(home: string, pathname: string): Promise<FakeResponse> {
  const response = new FakeResponse()
  await serveMedia(request("GET"), response as unknown as ServerResponse, pathname, home)
  return response
}

const NAME = "20240304T050607Z-abcdef.md"

test("the errno table separates absence, permission, a loop and a file used as a directory", () => {
  assert.equal(errnoStatus(errno("ENOENT")), 404, "a path that does not exist is still not found")
  assert.equal(errnoStatus(errno("EACCES")), 403, "a permission problem is not a missing file")
  assert.equal(errnoStatus(errno("EPERM")), 403, "EPERM is the same refusal as EACCES")
  assert.equal(errnoStatus(errno("ELOOP")), 400, "a symlink loop is a bad path, not a missing file")
  assert.equal(errnoStatus(errno("ENOTDIR")), 400, "a file used as a directory segment is a bad path")
  assert.equal(errnoStatus(errno("ENAMETOOLONG")), 400, "an overlong path is a bad path, not a server problem")
  assert.equal(errnoStatus(errno("EINVAL")), 400, "an invalid path argument is a bad path")
  assert.equal(errnoStatus(errno("ERR_INVALID_ARG_VALUE")), 400, "Node's path validation error is a bad path")
  assert.equal(errnoStatus(errno("EIO")), 500, "an unexplained errno is a server problem")
  assert.equal(errnoStatus(new Error("boom")), 500, "an error without a code is a server problem")
  assert.equal(errnoStatus(undefined), 500)
  assert.equal(errnoStatus(null), 500)
})

test("each errno answers with its own status and a word that never says not found for a refusal", () => {
  const cases: [string, number, string][] = [
    ["ENOENT", 404, "not found"],
    ["EACCES", 403, "forbidden"],
    ["EPERM", 403, "forbidden"],
    ["ELOOP", 400, "bad path"],
    ["ENOTDIR", 400, "bad path"],
    ["ENAMETOOLONG", 400, "bad path"],
    ["EINVAL", 400, "bad path"],
    ["ERR_INVALID_ARG_VALUE", 400, "bad path"],
    ["EIO", 500, "server error"],
  ]
  for (const [code, status, word] of cases) {
    const response = new FakeResponse()
    sendErrno(response as unknown as ServerResponse, errno(code))
    assert.equal(response.status, status, `${code} answered ${response.status}`)
    assert.equal(response.body, word, `${code} body`)
  }
  assert.equal(statusWord(403).includes("not found"), false, "403 never reads as a missing file")
})

test("every filesystem catch in both routes hands the error to the errno table", () => {
  for (const [file, expected] of [
    ["src/server/preview-routes.ts", 4],
    ["src/server/media-routes.ts", 2],
  ] as const) {
    const source = readFileSync(path.join(repoRoot, file), "utf8")
    const wired = [...source.matchAll(/catch \(error\) \{\n\s+(?:sendErrno\(response, error\)|const status = errnoStatus\(error\)|return \{ kind: "reject", status: errnoStatus\(error\) \})/g)].length
    assert.equal(wired, expected, `${file} sends ${wired} filesystem catches through the errno table`)
    assert.equal(
      /catch \{\n\s+(previewReject|sendText)\(response, 404/.test(source),
      false,
      `${file} must not answer a fixed 404 from a catch without looking at the errno`,
    )
  }
})

test("a file that is not there is 404 and a missing preview root is 404", async () => {
  const fx = fixture()
  try {
    assert.equal((await call(fx, "absent.html")).status, 404)
    const missingRoot = new FakeResponse()
    await servePreview(missingRoot as unknown as ServerResponse, {
      root: path.join(fx.base, "nothing", "preview"),
      requested: "demo.html",
      method: "GET",
    })
    assert.equal(missingRoot.status, 404)
    assert.equal(missingRoot.body, "not found")
  } finally {
    rmTreeSync(fx.base)
  }
})

test("a NUL byte, an overlong segment or an overlong path is 400 and never 500 or 404", async () => {
  const fx = fixture()
  try {
    const nulResponse = new FakeResponse()
    await handlePreviewRoute(
      nulResponse as unknown as ServerResponse,
      new URL("http://localhost/api/preview?path=a%00.html"),
      "GET",
      { root: fx.base } as Parameters<typeof handlePreviewRoute>[3],
    )
    assert.equal(nulResponse.status, 400, `NUL answered ${nulResponse.status}`)
    assert.equal(nulResponse.body, "bad path")

    const longSegment = await call(fx, `${"a".repeat(300)}.html`)
    assert.equal(longSegment.status, 400, `300-char segment answered ${longSegment.status}`)
    assert.equal(longSegment.body, "bad path")

    const longPath = `${Array.from({ length: 20 }, () => "a".repeat(250)).join("/")}.html`
    assert.ok(longPath.length > 4096)
    const overlong = await call(fx, longPath)
    assert.equal(overlong.status, 400, `overlong path answered ${overlong.status}`)
    assert.equal(overlong.body, "bad path")
  } finally {
    rmTreeSync(fx.base)
  }
})

test("a symlink loop is 400 and never 404", async () => {
  const fx = fixture()
  try {
    symlinkSync("loop.html", path.join(fx.root, "loop.html"))
    const response = await call(fx, "loop.html")
    assert.equal(response.status, 400, `ELOOP answered ${response.status}`)
    assert.equal(response.body, "bad path")
  } finally {
    rmTreeSync(fx.base)
  }
})

test("a path that runs through a file is 400 and never 404", async () => {
  const fx = fixture()
  try {
    writeFileSync(path.join(fx.root, "blocker.html"), "<p>blocker</p>")
    const response = await call(fx, "blocker.html/inner.html")
    assert.equal(response.status, 400, `ENOTDIR answered ${response.status}`)
    assert.equal(response.body, "bad path")
  } finally {
    rmTreeSync(fx.base)
  }
})

test("a file the mode bits deny is 403 where they apply, never 404", async () => {
  const fx = fixture()
  try {
    writeFileSync(path.join(fx.root, "locked.html"), "<h1>locked</h1>")
    chmodSync(path.join(fx.root, "locked.html"), 0o000)
    const response = await call(fx, "locked.html")
    const root = process.getuid?.() === 0
    assert.equal(
      response.status,
      root ? 200 : 403,
      root
        ? "root bypasses the mode bits, so the kernel raises no EACCES here and the mapping is covered by the table test"
        : "mode 000 must answer 403 instead of pretending the file is missing",
    )
  } finally {
    rmTreeSync(fx.base)
  }
})

test("an unsupported extension is still 404 and an escape is still 403", async () => {
  const fx = fixture()
  try {
    writeFileSync(path.join(fx.root, "notes.txt"), "plain")
    assert.equal((await call(fx, "notes.txt")).status, 404, "the extension refusal does not switch to 403")
    assert.equal((await call(fx, "noext")).status, 404)
    assert.equal((await call(fx, "../outside.html")).status, 403, "a parent segment is refused before any stat")
    assert.equal((await call(fx, "/etc/passwd.html")).status, 403, "an absolute path is refused")
    assert.equal((await call(fx, "~/.ctrl/agent.html")).status, 403, "a home path is refused")
    mkdirSync(path.join(fx.root, "folder.html"))
    assert.equal((await call(fx, "folder.html")).status, 404, "a directory is still not a preview")
  } finally {
    rmTreeSync(fx.base)
  }
})

test("the media route answers a missing file 404 and a symlink loop 400", async () => {
  const home = mediaHome()
  try {
    assert.equal((await fetchMedia(home, `/media/${NAME}`)).status, 404, "a name that was never stored is not found")
    symlinkSync(NAME, path.join(home, "media", NAME))
    const loop = await fetchMedia(home, `/media/${NAME}`)
    assert.equal(loop.status, 400, `ELOOP answered ${loop.status}`)
    assert.equal(loop.body, "bad path")
    mkdirSync(path.join(home, "media", "20240304T050607Z-aaaaaa.md"))
    assert.equal((await fetchMedia(home, "/media/20240304T050607Z-aaaaaa.md")).status, 404, "a directory is not served")
  } finally {
    rmTreeSync(home)
  }
})
