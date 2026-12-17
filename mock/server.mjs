// Mock backend for the ctrl web client.
// Serves src/web/public statically and answers every /api/* the client calls
// from in-memory fixtures. No pi SDK, no SQLite, no LLM: just the frontend.
//
//   node mock/server.mjs            # http://127.0.0.1:7399
//   PORT=7400 node mock/server.mjs

import { createServer } from "node:http"
import { readFile, stat } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..")
const publicDir = path.join(repoRoot, "src", "web", "public")
const PORT = Number(process.env.PORT || 7399)
const HOST = process.env.HOST || "127.0.0.1"

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
}

const now = Date.now()
const iso = (msAgo) => new Date(now - msAgo).toISOString()
const MIN = 60_000
const HOUR = 60 * MIN

// ---------------------------------------------------------------------------
// Fixture state
// ---------------------------------------------------------------------------

const state = {
  paused: false,
  devMode: false,
  memories: [
    {
      id: "mem-1",
      text: "用户偏好：所有中文界面用简体，代码注释保留英文。",
      kind: "preference",
      state: "live",
      importance: 0.9,
      pinned: true,
      createdAt: iso(6 * HOUR),
    },
    {
      id: "mem-2",
      text: "部署在 devcloud.zzj.cool:7333，前面有一层反代，Host 头要放行。",
      kind: "fact",
      state: "live",
      importance: 0.7,
      pinned: false,
      createdAt: iso(26 * HOUR),
    },
    {
      id: "mem-3",
      text: "前端没有构建步骤：src/web/public 直接由服务端静态托管，改完刷新即可。",
      kind: "note",
      state: "raw",
      importance: 0.5,
      pinned: false,
      createdAt: iso(2 * HOUR),
    },
    {
      id: "mem-4",
      text: "旧方案：用 localStorage 缓存队列，后来改成服务端 inbox（已作废）。",
      kind: "note",
      state: "superseded",
      importance: 0.3,
      pinned: false,
      createdAt: iso(72 * HOUR),
    },
  ],
  focus: [
    {
      id: "foc-1",
      text: "把前端时间线的首屏骨架换成呼吸条，别让白屏超过 300ms",
      title: "首屏骨架优化",
      state: "doing",
      updatedAt: iso(2 * MIN),
      seq: 42,
      stage: "改样式",
      stages: ["读代码", "改样式", "跑测试"],
      stageCurrent: "改样式",
      plan: [
        { text: "读 styles.css 与 skeleton.css", done: true },
        { text: "写新的骨架条样式", done: false },
        { text: "跑 npm test", done: false },
      ],
      relayCount: 1,
      jobs: [{ id: "job-20261217-0001", state: "running", task: "重写首屏骨架样式并验证" }],
    },
    {
      id: "foc-2",
      text: "整理观测面板的指标卡片，把「成本与吞吐」的四个数字对齐",
      title: "观测面板整理",
      state: "open",
      updatedAt: iso(18 * MIN),
      seq: 38,
    },
    {
      id: "foc-3",
      text: "确认 Focus 面板的空状态文案是否要改短",
      state: "blocked",
      updatedAt: iso(35 * MIN),
      seq: 31,
      blockedBy: [
        {
          kind: "user",
          id: "q-1",
          met: false,
          question: {
            text: "空状态文案要保留哪一种？",
            options: ["保留现在的长句", "改成一句短句", "不要空状态"],
            askedAt: iso(35 * MIN),
            status: "asked",
          },
        },
      ],
    },
    {
      id: "foc-4",
      text: "把记忆抽屉的搜索防抖从 320ms 调到 200ms",
      title: "搜索防抖",
      state: "review",
      updatedAt: iso(3 * HOUR),
      seq: 28,
      deliveredAt: iso(3 * HOUR),
      noticeSeq: 28,
      noticeSummary: "搜索防抖已调到 200ms，单测通过。",
      unread: true,
    },
    {
      id: "foc-5",
      text: "统一设置页的保存按钮样式",
      state: "done",
      updatedAt: iso(20 * HOUR),
      seq: 22,
    },
  ],
  questions: [
    {
      id: "q-1",
      text: "空状态文案要保留哪一种？",
      options: ["保留现在的长句", "改成一句短句", "不要空状态"],
      focusId: "foc-3",
      status: "asked",
      askedAt: iso(35 * MIN),
    },
    {
      id: "q-0",
      text: "要不要加一条全局快捷键？",
      answer: "先不加",
      options: ["加", "不加"],
      status: "answered",
      askedAt: iso(30 * HOUR),
      closedAt: iso(29 * HOUR),
    },
  ],
  jobs: [
    {
      id: "job-20261217-0001",
      state: "running",
      task: "重写首屏骨架样式并验证",
      focusId: "foc-1",
      startedAt: iso(7 * MIN),
      elapsedMs: 7 * MIN,
      code: null,
      model: "workbuddy/deepseek-v4.1-flash",
      role: "worker",
      branch: "focus/1f2a-skeleton",
      tokens: 18420,
      output: "",
      lastLine: "assistant: 正在写 skeleton.css 的呼吸条…",
    },
    {
      id: "job-20261216-0007",
      state: "queued",
      task: "整理观测面板的指标卡片",
      focusId: "foc-2",
      startedAt: iso(18 * MIN),
      elapsedMs: 18 * MIN,
      code: null,
      model: "workbuddy/deepseek-v4.1-flash",
      role: "worker",
      branch: "",
      tokens: null,
      output: "",
      lastLine: "",
    },
    {
      id: "job-20261216-0004",
      state: "exited",
      task: "把记忆抽屉搜索防抖调到 200ms",
      focusId: "foc-4",
      startedAt: iso(3 * HOUR),
      elapsedMs: 4 * MIN,
      code: 0,
      model: "workbuddy/deepseek-v4.1-flash",
      role: "worker",
      branch: "focus/4b1c-search",
      tokens: 9120,
      output: "assistant: 已改完并跑过单测。\n",
      lastLine: "assistant: 已改完并跑过单测。",
    },
  ],
  focusActors: [
    {
      focusId: "foc-1",
      title: "首屏骨架优化",
      status: "running",
      stageSummary: "改样式 · 第 2/3 步",
      repo: "ctrl",
      usage: { promptTokens: 12000, completionTokens: 6420 },
      updatedAt: iso(30_000),
      kind: "focus_actor",
    },
  ],
  inbox: [],
  events: buildEvents(),
}

function buildEvents() {
  const ev = []
  let seq = 1
  const push = (msAgo, type, data) => ev.push({ seq: seq++, ts: iso(msAgo), type, data })

  push(5 * HOUR, "user_message", { text: "先看看现在的首屏加载，骨架屏是不是太生硬了？" })
  push(5 * HOUR - 8000, "assistant_message", {
    text: "骨架屏现在是几根灰条，`revealTimeline()` 一到位就整块消失。建议换成**按行呼吸的骨架**，并且和真实行高一一对应，切换时不跳动。",
    thinking: "先读一下 skeleton.css 和 boot-skeleton.js，看骨架是怎么挂上去的。",
  })
  push(5 * HOUR - 20000, "tool_call", {
    callId: "call-1",
    name: "read_file",
    arguments: { path: "src/web/public/skeleton.css" },
  })
  push(5 * HOUR - 21000, "tool_result", {
    callId: "call-1",
    name: "read_file",
    result: ".skeleton-line { height: 8px; background: var(--line-strong); }",
  })
  push(4 * HOUR, "user_message", { text: "好，那就先把首屏骨架改掉，再把观测面板的四个数字对齐。" })
  push(4 * HOUR - 5000, "assistant_message", {
    text: "拆成两条 focus 了：\n\n1. 首屏骨架优化\n2. 观测面板整理\n\n骨架那条我直接派给 worker 去改，改完会带着截图回来。",
  })
  push(3 * HOUR, "user_message", { text: "顺便把记忆抽屉搜索防抖也调一下。" })
  push(3 * HOUR - 4000, "assistant_message", { text: "收到，已经记下，防抖从 320ms 调到 200ms。" })
  push(2 * HOUR, "focus_notice", {
    focusId: "foc-4",
    kind: "delivered",
    title: "搜索防抖已调到 200ms",
    summary: "单测通过，改动在 focus/4b1c-search 分支上。",
    seq: 28,
  })
  push(30 * MIN, "user_message", { text: "观测面板那几个数字现在是怎么排的？" })
  push(29 * MIN, "assistant_message", {
    text: "目前是 2×2 的统计卡片：调用次数、输入 token、输出 token、耗时。下面跟一张 7 天的柱状图。",
  })
  push(7 * MIN, "user_message", { text: "那你先按这个思路改骨架吧。" })
  push(6 * MIN, "assistant_message", { text: "已经派给 worker 了，正在改 `skeleton.css`。" })
  return ev
}

let seqCursor = 100

function countsPayload() {
  return {
    focus: { count: state.focus.filter((f) => !["done", "dropped", "failed"].includes(f.state)).length, known: true },
    workers: { count: state.jobs.filter((j) => j.state === "running" || j.state === "queued").length + state.focusActors.length, known: true },
    changes: { count: 2, known: true },
    memories: { count: state.memories.filter((m) => m.state === "live" || m.state === "raw").length, known: true },
    focusUnread: { count: state.focus.filter((f) => f.unread === true).length, known: true },
    focusRunning: { count: state.focus.filter((f) => f.state === "doing").length, known: true },
    focusQueued: { count: 0, known: true },
    workerRunning: { count: state.jobs.filter((j) => j.state === "running").length, known: true },
    workerTotal: { count: state.jobs.filter((j) => j.state === "running" || j.state === "queued").length, known: true },
  }
}

function agentPayload() {
  return {
    agent: "builder",
    session: {
      name: "builder",
      cwd: "/data/home/zzj/projects/ctrl",
      eventCount: state.events.length,
      updatedAt: iso(2 * MIN),
      uptimeSeconds: 3600 * 5,
    },
    resumePoint: { kind: "clean" },
    turn: { running: false },
    memory: { memories: state.memories.length, focusOpen: state.focus.length },
    selfEdit: { busy: false, jobId: null, branch: null, proposalId: null },
    proposals: { open: 2 },
    jobs: { running: 1 },
    scheduler: {
      paused: state.paused,
      reason: null,
      todayTokens: 482_000,
      todayBillableTokens: 311_000,
      budget: 1_000_000,
    },
    heartbeat: { lastCheckAt: iso(5 * MIN), nextCheckAt: iso(-5 * MIN) },
    context: { chars: 12800, windowStart: 1 },
  }
}

function eventsPayload(url) {
  const tail = Number(url.searchParams.get("tail") || 100)
  const before = Number(url.searchParams.get("before") || 0)
  let list = state.events
  if (before > 0) list = list.filter((e) => e.seq < before)
  const picked = list.slice(-tail)
  const total = state.events.length
  return {
    events: picked,
    total,
    since: picked[0]?.seq ?? 0,
    read: "ok",
    turn: { running: false },
  }
}

function focusPayload() {
  const unread = state.focus.filter((f) => f.unread === true).length
  return {
    items: state.focus,
    unreadCount: unread,
    finishedTotal: state.focus.filter((f) => f.state === "done").length,
  }
}

function settingsPayload() {
  return {
    settings: [
      { key: "model", group: "model", block: "model", tier: "basic", kind: "string", value: "workbuddy/deepseek-v4.1-flash", fallback: "workbuddy/deepseek-v4.1-flash", label: "模型", notes: "默认对话模型", overridden: false, restartRequired: false, valueUnknown: false },
      { key: "reasoningEffort", group: "model", block: "model", tier: "basic", kind: "string", value: "max", fallback: "medium", label: "推理强度", notes: "", overridden: true, restartRequired: false, valueUnknown: false, options: ["low", "medium", "high", "max"] },
      { key: "maxTokens", group: "model", block: "model", tier: "basic", kind: "number", value: 8192, fallback: 8192, label: "单次最大 token", notes: "", overridden: false, restartRequired: false, valueUnknown: false, min: 256, max: 32768 },
      { key: "dreamIdleMinutes", group: "memory", block: "memory", tier: "basic", kind: "number", value: 30, fallback: 30, label: "空闲压缩阈值（分钟）", notes: "空闲满这么久后后台压一轮", overridden: false, restartRequired: false, valueUnknown: false, min: 0, max: 1440 },
      { key: "maxWorkers", group: "jobs", block: "jobs", tier: "basic", kind: "number", value: 6, fallback: 6, label: "并行 worker 上限", notes: "", overridden: false, restartRequired: true, valueUnknown: false, min: 1, max: 16 },
      { key: "theme", group: "appearance", block: "appearance", tier: "basic", kind: "string", value: "auto", fallback: "auto", label: "主题", notes: "", overridden: false, restartRequired: false, valueUnknown: false, options: ["auto", "light", "dark"] },
      { key: "palette", group: "appearance", block: "appearance", tier: "basic", kind: "string", value: "candy", fallback: "candy", label: "配色", notes: "", overridden: false, restartRequired: false, valueUnknown: false, options: ["candy", "terracotta", "forest", "dusk"] },
    ],
    clamped: [],
  }
}

function observePayload(days) {
  const d = Number(days || 7)
  const dayRows = []
  for (let i = d - 1; i >= 0; i--) {
    const date = new Date(now - i * 24 * HOUR).toISOString().slice(0, 10)
    dayRows.push({
      date,
      calls: 40 + ((i * 17) % 23),
      promptTokens: 180000 + ((i * 45000) % 90000),
      completionTokens: 52000 + ((i * 9000) % 30000),
      cachedTokens: 61000 + ((i * 5000) % 20000),
    })
  }
  const total = dayRows.reduce((acc, r) => acc + r.calls, 0)
  const promptTokens = dayRows.reduce((acc, r) => acc + r.promptTokens, 0)
  const completionTokens = dayRows.reduce((acc, r) => acc + r.completionTokens, 0)
  return {
    generatedAt: iso(0),
    days: d,
    verdict: { level: "ok", notes: ["一切正常", "连续失败 0 次"] },
    cost: {
      calls: total,
      promptTokens,
      completionTokens,
      cachedTokens: dayRows.reduce((acc, r) => acc + r.cachedTokens, 0),
      ms: 82_000,
      cacheHitRate: 0.34,
      kinds: [
        { kind: "turn", calls: Math.round(total * 0.6), promptTokens: Math.round(promptTokens * 0.6), completionTokens: Math.round(completionTokens * 0.6), cachedTokens: Math.round(dayRows.reduce((a, r) => a + r.cachedTokens, 0) * 0.6), ms: 50_000, cacheHitRate: 0.36 },
        { kind: "dream", calls: Math.round(total * 0.25), promptTokens: Math.round(promptTokens * 0.25), completionTokens: Math.round(completionTokens * 0.25), cachedTokens: 0, ms: 20_000, cacheHitRate: 0 },
        { kind: "heartbeat", calls: Math.round(total * 0.15), promptTokens: Math.round(promptTokens * 0.15), completionTokens: Math.round(completionTokens * 0.15), cachedTokens: 0, ms: 12_000, cacheHitRate: 0 },
      ],
      days: dayRows,
    },
    scheduler: {
      paused: state.paused,
      todayTokens: 482_000,
      todayBillableTokens: 311_000,
      budget: 1_000_000,
      lastTickAt: iso(40_000),
      lastSkipReason: null,
      lastSkipAt: null,
      skipped: 3,
      pump: { active: 1, queued: 0 },
    },
    latency: {
      loops: [{ name: "scheduler", p50: 2.5, p95: 39.2, max: 131, over200: 0 }],
      slowOps: [],
      eventReads: { reads: 240, cacheHits: 190 },
    },
    memory: {
      live: state.memories.filter((m) => m.state === "live").length,
      raw: state.memories.filter((m) => m.state === "raw").length,
      retired: 0,
      merged: 0,
      pendingOps: 0,
      compaction: { lastRunAt: iso(2 * HOUR), failures: 0 },
    },
    queue: { queued: 0, running: 1, oldestWaitMs: 0 },
    loops: [{ name: "scheduler", tickMs: 5000, lastAt: iso(40_000) }],
    anomalies: { counts: { fail: 0, warn: 1 }, items: [] },
  }
}

function costSeriesPayload(range) {
  const days = Number(String(range || "7").replace(/\D/g, "")) || 7
  const points = []
  for (let i = days - 1; i >= 0; i--) {
    points.push({
      date: new Date(now - i * 24 * HOUR).toISOString().slice(0, 10),
      promptTokens: 160000 + ((i * 37000) % 80000),
      completionTokens: 48000 + ((i * 7000) % 20000),
      calls: 30 + ((i * 11) % 18),
    })
  }
  return { range: `${days}d`, days: points, kinds: [] }
}

function hostPayload() {
  return {
    sampledAt: iso(0),
    hostname: "devcloud",
    platform: "linux",
    cpu: { cores: 16, load1: 0.42, load5: 0.38, load15: 0.31, usagePercent: 12 },
    memory: { totalBytes: 64 * 1024 ** 3, usedBytes: 22 * 1024 ** 3, usagePercent: 34 },
    disk: { totalBytes: 512 * 1024 ** 3, usedBytes: 210 * 1024 ** 3, usagePercent: 41 },
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString("utf8")
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const sseClients = new Set()

function broadcast(topic, data) {
  const frame = sseFrame(topic, { topic, at: new Date().toISOString(), data })
  for (const res of sseClients) {
    try {
      res.write(frame)
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// API routing
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const method = (req.method || "GET").toUpperCase()
  const p = url.pathname.replace(/^\/api\/v1(?=\/|$)/, "") || "/"

  // auth
  if (p === "/auth/status") return sendJson(res, 200, { required: false, authenticated: true })
  if (p === "/auth/login") return sendJson(res, 200, { ok: true })

  // stream
  if (p === "/stream") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })
    res.write("retry: 3000\n\n")
    res.write(
      sseFrame("hello", {
        ok: true,
        at: iso(0),
        heartbeatMs: 25_000,
        topics: ["turn.delta", "turn.state", "job.update", "focus.update", "proposal.update", "events.append", "inbox.update", "preview.show"],
        logId: "main",
      }),
    )
    res.write(
      sseFrame("snapshot", {
        turn: { running: false },
        jobs: state.jobs.map((j) => ({ id: j.id, state: j.state, focusId: j.focusId ?? null })),
      }),
    )
    sseClients.add(res)
    const timer = setInterval(() => {
      try {
        res.write(": heartbeat\n\n")
      } catch {}
    }, 25_000)
    req.on("close", () => {
      clearInterval(timer)
      sseClients.delete(res)
    })
    return
  }

  // counts
  if (p === "/counts") return sendJson(res, 200, countsPayload())

  // agent
  if (p === "/agent") return sendJson(res, 200, agentPayload())
  if (p === "/agent/events") return sendJson(res, 200, eventsPayload(url))
  if (p === "/agent/inbox" || p === "/agent/agent/inbox") {
    if (method === "GET") {
      return sendJson(res, 200, {
        items: state.inbox,
        pending: state.inbox.length,
        limit: 20,
        consumedSeq: 0,
      })
    }
  }
  if (p === "/agent/messages" && method === "POST") {
    const body = await readBody(req)
    const text = String(body.text || "").trim()
    if (!text) return sendJson(res, 400, { error: "empty message" })
    const seq = seqCursor++
    const ts = iso(0)
    state.inbox.push({ seq, ts, text })
    state.events.push({ seq: seqCursor++, ts, type: "user_message", data: { text } })
    broadcast("inbox.update", { pending: state.inbox.length })
    broadcast("events.append", { seq: state.events.length })
    setTimeout(() => {
      state.inbox = []
      broadcast("inbox.update", { pending: 0 })
      state.events.push({
        seq: seqCursor++,
        ts: iso(0),
        type: "assistant_message",
        data: { text: `收到（mock）：**${text.slice(0, 24)}**\n\n这是 mock 后端的回声，用来演示流式交互。` },
      })
      broadcast("events.append", { seq: state.events.length })
    }, 1400)
    return sendJson(res, 202, { queued: true, seq })
  }
  if (p === "/agent/abort" && method === "POST") return sendJson(res, 200, { aborted: true, pending: 0 })
  if (p.startsWith("/agent/inbox/") && method === "DELETE") {
    const seq = Number(p.split("/").pop())
    state.inbox = state.inbox.filter((i) => i.seq !== seq)
    return sendJson(res, 200, { ok: true })
  }

  // focus
  if (p === "/focus") {
    if (method === "GET") return sendJson(res, 200, focusPayload())
    if (method === "POST") {
      const body = await readBody(req)
      const id = `foc-${Math.random().toString(36).slice(2, 7)}`
      state.focus.unshift({
        id,
        text: String(body.text || "（空）"),
        title: String(body.title || body.text || "").slice(0, 20),
        state: body.state || "open",
        updatedAt: iso(0),
      })
      broadcast("focus.update", { id })
      return sendJson(res, 200, { ok: true, id })
    }
  }
  if (p === "/focus/ack" && method === "POST") {
    for (const f of state.focus) f.unread = false
    return sendJson(res, 200, { ok: true })
  }
  if (p.startsWith("/focus/")) {
    const rest = p.slice("/focus/".length)
    const [id, action] = rest.split("/")
    if (action === "ack" && method === "POST") {
      const item = state.focus.find((f) => f.id === id)
      if (item) item.unread = false
      return sendJson(res, 200, { ok: true })
    }
    if (action === "amend" && method === "POST") return sendJson(res, 200, { ok: true })
    if (!action && method === "GET") {
      const item = state.focus.find((f) => f.id === id)
      return sendJson(res, 200, item || { error: "not found" })
    }
  }

  // questions
  if (p === "/questions") return sendJson(res, 200, { items: state.questions })
  if (p.startsWith("/questions/") && method === "POST") {
    const id = p.split("/")[2]
    const q = state.questions.find((x) => x.id === id)
    if (q) {
      const body = await readBody(req)
      q.status = "answered"
      q.answer = String(body.answer || body.option || "已答")
      q.closedAt = iso(0)
    }
    return sendJson(res, 200, { ok: true })
  }

  // jobs
  if (p === "/jobs") return sendJson(res, 200, { jobs: state.jobs, focusActors: state.focusActors })
  if (p.startsWith("/jobs/")) {
    const id = p.split("/")[2]
    const job = state.jobs.find((j) => j.id === id)
    if (p.endsWith("/transcript")) return sendJson(res, 200, { lines: ["assistant: 正在处理…"], total: 1 })
    if (p.endsWith("/stop") && method === "POST") {
      if (job) job.state = "exited"
      return sendJson(res, 200, { ok: true })
    }
    return sendJson(res, 200, job || { error: "not found" })
  }

  // memories
  if (p === "/memories") {
    const query = (url.searchParams.get("query") || "").toLowerCase()
    const list = query ? state.memories.filter((m) => m.text.toLowerCase().includes(query)) : state.memories
    return sendJson(res, 200, { memories: list })
  }
  if (p === "/memory-ops") return sendJson(res, 200, { ops: [] })
  if (p.startsWith("/memories/")) return sendJson(res, 200, { ok: true })

  // settings
  if (p === "/settings") {
    if (method === "GET") return sendJson(res, 200, settingsPayload())
    if (method === "POST") return sendJson(res, 200, settingsPayload())
    if (method === "DELETE") return sendJson(res, 200, settingsPayload())
  }

  // dev-mode / autonomy / version / update
  if (p === "/dev-mode") {
    if (method === "POST") {
      const body = await readBody(req)
      state.devMode = body.devMode === true
    }
    return sendJson(res, 200, { devMode: state.devMode })
  }
  if (p === "/autonomy") {
    if (method === "POST") {
      const body = await readBody(req)
      state.paused = body.paused === true
    }
    return sendJson(res, 200, { paused: state.paused })
  }
  if (p === "/version") return sendJson(res, 200, { build: "mock-build", builtAt: iso(HOUR), ctrlVersion: "0.1.0-mock" })
  if (p === "/update") return sendJson(res, 200, { current: "0.1.0-mock", latest: "0.1.0-mock", updateAvailable: false, installed: false })
  if (p === "/health") return sendJson(res, 200, { ok: true, agent: "builder" })

  // observe
  if (p === "/observe") return sendJson(res, 200, observePayload(url.searchParams.get("days")))
  if (p === "/observe/cost") return sendJson(res, 200, costSeriesPayload(url.searchParams.get("range")))
  if (p === "/metrics/series") return sendJson(res, 200, { points: [] })

  // host
  if (p === "/host") return sendJson(res, 200, hostPayload())
  if (p === "/host/history") return sendJson(res, 200, { points: [] })

  // diagnostics
  if (p === "/diagnostics") return sendJson(res, 200, { checks: [], generatedAt: iso(0) })

  // proposals / compaction / preview / image / files
  if (p === "/proposals") return sendJson(res, 200, { items: [] })
  if (p === "/compaction") return sendJson(res, 200, { ok: true })
  if (p === "/preview") return sendJson(res, 200, { ok: true })
  if (p === "/agent/images" || p === "/agent/files") return sendJson(res, 200, { ok: true })

  return sendJson(res, 404, { error: `mock: no route for ${url.pathname}` })
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

function contentType(file) {
  return MIME[path.extname(file).toLowerCase()] || "application/octet-stream"
}

const FORWARD_PREFIX = /^(\/(?:_forward|forward)\/[^/]+\/\d+)(?=\/|$)/

const BASE_SCRIPT =
  "<script>(function(){var p=location.pathname;if(p.charAt(p.length-1)!=='/')p+='/';" +
  "var b=document.createElement('base');b.href=p;document.head.appendChild(b)})()</script>"

function stripForwardPrefix(pathname) {
  const match = FORWARD_PREFIX.exec(pathname)
  if (match === null) return pathname === "" ? "/" : pathname
  const rest = pathname.slice(match[1].length)
  return rest === "" ? "/" : rest
}

function relativizeHtml(html) {
  const relative = html.replace(/\b(href|src)="\/(?!\/)/g, '$1="./')
  if (relative.includes("<base")) return relative
  return relative.replace("<head>", `<head>${BASE_SCRIPT}`)
}

function relativizeCss(css) {
  return css.replace(/url\((["']?)\/(?!\/)/g, "url($1./")
}

function relativizeJs(js) {
  return js
    .replace(/(["'`])\/(api|vendor|media)\//g, "$1./$2/")
    .replace(/(["'`])\/vendor\/fonts\//g, "$1./vendor/fonts/")
}

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(stripForwardPrefix(url.pathname))
  if (rel === "/") rel = "/index.html"
  if (rel === "/index.html") {
    const html = relativizeHtml(await readFile(path.join(publicDir, "index.html"), "utf8"))
    const body = Buffer.from(html, "utf8")
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": body.length, "cache-control": "no-store" })
    return res.end(body)
  }
  const file = path.join(publicDir, rel)
  if (!file.startsWith(publicDir) || !existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
    return res.end("not found")
  }
  const info = await stat(file)
  if (info.isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
    return res.end("not found")
  }
  const type = contentType(file)
  let buf = await readFile(file)
  if (rel.endsWith(".css")) buf = Buffer.from(relativizeCss(buf.toString("utf8")), "utf8")
  else if (rel.endsWith(".js") || rel.endsWith(".mjs")) buf = Buffer.from(relativizeJs(buf.toString("utf8")), "utf8")
  res.writeHead(200, { "content-type": type, "content-length": buf.length, "cache-control": "no-store" })
  return res.end(buf)
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${HOST}:${PORT}`)
    url.pathname = stripForwardPrefix(url.pathname)
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url)
      return
    }
    await serveStatic(req, res, url)
  } catch (error) {
    if (!res.headersSent) sendJson(res, 500, { error: String(error) })
    else res.end()
  }
})

server.listen(PORT, HOST, () => {
  console.log(`ctrl mock listening on http://${HOST}:${PORT}`)
})
