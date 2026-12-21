import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "attach-preview"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
  text: string
  json: any
}

let running: RunningServer
let root: string
let workspace: string
let agentHome: string

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-attach-preview-contract-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-attach-preview-contract-work-"))
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "contract-key", PI_DURABLE_MODEL: "fake-model" },
  })
  agentHome = path.join(root, "agents", AGENT)
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

function send(method: string, requestPath: string, body?: Buffer, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: running.port,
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

async function upload(name: string, body: Buffer): Promise<{ name: string; path: string }> {
  const reply = await send("POST", "/api/v1/agent/files", body, {
    "content-type": "application/octet-stream",
    "x-file-name": encodeURIComponent(name),
  })
  assert.equal(reply.status, 200, reply.text)
  const saved = reply.json as { path: string }
  return { name: path.basename(saved.path), path: saved.path }
}

test("a stored text attachment previews with escaped plain text headers through the preview route", async () => {
  const bytes = Buffer.from("# note\n<b>literal</b>\n")
  const file = await upload("notes.md", bytes)
  const reply = await send("GET", `/api/v1/preview?attachment=${encodeURIComponent(file.name)}`)
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.headers["content-type"], "text/plain; charset=utf-8")
  assert.equal(reply.headers["x-content-type-options"], "nosniff")
  assert.equal(reply.headers["cache-control"], "no-store")
  assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/)
  assert.match(String(reply.headers["content-security-policy"]), /sandbox/)
  assert.deepEqual(reply.body, bytes)
})

test("a stored html attachment previews only under the sandbox policy and keeps its source", async () => {
  const bytes = Buffer.from("<!doctype html><h1>report</h1><script>parent.__leak = 1</script>")
  const file = await upload("report.html", bytes)
  const reply = await send("GET", `/api/v1/preview?attachment=${encodeURIComponent(file.name)}`)
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.headers["content-type"], "text/html; charset=utf-8")
  assert.equal(reply.headers["x-content-type-options"], "nosniff")
  const policy = String(reply.headers["content-security-policy"])
  assert.match(policy, /sandbox allow-scripts/)
  assert.match(policy, /default-src 'none'/)
  assert.match(policy, /connect-src 'none'/)
  assert.deepEqual(reply.body, bytes)
})

test("a stored pdf attachment previews inline while zip and unknown names never preview", async () => {
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n")
  const pdfFile = await upload("paper.pdf", pdf)
  const served = await send("GET", `/api/v1/preview?attachment=${encodeURIComponent(pdfFile.name)}`)
  assert.equal(served.status, 200, served.text)
  assert.equal(served.headers["content-type"], "application/pdf")
  assert.match(String(served.headers["content-disposition"]), /^inline; filename="/)
  assert.match(String(served.headers["content-security-policy"]), /sandbox/)
  assert.deepEqual(served.body, pdf)

  const zipFile = await upload("bundle.zip", Buffer.from("PK\x03\x04"))
  const zip = await send("GET", `/api/v1/preview?attachment=${encodeURIComponent(zipFile.name)}`)
  assert.equal(zip.status, 404)

  const missing = await send("GET", "/api/v1/preview?attachment=20240101T000000Z-abcdef.txt")
  assert.equal(missing.status, 404)
  assert.equal((await send("POST", `/api/v1/preview?attachment=${encodeURIComponent(pdfFile.name)}`)).status, 405)
})

test("the attachment preview route refuses traversal, absolute names and non-media paths", async () => {
  await writeFile(path.join(agentHome, "agent.json"), "{\"name\":\"secret\"}")
  for (const attempt of [
    "..%2Fagent.json",
    "..%2F..%2Fagent.json",
    "%2e%2e%2fagent.json",
    "%2Fetc%2Fpasswd",
    "agent.json",
    "..",
    "",
  ]) {
    const reply = await send("GET", `/api/v1/preview?attachment=${attempt}`)
    assert.ok(reply.status >= 400 && reply.status < 500, `${attempt} returned ${reply.status}`)
    assert.doesNotMatch(reply.text, /secret/, `${attempt} never reads outside the media directory`)
  }
})
