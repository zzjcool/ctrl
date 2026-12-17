import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const searchUrl = new URL("../../src/web/public/timeline-search.js", import.meta.url).href
const search = (await import(searchUrl)) as Record<string, any>
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function submitForm(): void {
  const handlers = node("timeline-search-form").handlers.get("submit") ?? []
  assert.ok(handlers.length > 0, "the search form has a submit handler")
  for (const handler of handlers) handler({ preventDefault: () => undefined })
}

function clickTarget(target: FakeElement): void {
  const handlers = target.handlers.get("click") ?? []
  assert.ok(handlers.length > 0, "the target has a click handler")
  for (const handler of handlers) handler({ target, preventDefault: () => undefined })
}

function setup(): number[] {
  const opened: number[] = []
  search.__resetTimelineSearchForTests()
  const wired = search.wireTimelineSearch({ openTimeline: (seq: number) => opened.push(seq) })
  assert.equal(wired, true, "the search panel wires once")
  resetRequests()
  respondWith(null)
  return opened
}

function hit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 11,
    ts: new Date(Date.now() - 60_000).toISOString(),
    type: "user_message",
    snippet: "the cache TTL",
    score: 1,
    ...overrides,
  }
}

test("the memory page carries the scope tabs, the search input and the standing error line", () => {
  const start = html.indexOf('data-work-page="memory"')
  const end = html.indexOf('data-work-page="observe"', start)
  const page = html.slice(start, end)
  assert.match(page, /class="memory-scope" role="tablist"/)
  assert.match(page, /id="memory-scope-memory"[^>]*role="tab"[^>]*aria-selected="true"[^>]*>记忆</)
  assert.match(page, /id="memory-scope-timeline"[^>]*role="tab"[^>]*aria-selected="false"[^>]*>对话</)
  assert.match(page, /id="drawer-search"/)
  assert.match(page, /id="timeline-search-form"/)
  assert.match(page, /id="timeline-search-query"[\s\S]*placeholder="搜历史对话…（Enter 搜索）"/)
  assert.match(page, /class="panel-empty" id="timeline-search-empty" hidden>输入关键词，回车搜全部对话</)
  assert.match(page, /class="panel-note is-fail" id="timeline-search-error" role="alert" hidden/)
  assert.match(page, /id="timeline-search-more"[^>]*hidden>加载更早命中</)
})

test("the search query is trimmed and sent encoded to the event search route", async () => {
  setup()
  node("timeline-search-query").value = "  A&B C/中  "
  respondWith(() => reply({ query: "A&B C/中", hits: [], hasMore: false, nextBefore: null }))
  submitForm()
  await settle()
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.path, "/api/v1/agent/events/search?q=A%26B%20C%2F%E4%B8%AD")
  assert.equal(requests[0]?.init.method, "GET")
})

test("hits show type, seq, time and snippet, and a click opens that timeline seq", async () => {
  const opened = setup()
  respondWith(() =>
    reply({
      query: "cache",
      hits: [
        hit({ seq: 11, type: "user_message", snippet: "you asked about cache" }),
        hit({ seq: 12, type: "assistant_message", snippet: "assistant cache reply" }),
        hit({ seq: 13, type: "tool_call", snippet: "tool read cache" }),
        hit({ seq: 14, type: "error", snippet: "cache failed" }),
      ],
      hasMore: false,
      nextBefore: null,
    }),
  )
  node("timeline-search-query").value = "cache"
  submitForm()
  await settle()
  const rows = node("timeline-search-hits").querySelectorAll(".timeline-search-hit") as FakeElement[]
  assert.equal(rows.length, 4)
  assert.equal(rows[0]?.tagName, "BUTTON")
  assert.equal(rows[0]?.type, "button")
  assert.match(flatText(rows[0]), /你/u)
  assert.match(flatText(rows[0]), /#11/u)
  assert.match(flatText(rows[0]), /the cache TTL|you asked about cache/u)
  assert.match(flatText(rows[1] as FakeElement), /助手/u)
  assert.match(flatText(rows[2] as FakeElement), /工具/u)
  assert.match(flatText(rows[3] as FakeElement), /记录/u)
  assert.equal(node("timeline-search-empty").hidden, true)
  clickTarget(rows[1] as FakeElement)
  assert.deepEqual(opened, [12])
})

test("more hits load with before and append to the list until hasMore is spent", async () => {
  setup()
  respondWith((call) => {
    if (String(call.path).includes("&before=")) {
      return reply({ query: "cache", hits: [hit({ seq: 5, snippet: "older hit" })], hasMore: false, nextBefore: null })
    }
    return reply({ query: "cache", hits: [hit({ seq: 20, snippet: "newer hit" })], hasMore: true, nextBefore: 20 })
  })
  node("timeline-search-query").value = "cache"
  submitForm()
  await settle()
  const more = node("timeline-search-more")
  assert.equal(more.hidden, false)
  assert.equal(flatText(more), "加载更早命中")
  clickTarget(more)
  await settle()
  assert.equal(requests.length, 2)
  assert.equal(requests[1]?.path, "/api/v1/agent/events/search?q=cache&before=20")
  const rows = node("timeline-search-hits").querySelectorAll(".timeline-search-hit") as FakeElement[]
  assert.equal(rows.length, 2)
  assert.match(flatText(rows[0] as FakeElement), /newer hit/u)
  assert.match(flatText(rows[1] as FakeElement), /older hit/u)
  assert.equal(node("timeline-search-more").hidden, true)
})

test("a search in flight paints skeleton hit rows with the searching line before any hit lands", async () => {
  setup()
  let settleReply: (value: unknown) => void = () => undefined
  respondWith(() => new Promise((resolve) => { settleReply = resolve }))
  node("timeline-search-query").value = "cache"
  submitForm()
  const hits = node("timeline-search-hits")
  const rows = hits.querySelectorAll(".timeline-search-skeleton") as FakeElement[]
  assert.equal(rows.length, 4, "four hit rows stand in for the results")
  assert.ok((hits.querySelectorAll(".skeleton-line") as FakeElement[]).length > 0, "the placeholder is built from the skeleton lines")
  assert.equal((hits.querySelectorAll(".timeline-search-time-skeleton") as FakeElement[]).length, 4, "each hit row keeps its time slot")
  assert.deepEqual(
    (hits.querySelectorAll(".skeleton-label") as FakeElement[]).map((label) => label.textContent),
    ["正在搜对话"],
    "the placeholder says what the wait is about",
  )
  assert.equal(node("timeline-search-empty").hidden, true, "a search in flight is not the empty sentence")
  settleReply(reply({ query: "cache", hits: [hit()], hasMore: false, nextBefore: null }))
  await settle()
  assert.deepEqual(hits.querySelectorAll(".timeline-search-skeleton") as FakeElement[], [], "the skeleton leaves with the hits")
  assert.equal((hits.querySelectorAll(".timeline-search-hit") as FakeElement[]).length, 1, "the real hit replaces the placeholder")
})

test("empty input shows the prompt, no result shows its own line, and whitespace sends nothing", async () => {
  setup()
  const empty = node("timeline-search-empty")
  assert.equal(empty.hidden, false)
  assert.equal(flatText(empty), "输入关键词，回车搜全部对话")
  node("timeline-search-query").value = "   "
  submitForm()
  await settle()
  assert.equal(requests.length, 0)
  assert.equal(flatText(empty), "输入关键词，回车搜全部对话")
  respondWith(() => reply({ query: "miss", hits: [], hasMore: false, nextBefore: null }))
  node("timeline-search-query").value = "miss"
  submitForm()
  await settle()
  assert.equal(requests.length, 1)
  assert.equal(empty.hidden, false)
  assert.equal(flatText(empty), "没有找到相关对话")
  assert.equal(node("timeline-search-error").hidden, true)
})

test("a failed search paints the standing error line and keeps the hits area usable", async () => {
  setup()
  respondWith(() => reply({ error: "搜索服务挂了" }, 500))
  node("timeline-search-query").value = "cache"
  submitForm()
  await settle()
  const error = node("timeline-search-error")
  assert.equal(error.hidden, false)
  assert.match(flatText(error), /搜索失败：搜索服务挂了/u)
  assert.equal(node("timeline-search-empty").hidden, true)
  assert.equal(node("timeline-search-more").hidden, true)
})

test("the scope tabs switch between the memory view and the timeline search view", () => {
  setup()
  const memoryTab = node("memory-scope-memory")
  const timelineTab = node("memory-scope-timeline")
  assert.equal(node("memory-view").hidden, false)
  assert.equal(node("timeline-search").hidden, true)
  assert.equal(memoryTab.getAttribute("aria-selected"), "true")
  assert.equal(timelineTab.getAttribute("aria-selected"), "false")
  clickTarget(timelineTab)
  assert.equal(node("memory-view").hidden, true)
  assert.equal(node("timeline-search").hidden, false)
  assert.equal(memoryTab.getAttribute("aria-selected"), "false")
  assert.equal(timelineTab.getAttribute("aria-selected"), "true")
  clickTarget(memoryTab)
  assert.equal(node("memory-view").hidden, false)
  assert.equal(node("timeline-search").hidden, true)
  assert.equal(memoryTab.getAttribute("aria-selected"), "true")
})
