import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer, request as httpRequest } from "node:http"
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { brotliDecompressSync } from "node:zlib"
import { sendJson } from "../../src/server/http.ts"

interface Reply {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  text: string
}

interface Listener {
  port: number
  close(): Promise<void>
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>): Promise<Listener> {
  const server: Server = createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch((error: unknown) => {
      if (!response.headersSent) {
        response.writeHead(500)
        response.end(String(error))
      } else if (!response.writableEnded) {
        response.end()
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function request(
  port: number,
  target: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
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
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const body = Buffer.concat(chunks)
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body,
            text: body.toString("utf8"),
          })
        })
      },
    )
    req.on("error", reject)
    req.end(options.body)
  })
}

function hashEtag(body: string | Buffer): string {
  return `W/"${createHash("sha1").update(body).digest("base64url")}"`
}

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(",") : value ?? ""
}

test("GET 200 JSON carries a content hash weak etag, keeps no-store, and matches the body bytes", async () => {
  const payload = { hello: "world", count: 42, nested: [true, null, "x"] }
  const server = await listen((_request, response) => sendJson(response, 200, payload))
  try {
    const reply = await request(server.port, "/json")
    assert.equal(reply.status, 200)
    assert.deepEqual(JSON.parse(reply.text), payload)
    assert.equal(reply.headers.etag, hashEtag(reply.body))
    assert.match(String(reply.headers.etag), /^W\/"[A-Za-z0-9_-]{27}"$/)
    assert.equal(reply.headers["cache-control"], "no-store")
    assert.equal(reply.headers["content-type"], "application/json; charset=utf-8")
    assert.equal(headerText(reply.headers.vary), "Accept-Encoding")
  } finally {
    await server.close()
  }
})

test("GET 304 has an empty body and keeps etag, cache-control and vary", async () => {
  const server = await listen((_request, response) => sendJson(response, 200, { ready: true, items: [1, 2, 3] }))
  try {
    const first = await request(server.port, "/json")
    assert.equal(first.status, 200)
    const tag = String(first.headers.etag)
    const cached = await request(server.port, "/json", { headers: { "if-none-match": tag } })
    assert.equal(cached.status, 304)
    assert.equal(cached.body.byteLength, 0)
    assert.equal(cached.text, "")
    assert.equal(cached.headers.etag, tag)
    assert.equal(cached.headers["cache-control"], "no-store")
    assert.equal(headerText(cached.headers.vary), "Accept-Encoding")
  } finally {
    await server.close()
  }
})

test("mutating the same object changes the body and the etag instead of serving a stale cache", async () => {
  const shared = { value: "first", nested: { count: 1 } }
  const server = await listen((incoming, response) => {
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1")
    if (url.searchParams.get("mutate") === "1") {
      shared.value = "second"
      shared.nested.count = 2
    }
    sendJson(response, 200, shared)
  })
  try {
    const first = await request(server.port, "/mutable")
    assert.equal(first.status, 200)
    assert.deepEqual(JSON.parse(first.text), { value: "first", nested: { count: 1 } })
    const tag = String(first.headers.etag)
    const again = await request(server.port, "/mutable")
    assert.equal(again.headers.etag, tag)
    const changed = await request(server.port, "/mutable?mutate=1")
    assert.equal(changed.status, 200)
    assert.deepEqual(JSON.parse(changed.text), { value: "second", nested: { count: 2 } })
    assert.notEqual(changed.headers.etag, tag)
    assert.equal(changed.headers.etag, hashEtag(changed.body))
    const stale = await request(server.port, "/mutable?if-none-match", { headers: { "if-none-match": tag } })
    assert.equal(stale.status, 200)
    assert.deepEqual(JSON.parse(stale.text), { value: "second", nested: { count: 2 } })
    const fresh = await request(server.port, "/mutable", { headers: { "if-none-match": String(changed.headers.etag) } })
    assert.equal(fresh.status, 304)
    assert.equal(fresh.body.byteLength, 0)
  } finally {
    await server.close()
  }
})

test("weak etag matching accepts weak, strong, list and star forms and rejects other tags", async () => {
  const server = await listen((_request, response) => sendJson(response, 200, { ok: true, marker: "stable" }))
  try {
    const first = await request(server.port, "/weak")
    const tag = String(first.headers.etag)
    const bare = tag.slice(2)
    for (const header of [tag, bare, `W/"other", ${tag}`, `"other", ${bare}`, `  ${tag}  `, "*"]) {
      const reply = await request(server.port, "/weak", { headers: { "if-none-match": header } })
      assert.equal(reply.status, 304, header)
      assert.equal(reply.body.byteLength, 0, header)
      assert.equal(reply.headers.etag, tag, header)
    }
    for (const header of ['W/"other"', '"other"', "W/\"\"", ""]) {
      const reply = await request(server.port, "/weak", { headers: { "if-none-match": header } })
      assert.equal(reply.status, 200, header)
      assert.deepEqual(JSON.parse(reply.text), { ok: true, marker: "stable" }, header)
    }
  } finally {
    await server.close()
  }
})

test("HEAD answers 200 with headers and no body, and 304 when the tag matches", async () => {
  const payload = { probe: "head", list: [1, 2, 3] }
  const server = await listen((_request, response) => sendJson(response, 200, payload))
  try {
    const expectedBody = JSON.stringify(payload)
    const head = await request(server.port, "/head", { method: "HEAD" })
    assert.equal(head.status, 200)
    assert.equal(head.body.byteLength, 0)
    assert.equal(head.headers.etag, hashEtag(expectedBody))
    assert.equal(head.headers["cache-control"], "no-store")
    assert.equal(headerText(head.headers.vary), "Accept-Encoding")
    assert.equal(Number(head.headers["content-length"]), Buffer.byteLength(expectedBody))
    const cached = await request(server.port, "/head", {
      method: "HEAD",
      headers: { "if-none-match": String(head.headers.etag) },
    })
    assert.equal(cached.status, 304)
    assert.equal(cached.body.byteLength, 0)
    assert.equal(cached.headers.etag, head.headers.etag)
    assert.equal(cached.headers["cache-control"], "no-store")
    assert.equal(headerText(cached.headers.vary), "Accept-Encoding")
  } finally {
    await server.close()
  }
})

test("POST, PUT, PATCH and DELETE never turn a matching if-none-match into 304", async () => {
  const server = await listen((incoming, response) => {
    const method = incoming.method ?? "GET"
    sendJson(response, 200, { method, ok: true })
  })
  try {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const body = JSON.stringify({ method, ok: true })
      const tag = hashEtag(body)
      const reply = await request(server.port, "/method", {
        method,
        headers: { "if-none-match": tag },
      })
      assert.equal(reply.status, 200, method)
      assert.deepEqual(JSON.parse(reply.text), { method, ok: true }, method)
      assert.equal(reply.headers.etag, undefined, method)
    }
    const getReply = await request(server.port, "/method")
    const getTag = String(getReply.headers.etag)
    const getCached = await request(server.port, "/method", { headers: { "if-none-match": getTag } })
    assert.equal(getCached.status, 304)
  } finally {
    await server.close()
  }
})

test("concurrent requests for different users keep distinct etags and do not leak bodies or 304s", async () => {
  const users = ["alice", "bob", "carol", "dave", "erin", "frank"]
  const payloadFor = (user: string) => ({ user, secret: `token-${user}`, text: `${user}:`.repeat(600) })
  const server = await listen((incoming, response) => {
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1")
    const user = url.searchParams.get("user") ?? "anonymous"
    sendJson(response, 200, payloadFor(user))
  })
  try {
    const firstWave = await Promise.all(
      users.flatMap((user) => [0, 1, 2].map(() => request(server.port, `/tenant?user=${user}`).then((reply) => ({ user, reply })))),
    )
    const tags = new Map<string, string>()
    for (const { user, reply } of firstWave) {
      assert.equal(reply.status, 200, user)
      assert.deepEqual(JSON.parse(reply.text), payloadFor(user), user)
      assert.equal(reply.headers.etag, hashEtag(reply.body), user)
      const existing = tags.get(user)
      if (existing === undefined) tags.set(user, String(reply.headers.etag))
      else assert.equal(reply.headers.etag, existing, user)
    }
    assert.equal(new Set(tags.values()).size, users.length)
    const secondWave = await Promise.all(
      users.map(async (user, index) => {
        const other = users[(index + 1) % users.length] ?? user
        const own = tags.get(user) ?? ""
        const foreign = tags.get(other) ?? ""
        const matched = await request(server.port, `/tenant?user=${user}`, {
          headers: { "if-none-match": own, "accept-encoding": "br" },
        })
        const mismatched = await request(server.port, `/tenant?user=${user}`, {
          headers: { "if-none-match": foreign, "accept-encoding": "br" },
        })
        return { user, matched, mismatched }
      }),
    )
    for (const { user, matched, mismatched } of secondWave) {
      assert.equal(matched.status, 304, user)
      assert.equal(matched.body.byteLength, 0, user)
      assert.equal(matched.headers.etag, tags.get(user), user)
      assert.equal(mismatched.status, 200, user)
      assert.equal(mismatched.headers.etag, tags.get(user), user)
      assert.equal(mismatched.headers["content-encoding"], "br", user)
      const decoded = brotliDecompressSync(mismatched.body)
      assert.deepEqual(JSON.parse(decoded.toString("utf8")), payloadFor(user), user)
      assert.equal(mismatched.headers.etag, hashEtag(decoded), user)
    }
  } finally {
    await server.close()
  }
})

class FakeResponse {
  status = 0
  headers: Record<string, string | number> = {}
  body = ""
  writableEnded = false
  destroyed = false
  headersSent = false
  writeHeadCount = 0
  req?: { method: string; headers: Record<string, string | string[] | undefined> }

  writeHead(status: number, headers: Record<string, string | number>): this {
    this.writeHeadCount += 1
    this.status = status
    this.headers = { ...headers }
    this.headersSent = true
    return this
  }

  end(chunk?: string | Uint8Array): this {
    if (chunk !== undefined) this.body = String(chunk)
    this.writableEnded = true
    return this
  }
}

test("a 304 on a large compressible JSON response writes headers once and never starts a second response", async () => {
  const payload = { data: "compress me ".repeat(1000) }
  const text = JSON.stringify(payload)
  const tag = hashEtag(text)
  const response = new FakeResponse()
  response.req = {
    method: "GET",
    headers: { "accept-encoding": "br, gzip", "if-none-match": tag },
  }
  sendJson(response as unknown as ServerResponse, 200, payload)
  assert.equal(response.writeHeadCount, 1)
  assert.equal(response.status, 304)
  assert.equal(response.body, "")
  assert.equal(response.headers.etag, tag)
  assert.equal(response.headers["cache-control"], "no-store")
  assert.equal(response.headers.vary, "Accept-Encoding")
  assert.equal(response.headers["content-encoding"], undefined)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(response.writeHeadCount, 1)
  assert.equal(response.writableEnded, true)
  assert.equal(response.body, "")
})
