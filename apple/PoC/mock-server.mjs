import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

const PORT = Number(process.env.PORT ?? "7444")
const TOKEN = "phase0-mock-token"
const COOKIE = "ctrl_session=phase0-cookie"
const MEDIA_DIR = process.env.MEDIA_DIR ?? "/tmp/ios-poc/swiftui-phase0/mock/media"
const REPORT_PATH = process.env.REPORT_PATH ?? "/tmp/ios-poc/swiftui-phase0/logs/poc-report.txt"
fs.mkdirSync(MEDIA_DIR, { recursive: true })
let sseConnections = 0
const sseClients = new Set()
const iso = () => new Date().toISOString()

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), ...headers })
  res.end(text)
}

function authorized(req) {
  const auth = String(req.headers.authorization ?? "")
  if (auth === `Bearer ${TOKEN}`) return true
  const cookie = String(req.headers.cookie ?? "")
  return cookie.split(";").map((part) => part.trim()).includes(COOKIE)
}

function contentType(file) {
  const ext = path.extname(file).slice(1).toLowerCase()
  const map = {
    txt: "text/plain; charset=utf-8",
    json: "application/json; charset=utf-8",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    mp4: "video/mp4",
    m4v: "video/x-m4v",
    mov: "video/quicktime",
    webm: "video/webm",
    ogv: "video/ogg",
    "3gp": "video/3gpp",
    html: "text/html; charset=utf-8",
  }
  return map[ext] ?? "application/octet-stream"
}

function kindOf(ext) {
  const e = ext.toLowerCase()
  if (["png", "jpg", "jpeg", "webp"].includes(e)) return "image"
  if (["mp4", "m4v", "mov", "webm", "3gp", "ogv"].includes(e)) return "video"
  if (["txt", "md", "json", "html", "js", "css", "csv", "log"].includes(e)) return "text"
  return "binary"
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? "").trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  if (rawStart === "" && rawEnd === "") return null
  if (rawStart === "") {
    const suffix = Number.parseInt(rawEnd, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number.parseInt(rawStart, 10)
  if (!Number.isFinite(start) || start < 0 || start >= size) return null
  if (rawEnd === "") return { start, end: size - 1 }
  const end = Number.parseInt(rawEnd, 10)
  if (!Number.isFinite(end) || end < start) return null
  return { start, end: Math.min(end, size - 1) }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

function mediaEntries() {
  return fs.readdirSync(MEDIA_DIR).filter((name) => !name.startsWith(".")).sort()
}

function serveMedia(req, res, name) {
  const safe = path.basename(decodeURIComponent(name))
  const file = path.join(MEDIA_DIR, safe)
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { error: "not found" })
  const info = fs.statSync(file)
  const etag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`
  const headers = {
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=60",
    "etag": etag,
    "last-modified": info.mtime.toUTCString(),
    "content-type": contentType(file),
    "content-disposition": `inline; filename="${safe.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
  }
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers)
    return res.end()
  }
  const rangeHeader = req.headers.range
  let range = null
  if (rangeHeader !== undefined) {
    range = parseRange(rangeHeader, info.size)
    if (range === null) {
      headers["content-range"] = `bytes */${info.size}`
      res.writeHead(416, headers)
      return res.end()
    }
  }
  const start = range?.start ?? 0
  const end = range?.end ?? info.size - 1
  headers["content-length"] = end - start + 1
  if (range) headers["content-range"] = `bytes ${start}-${end}/${info.size}`
  res.writeHead(range ? 206 : 200, headers)
  if (req.method === "HEAD") return res.end()
  const stream = fs.createReadStream(file, { start, end })
  stream.pipe(res)
}

function sseWrite(res, event, data, id) {
  if (res.writableEnded || res.destroyed) return false
  if (id !== undefined) res.write(`id: ${id}\n`)
  res.write(`event: ${event}\n`)
  res.write(`data: ${JSON.stringify(data)}\n\n`)
  return true
}

function handleStream(req, res, url) {
  if (!authorized(req)) return json(res, 401, { error: "unauthorized" })
  sseConnections += 1
  const connNo = sseConnections
  const mode = url.searchParams.get("mode") ?? "live"
  const lastEventId = req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? ""
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  res.write("retry: 3000\n\n")
  const topics = ["turn.delta", "turn.state", "tool.execution", "job.update", "focus.update", "focus.actor.event", "proposal.update", "events.append", "preview.show", "inbox.update", "speed.update", "reading.position", "reading.owner"]
  const hello = { ok: true, at: iso(), heartbeatMs: 25000, topics, logId: "main", mock: true, mode, connection: connNo, sawLastEventId: lastEventId }
  sseWrite(res, "hello", hello)
  sseWrite(res, "snapshot", { turn: { running: false, phase: "done", rev: 1 }, speed: 0, readingPosition: null, jobs: [] })
  if (mode === "reconnect" && connNo === 1) {
    sseWrite(res, "turn.delta", { text: "first-connection-event" }, "7")
    setTimeout(() => res.destroy(), 120)
    return
  }
  if (mode === "reconnect" && connNo >= 2) {
    sseWrite(res, "turn.state", { running: false, reconnected: true, recoveredFrom: lastEventId }, "8")
  } else {
    sseWrite(res, "turn.delta", { text: "mock-stream-event", connection: connNo }, "8")
  }
  sseClients.add(res)
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return
    res.write(": heartbeat\n\n")
  }, 1000)
  req.on("close", () => {
    clearInterval(timer)
    sseClients.delete(res)
  })
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  const method = req.method ?? "GET"
  try {
    if (url.pathname === "/api/v1/auth/status") {
      return json(res, 200, { required: true, authenticated: authorized(req) })
    }
    if (url.pathname === "/api/v1/auth/login") {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" })
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}")
      if (body.token !== TOKEN) return json(res, 401, { error: "invalid token" })
      return json(res, 200, { ok: true, required: true }, { "set-cookie": `${COOKIE}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` })
    }
    if (url.pathname === "/api/v1/time") {
      return json(res, 200, { serverNow: iso(), nowMs: Date.now() })
    }
    if (url.pathname === "/mock/report" && method === "POST") {
      const body = await readBody(req)
      fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true })
      fs.writeFileSync(REPORT_PATH, body.toString("utf8"))
      console.log(`phase0 report ${body.length} bytes`)
      return json(res, 200, { ok: true, bytes: body.length })
    }
    if (url.pathname === "/mock/report" && method === "GET") {
      const body = fs.existsSync(REPORT_PATH) ? fs.readFileSync(REPORT_PATH) : ""
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
      return res.end(body)
    }
    if (url.pathname === "/api/v1/stream") {
      return handleStream(req, res, url)
    }
    if (!authorized(req)) return json(res, 401, { error: "unauthorized" })
    if (url.pathname === "/api/v1/agent/events") {
      const tail = Number(url.searchParams.get("tail") ?? "2")
      const events = [
        { id: "mock-1", seq: 1, ts: iso(), type: "user_message", v: 1, data: { text: "phase0 fixture user" } },
        { id: "mock-2", seq: 2, ts: iso(), type: "assistant_message", v: 1, data: { text: "phase0 fixture assistant" } },
        { id: "mock-3", seq: 3, ts: iso(), type: "tool_result", v: 1, data: { name: "mock", ok: true } },
      ].slice(-tail)
      return json(res, 200, { events, total: 3, since: events[0]?.seq ?? 3, turn: { running: false }, read: { kind: "full" }, media: {} })
    }
    if (url.pathname === "/api/v1/agents") {
      return json(res, 200, { agents: [{ name: "main", model: "mock-model", running: false, lastActiveAt: iso() }] })
    }
    if (url.pathname === "/api/v1/focus") {
      return json(res, 200, {
        items: [{
          id: "foc-mock-phase0",
          text: "Phase 0 mock focus",
          title: "Phase 0 mock focus",
          state: "doing",
          stageSummary: "mock stage",
          stages: ["one", "two"],
          stageCurrent: "one",
          deployRequired: false,
          updatedAt: iso(),
          seq: 1,
          unread: false,
          children: [],
          blockedBy: [],
          jobs: [],
          proposals: [],
          stats: {},
        }],
        unreadCount: 0,
      })
    }
    if (url.pathname === "/api/v1/focus/foc-mock-phase0") {
      return json(res, 200, { item: { id: "foc-mock-phase0", text: "Phase 0 mock focus", title: "Phase 0 mock focus", state: "doing", stages: ["one", "two"], stageCurrent: "one", deployRequired: false, updatedAt: iso(), seq: 1, unread: false, children: [], blockedBy: [], jobs: [], proposals: [] } })
    }
    if (url.pathname === "/api/v1/settings") {
      return json(res, 200, { settings: [{ key: "focusMaxConcurrent", group: "core", block: "jobs", tier: "basic", kind: "int", value: 24, fallback: 8, min: 0, max: 999, unit: "个", label: "mock", notes: "mock", overridden: true }] })
    }
    if (url.pathname === "/api/v1/agent/files" && method === "POST") {
      const rawName = String(req.headers["x-file-name"] ?? "upload.bin")
      let name = "upload.bin"
      try { name = decodeURIComponent(rawName) } catch { return json(res, 400, { error: "x-file-name must be percent-encoded" }) }
      const body = await readBody(req)
      if (body.length === 0) return json(res, 400, { error: "file body is empty" })
      const clean = path.basename(name).replace(/[^A-Za-z0-9._-]/g, "_")
      const ext = path.extname(clean).slice(1) || "bin"
      const id = `phase0-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
      const finalPath = path.join(MEDIA_DIR, `${id}.${ext}`)
      fs.writeFileSync(finalPath, body)
      const kind = kindOf(ext)
      const payload = { id, path: finalPath, bytes: body.length, kind }
      if (kind === "image") { payload.width = 1; payload.height = 1 }
      return json(res, 200, payload)
    }
    if (url.pathname.startsWith("/media/")) {
      if (method !== "GET" && method !== "HEAD") return json(res, 405, { error: "method not allowed" })
      return serveMedia(req, res, url.pathname.slice("/media/".length))
    }
    if (url.pathname === "/phase0-island.html") {
      const html = `<!doctype html><html><body><h1 id="t">Ctrl Island</h1><script>window.webkit?.messageHandlers?.ctrl?.postMessage({type:"ready"})</script></body></html>`
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      return res.end(html)
    }
    if (url.pathname === "/mock/stats") {
      return json(res, 200, { sseConnections, sseClients: sseClients.size, media: mediaEntries(), authProtected: true })
    }
    return json(res, 404, { error: "not found" })
  } catch (error) {
    return json(res, 500, { error: String(error?.message ?? error) })
  }
})
server.listen(PORT, process.env.HOST ?? "0.0.0.0", () => console.log(`phase0 mock listening on ${PORT}`))
