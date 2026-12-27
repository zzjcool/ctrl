import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

const PORT = Number(process.env.PORT ?? "7455")
const TOKEN = process.env.PHASE1_MOCK_TOKEN ?? ""
const REPORT_DIR = process.env.REPORT_DIR ?? "/tmp/ios-poc/swiftui-phase1/logs"
if (TOKEN === "") {
  console.error("PHASE1_MOCK_TOKEN is required")
  process.exit(1)
}
const COOKIE = `ctrl_session=mock-${crypto.randomBytes(12).toString("hex")}`
const iso = () => new Date().toISOString()
const TOPICS = [
  "turn.delta",
  "turn.state",
  "tool.execution",
  "job.update",
  "focus.update",
  "focus.actor.event",
  "proposal.update",
  "events.append",
  "preview.show",
  "inbox.update",
  "speed.update",
  "reading.position",
  "reading.owner",
]

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), ...headers })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

function authorized(req) {
  const auth = String(req.headers.authorization ?? "")
  if (auth === `Bearer ${TOKEN}`) return true
  const cookie = String(req.headers.cookie ?? "")
  return cookie.split(";").map((part) => part.trim()).includes(COOKIE)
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
  const lastEventId = String(req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? "")
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  res.write("retry: 3000\n\n")
  sseWrite(res, "hello", { ok: true, at: iso(), heartbeatMs: 25000, topics: TOPICS, logId: "main", mock: true, sawLastEventId: lastEventId })
  sseWrite(res, "snapshot", { turn: { running: false, phase: "done", rev: 1 }, speed: 0, readingPosition: null, jobs: [], now: iso() })
  if (lastEventId === "") {
    sseWrite(res, "turn.delta", { text: "first-connection-event" }, "7")
    setTimeout(() => {
      try { res.destroy() } catch {}
    }, 120)
    return
  }
  sseWrite(res, "turn.state", { running: false, reconnected: true, recoveredFrom: lastEventId }, "8")
  sseWrite(res, "turn.state", { running: false, reconnected: true, duplicate: true, recoveredFrom: lastEventId }, "8")
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return
    res.write(": heartbeat\n\n")
  }, 1000)
  req.on("close", () => clearInterval(timer))
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  const method = req.method ?? "GET"
  console.log(`${method} ${url.pathname}${url.search}`)
  try {
    if (url.pathname === "/api/v1/time") {
      return json(res, 200, { serverNow: iso(), nowMs: Date.now() })
    }
    if (url.pathname === "/api/v1/auth/status") {
      return json(res, 200, { required: true, authenticated: authorized(req) })
    }
    if (url.pathname === "/api/v1/auth/login") {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" })
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}")
      if (body.token !== TOKEN) return json(res, 401, { error: "invalid token" })
      return json(res, 200, { ok: true, required: true }, { "set-cookie": `${COOKIE}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` })
    }
    if (url.pathname === "/phase1/report" && method === "POST") {
      const mode = String(url.searchParams.get("mode") ?? "0").replace(/[^0-9]/g, "")
      const body = await readBody(req)
      fs.mkdirSync(REPORT_DIR, { recursive: true })
      fs.writeFileSync(path.join(REPORT_DIR, `report-mode${mode}.txt`), body.toString("utf8"))
      return json(res, 200, { ok: true, bytes: body.length })
    }
    if (!authorized(req)) return json(res, 401, { error: "unauthorized" })
    if (url.searchParams.get("mockError") === "500") {
      return json(res, 500, { error: "simulated failure" })
    }
    if (url.pathname === "/api/v1/settings") {
      return json(res, 200, {
        settings: [
          { key: "theme", group: "ui", block: "ui", tier: "basic", kind: "enum", value: "auto", options: ["auto", "light", "dark"] },
          { key: "palette", group: "ui", block: "ui", tier: "basic", kind: "enum", value: "candy", options: ["candy", "terracotta", "forest", "dusk"] },
          { key: "language", group: "ui", block: "ui", tier: "basic", kind: "enum", value: "en-US", options: ["auto", "zh-CN", "en-US"] },
        ],
      })
    }
    if (url.pathname === "/api/v1/onboarding") {
      return json(res, 200, { version: 1, status: "completed", needsOnboarding: false })
    }
    if (url.pathname === "/api/v1/focus") {
      if (url.searchParams.get("view") === "empty") return json(res, 200, { items: [], unreadCount: 0, finishedTotal: 0, workQueueLimit: 50 })
      return json(res, 200, {
        items: [{ id: "foc-mock-phase1", text: "Phase 1 mock focus", title: "Phase 1 mock focus", state: "doing", stages: ["one"], stageCurrent: "one", updatedAt: iso(), seq: 1, unread: false, children: [], blockedBy: [], jobs: [], proposals: [] }],
        unreadCount: 0,
      })
    }
    if (url.pathname.startsWith("/api/v1/focus/")) {
      return json(res, 404, { error: "focus item not found" })
    }
    if (url.pathname === "/api/v1/agent/events") {
      if (url.searchParams.get("before") === "0") {
        return json(res, 200, { events: [], total: 0, since: 0, turn: { running: false }, read: "full", media: {} })
      }
      return json(res, 200, {
        events: [
          { id: "mock-1", seq: 1, ts: iso(), type: "user_message", v: 1, data: { text: "mock" } },
          { id: "mock-2", seq: 2, ts: iso(), type: "assistant_message", v: 1, data: { text: "mock" } },
        ],
        total: 2,
        since: 1,
        turn: { running: false },
        read: "full",
        media: {},
      })
    }
    if (url.pathname === "/api/v1/stream") {
      return handleStream(req, res, url)
    }
    return json(res, 404, { error: "not found" })
  } catch (error) {
    return json(res, 500, { error: String(error?.message ?? error) })
  }
})

server.listen(PORT, process.env.HOST ?? "0.0.0.0", () => console.log(`phase1 mock listening on ${PORT}`))
