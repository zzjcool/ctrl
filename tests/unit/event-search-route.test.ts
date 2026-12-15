import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { createMemoryIndex, type MemoryIndex } from "../../src/memory/index.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import {
  EVENT_SEARCH_SNIPPET_CHARS,
  MAX_EVENT_SEARCH_LIMIT,
  MAX_EVENT_SEARCH_QUERY_CHARS,
} from "../../src/server/event-search-route.ts"
import { rmTree } from "../support/scratch.ts"

interface Draft {
  type: string
  data: Record<string, unknown>
}

interface Reply {
  status: number
  json: any
  headers: Record<string, string | number | readonly string[] | undefined>
}

const EVENTS: Draft[] = [
  { type: "user_message", data: { text: "帮我统计项目里的 TypeScript 文件数量" } },
  { type: "assistant_message", data: { text: "the workspace has twelve searchable widgets" } },
  { type: "tool_result", data: { callId: "c1", name: "bash", ok: true, output: "alpha beta gamma output" } },
  { type: "user_message", data: { text: `alpha\nbeta   ${"长".repeat(400)}` } },
  { type: "user_message", data: { text: "分页 第0页" } },
  { type: "user_message", data: { text: "分页 第1页" } },
  { type: "user_message", data: { text: "分页 第2页" } },
  { type: "user_message", data: { text: "分页 第3页" } },
  { type: "user_message", data: { text: "分页 第4页" } },
  { type: "assistant_message", data: { text: "## 标题\n\n- **snippetmark** 与 `代码` 和 [链接](https://x.dev)\n\n> 引用" } },
  { type: "tool_result", data: { callId: "c2", name: "focus_inspect", ok: true, output: JSON.stringify({ id: "foc-1", title: "待复核标题", goal: "用户原话：\n\n> 补充 **snippetjson**\n\n## 背景\n\n说明" }) } },
  { type: "tool_result", data: { callId: "c3", name: "bash", ok: true, output: `第一行\\n第二行 \\"snippetraw\\" **加粗**` } },
  { type: "tool_result", data: { callId: "c4", name: "bash", ok: true, output: JSON.stringify({ title: "长 JSON 标题", goal: "\n## **snippetlong** 这一轮先做\n- 事项 " + "前文 ".repeat(300) }) } },
]

let home = ""
let index: MemoryIndex

function eventLine(event: Draft, seq: number): string {
  return JSON.stringify({
    id: `evt-${seq}`,
    seq,
    ts: `2026-11-20T07:${String(10 + seq).padStart(2, "0")}:00.000Z`,
    type: event.type,
    data: event.data,
  })
}

function fakeRequest(method: string, url: string): IncomingMessage {
  return {
    method,
    url,
    headers: {},
  } as unknown as IncomingMessage
}

async function call(method: string, url: string): Promise<Reply> {
  let status = 0
  let payload = ""
  const captured: Record<string, string | number | readonly string[] | undefined> = {}
  const response = {
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      captured[name.toLowerCase()] = value
      return response
    },
    writeHead(code: number, headers?: Record<string, string | number | readonly string[]>) {
      status = code
      if (headers !== undefined) {
        for (const [name, value] of Object.entries(headers)) captured[name.toLowerCase()] = value
      }
      return response
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      response.writableEnded = true
      return response
    },
  }
  const ctx = { memory: index } as unknown as AppContext
  await handleApiRequest(fakeRequest(method, url), response as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : JSON.parse(payload), headers: captured }
}

before(async () => {
  home = await mkdtemp(path.join(tmpdir(), "ctrl-event-search-"))
  const eventsFile = path.join(home, "sessions", "main", "events.jsonl")
  await mkdir(path.dirname(eventsFile), { recursive: true })
  await writeFile(eventsFile, EVENTS.map((event, seq) => `${eventLine(event, seq)}\n`).join(""), "utf8")
  index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => undefined })
  index.importEvents()
})

after(async () => {
  index.close()
  await rmTree(home)
})

test("FTS and short queries return formatted hits on both API prefixes", async () => {
  for (const prefix of ["/api/agent/events/search", "/api/v1/agent/events/search"]) {
    const fts = await call("GET", `${prefix}?q=${encodeURIComponent("TypeScript")}`)
    assert.equal(fts.status, 200)
    assert.equal(fts.json.query, "TypeScript")
    assert.equal(fts.json.hasMore, false)
    assert.equal(fts.json.nextBefore, null)
    const hit = fts.json.hits[0]
    assert.equal(hit.seq, 0)
    assert.equal(hit.ts, "2026-11-20T07:10:00.000Z")
    assert.equal(hit.type, "user_message")
    assert.match(hit.snippet, /TypeScript/)
    assert.equal(typeof hit.score, "number")
    assert.deepEqual(Object.keys(hit).sort(), ["score", "seq", "snippet", "ts", "type"])

    const chinese = await call("GET", `${prefix}?q=${encodeURIComponent("统计项目")}`)
    assert.equal(chinese.status, 200)
    assert.deepEqual(chinese.json.hits.map((entry: { seq: number }) => entry.seq), [0])

    const english = await call("GET", `${prefix}?q=${encodeURIComponent("searchable widgets")}`)
    assert.equal(english.status, 200)
    assert.deepEqual(english.json.hits.map((entry: { seq: number }) => entry.seq), [1])

    const short = await call("GET", `${prefix}?q=${encodeURIComponent("统计")}`)
    assert.equal(short.status, 200)
    assert.deepEqual(short.json.hits.map((entry: { seq: number }) => entry.seq), [0])
    assert.equal(short.json.hits[0].type, "user_message")
    assert.equal(short.json.hits[0].score, 0)
  }
})

test("long event bodies are whitespace-collapsed and clipped to the snippet budget", async () => {
  const reply = await call("GET", `/api/v1/agent/events/search?q=alpha&limit=10`)
  assert.equal(reply.status, 200)
  const hit = reply.json.hits.find((entry: { seq: number }) => entry.seq === 3)
  assert.ok(hit, "the long event is returned")
  assert.equal(hit.snippet.includes("\n"), false)
  assert.equal(hit.snippet.includes("  "), false)
  assert.equal(hit.snippet.startsWith("alpha beta 长"), true)
  assert.equal(hit.snippet.endsWith("…"), true)
  assert.equal(Array.from(hit.snippet).length, EVENT_SEARCH_SNIPPET_CHARS)
})

test("before paging walks every matching event once with limit, hasMore and nextBefore", async () => {
  const collected: number[] = []
  let beforeValue: number | null = null
  for (let page = 0; page < 4; page += 1) {
    const query = beforeValue === null ? "" : `&before=${beforeValue}`
    const reply = await call("GET", `/api/agent/events/search?q=${encodeURIComponent("分页")}&limit=2${query}`)
    assert.equal(reply.status, 200)
    const seqs = reply.json.hits.map((entry: { seq: number }) => entry.seq)
    if (page < 2) {
      assert.equal(seqs.length, 2)
      assert.equal(reply.json.hasMore, true)
      assert.equal(reply.json.nextBefore, Math.min(...seqs))
    } else {
      assert.deepEqual(seqs, [4])
      assert.equal(reply.json.hasMore, false)
      assert.equal(reply.json.nextBefore, null)
    }
    collected.push(...seqs)
    beforeValue = reply.json.nextBefore
    if (!reply.json.hasMore) break
  }
  assert.deepEqual(collected, [8, 7, 6, 5, 4])
  assert.equal(new Set(collected).size, collected.length)
})

test("invalid query parameters are rejected with 400", async () => {
  const badQueries = [
    "",
    "?q=",
    "?q=%20%20",
    `?q=${"a".repeat(MAX_EVENT_SEARCH_QUERY_CHARS + 1)}`,
    "?q=alpha&limit=0",
    `?q=alpha&limit=${MAX_EVENT_SEARCH_LIMIT + 1}`,
    "?q=alpha&limit=abc",
    "?q=alpha&limit=1.5",
    "?q=alpha&limit=",
    "?q=alpha&before=-1",
    "?q=alpha&before=abc",
    "?q=alpha&before=1.5",
    "?q=alpha&before=",
  ]
  for (const query of badQueries) {
    const reply = await call("GET", `/api/agent/events/search${query}`)
    assert.equal(reply.status, 400, query)
    assert.equal(typeof reply.json.error, "string", query)
    assert.notEqual(reply.json.error, "", query)
  }
})

test("non-GET and unknown events paths are rejected", async () => {
  const posted = await call("POST", "/api/agent/events/search?q=alpha")
  assert.equal(posted.status, 405)
  assert.equal(posted.headers.allow, "GET")

  for (const url of ["/api/agent/events/unknown", "/api/agent/events/search/extra"]) {
    const reply = await call("GET", url)
    assert.equal(reply.status, 404, url)
  }
})

test("hasMore and nextBefore remain accurate at MAX_EVENT_SEARCH_LIMIT", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-event-search-cap-"))
  const eventsFile = path.join(dir, "sessions", "main", "events.jsonl")
  await mkdir(path.dirname(eventsFile), { recursive: true })
  const total = MAX_EVENT_SEARCH_LIMIT + 1
  const lines = Array.from({ length: total }, (_, seq) =>
    `${eventLine({ type: "user_message", data: { text: `capneedle item ${String(seq).padStart(2, "0")}` } }, seq)}\n`,
  ).join("")
  await writeFile(eventsFile, lines, "utf8")
  const capped = createMemoryIndex({ agentHome: dir, eventsFile, warn: () => undefined })
  try {
    capped.importEvents()
    const run = async (url: string): Promise<Reply> => {
      let status = 0
      let payload = ""
      const response = {
        writableEnded: false,
        setHeader() { return response },
        writeHead(code: number) { status = code; return response },
        end(chunk?: string) { payload = typeof chunk === "string" ? chunk : ""; response.writableEnded = true; return response },
      }
      await handleApiRequest(fakeRequest("GET", url), response as unknown as ServerResponse, { memory: capped } as unknown as AppContext)
      return { status, json: payload === "" ? {} : JSON.parse(payload), headers: {} }
    }
    const first = await run(`/api/v1/agent/events/search?q=capneedle&limit=${MAX_EVENT_SEARCH_LIMIT}`)
    assert.equal(first.status, 200)
    assert.equal(first.json.hits.length, MAX_EVENT_SEARCH_LIMIT)
    assert.equal(first.json.hasMore, true)
    assert.equal(first.json.nextBefore, 1)
    const second = await run(`/api/v1/agent/events/search?q=capneedle&limit=${MAX_EVENT_SEARCH_LIMIT}&before=${first.json.nextBefore}`)
    assert.equal(second.status, 200)
    assert.deepEqual(second.json.hits.map((hit: { seq: number }) => hit.seq), [0])
    assert.equal(second.json.hasMore, false)
    assert.equal(second.json.nextBefore, null)
  } finally {
    capped.close()
    await rmTree(dir)
  }
})

test("snippets read as plain text instead of raw markdown or escaped JSON", async () => {
  const marked = await call("GET", `/api/v1/agent/events/search?q=snippetmark`)
  const markedHit = marked.json.hits.find((entry: { seq: number }) => entry.seq === 9)
  assert.ok(markedHit)
  assert.equal(markedHit.snippet, "标题 snippetmark 与 代码 和 链接 引用")

  const json = await call("GET", `/api/v1/agent/events/search?q=snippetjson`)
  const jsonHit = json.json.hits.find((entry: { seq: number }) => entry.seq === 10)
  assert.ok(jsonHit)
  assert.match(jsonHit.snippet, /待复核标题/u)
  assert.match(jsonHit.snippet, /snippetjson/u)
  assert.equal(jsonHit.snippet.includes("##"), false)
  assert.equal(jsonHit.snippet.includes("**"), false)
  assert.equal(jsonHit.snippet.includes("\\n"), false)

  const raw = await call("GET", `/api/v1/agent/events/search?q=snippetraw`)
  const rawHit = raw.json.hits.find((entry: { seq: number }) => entry.seq === 11)
  assert.ok(rawHit)
  assert.equal(rawHit.snippet, '第一行 第二行 "snippetraw" 加粗')

  const long = await call("GET", `/api/v1/agent/events/search?q=snippetlong`)
  const longHit = long.json.hits.find((entry: { seq: number }) => entry.seq === 12)
  assert.ok(longHit)
  assert.match(longHit.snippet, /snippetlong/u)
  assert.equal(longHit.snippet.includes("\\n"), false)
  assert.equal(longHit.snippet.includes("**"), false)
  assert.equal(longHit.snippet.includes("##"), false)
})
