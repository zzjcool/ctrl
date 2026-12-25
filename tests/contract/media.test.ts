import assert from "node:assert/strict"
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "media"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const MAX_IMAGE_BYTES = 5 * 1024 * 1024

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
  text: string
  json: any
}

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  agentHome: string
}

let fixture: Fixture

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-media-contract-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-media-contract-work-"))
  const running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    env: { ...process.env, PI_DURABLE_API_KEY: "contract-key", PI_DURABLE_MODEL: "fake-model" },
  })
  fixture = { running, root, workspace, agentHome: path.join(root, "agents", AGENT) }
})

after(async () => {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

function send(
  method: string,
  requestPath: string,
  body?: Buffer,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: fixture.running.port,
        method,
        path: requestPath,
        headers: {
          ...headers,
          ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) as unknown as string }),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const payload = Buffer.concat(chunks)
          const text = payload.toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: payload, text, json })
        })
      },
    )
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function upload(bytes: Buffer, contentType: string): Promise<Reply> {
  return send("POST", "/api/agent/images", bytes, { "content-type": contentType })
}

test("an uploaded screenshot is stored under the agent home and served back byte for byte", async () => {
  const reply = await upload(PNG_1X1, "image/png")
  assert.equal(reply.status, 200, reply.text)
  const saved = reply.json as { id: string; path: string; bytes: number; width: number; height: number }
  assert.equal(saved.bytes, PNG_1X1.byteLength)
  assert.equal(saved.width, 1)
  assert.equal(saved.height, 1)
  assert.equal(path.isAbsolute(saved.path), true)
  assert.equal(path.dirname(saved.path), path.join(fixture.agentHome, "media"))
  assert.match(path.basename(saved.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.png$/)
  assert.equal(path.basename(saved.path, ".png"), saved.id)
  assert.deepEqual(await readFile(saved.path), PNG_1X1)
  assert.equal((await stat(saved.path)).isFile(), true)

  const served = await send("GET", `/media/${encodeURIComponent(path.basename(saved.path))}`)
  assert.equal(served.status, 200, served.text)
  assert.equal(served.headers["content-type"], "image/png")
  assert.equal(served.headers["cache-control"], "public, max-age=31536000, immutable")
  assert.deepEqual(served.body, PNG_1X1)

  const head = await send("HEAD", `/media/${path.basename(saved.path)}`)
  assert.equal(head.status, 200)
  assert.equal(head.body.byteLength, 0)

  const missing = await send("GET", "/media/20240101T000000Z-abcdef.png")
  assert.equal(missing.status, 404, missing.text)
})

test("an uploaded html file is stored as text and served as a safe attachment, not a page", async () => {
  const body = Buffer.from("<!doctype html><script>alert(1)</script>")
  const reply = await send("POST", "/api/agent/files", body, {
    "content-type": "text/html",
    "x-file-name": encodeURIComponent("report.html"),
  })
  assert.equal(reply.status, 200, reply.text)
  const saved = reply.json as { id: string; path: string; bytes: number; kind: string }
  assert.equal(saved.kind, "text")
  assert.equal(saved.bytes, body.byteLength)
  assert.match(path.basename(saved.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.html$/)
  assert.equal(path.basename(saved.path, ".html"), saved.id)
  assert.deepEqual(await readFile(saved.path), body)

  const served = await send("GET", `/media/${encodeURIComponent(path.basename(saved.path))}`)
  assert.equal(served.status, 200, served.text)
  assert.equal(served.headers["content-type"], "text/plain; charset=utf-8")
  assert.match(String(served.headers["content-disposition"]), /^attachment;/)
  assert.equal(served.headers["x-content-type-options"], "nosniff")
  assert.match(String(served.headers["content-security-policy"]), /sandbox/)
  assert.deepEqual(served.body, body)
})

test("an image uploaded through the files endpoint answers its dimensions", async () => {
  const reply = await send("POST", "/api/v1/agent/files", PNG_1X1, {
    "content-type": "application/octet-stream",
    "x-file-name": encodeURIComponent("shot.png"),
  })
  assert.equal(reply.status, 200, reply.text)
  const saved = reply.json as { kind: string; width: number; height: number; path: string }
  assert.equal(saved.kind, "image")
  assert.equal(saved.width, 1)
  assert.equal(saved.height, 1)
  assert.match(path.basename(saved.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.png$/)
})

test("a body that is not png, jpeg or webp is refused before it is written", async () => {
  assert.equal((await upload(Buffer.from("<svg/>"), "text/plain")).status, 415)
  assert.equal((await upload(PNG_1X1, "image/gif")).status, 415)
  assert.equal((await upload(PNG_1X1, "application/octet-stream")).status, 415)
  assert.equal((await send("POST", "/api/agent/images", PNG_1X1)).status, 415)
  assert.equal((await upload(Buffer.alloc(0), "image/png")).status, 400)

  const listing = await stat(path.join(fixture.agentHome, "media"))
  assert.equal(listing.isDirectory(), true, "no refused upload may create a file")

  assert.equal((await send("GET", "/api/agent/images")).status, 405)
})

test("an upload over 5 MB is refused with 413", async () => {
  const reply = await upload(Buffer.alloc(MAX_IMAGE_BYTES + 1, 9), "image/png")
  assert.equal(reply.status, 413, reply.text)
  assert.match(reply.text, /too large/)
})

test("the media route cannot be walked out of its directory", async () => {
  for (const attempt of [
    "/media/..%2Fagent.json",
    "/media/..%2F..%2Fagent.json",
    "/media/%2e%2e%2fagent.json",
    "/media/..%2Fsessions%2Fmain%2Fevents.jsonl",
  ]) {
    const reply = await send("GET", attempt)
    assert.ok(reply.status === 400 || reply.status === 404, `${attempt} returned ${reply.status}`)
    assert.doesNotMatch(reply.text, /"name": "media"/)
    assert.doesNotMatch(reply.text, /session_created/)
  }

  assert.equal((await send("GET", "/media/agent.json")).status, 404)
  assert.equal((await send("GET", "/media/")).status, 404)
  assert.equal((await send("GET", "/media/%E0%A4%A")).status, 400)
})

test("a view_image path under /tmp is served to the timeline, and nothing outside the roots is", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-image-contract-"))
  const shot = path.join(dir, "ctrl-live-shot-2.png")
  await writeFile(shot, PNG_1X1)
  await writeFile(path.join(dir, "notes.txt"), "not a picture")
  try {
    const served = await send("GET", `/api/v1/image?path=${encodeURIComponent(shot)}`)
    assert.equal(served.status, 200, served.text)
    assert.equal(served.headers["content-type"], "image/png")
    assert.equal(served.headers["cache-control"], "no-store")
    assert.deepEqual(served.body, PNG_1X1)

    const stored = await upload(PNG_1X1, "image/png")
    const saved = stored.json as { path: string }
    const under = await send("GET", "/api/image?path=" + encodeURIComponent(saved.path))
    assert.equal(under.status, 200, "an image already inside the agent home is served too")
    assert.deepEqual(under.body, PNG_1X1)

    const text = await send("GET", `/api/v1/image?path=${encodeURIComponent(path.join(dir, "notes.txt"))}`)
    assert.equal(text.status, 404, text.text)
    assert.equal(text.body.includes(Buffer.from("not a picture")), false)

    const outside = await send("GET", `/api/v1/image?path=${encodeURIComponent("/etc/passwd")}`)
    assert.equal(outside.status, 403, outside.text)
    assert.equal(outside.text.includes("root:"), false, "no byte of a file outside the roots is ever sent")

    const traversal = await send("GET", `/api/v1/image?path=${encodeURIComponent(path.join(dir, "..", "..", "etc", "passwd"))}`)
    assert.equal(traversal.status, 403, traversal.text)

    assert.equal((await send("POST", `/api/v1/image?path=${encodeURIComponent(shot)}`)).status, 405)
  } finally {
    await rmTree(dir)
  }
})
