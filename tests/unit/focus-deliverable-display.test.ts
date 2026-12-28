import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, reply, resetRequests, respondWith, type FakeElement } from "./app-module.ts"
import type { FetchCall } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>
const detailInfo = (await import(new URL("../../src/web/public/focus-detail-info.js", import.meta.url).href)) as Record<string, any>

const FOCUS_ID = "foc-deliverable-display-1"
const UPDATED_AT = "2026-12-27T13:50:50.206Z"

function clipPanel(value: string, max: number): string {
  const chars = Array.from(value)
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : value
}

function longDeliverable(): string {
  return [
    "HKV=HorizonKV（MIT，新建<2天）：LLM 分层 KV 缓存。",
    "",
    "机制：冷 KV 用 `int8+fp16` scale 分块（2×，有损），GPU 仅留 sink+hot+检索窗；实际落盘约 1.7–2.3×。",
    `长 URL：https://example.com/${"segment-".repeat(30)}`,
    `特殊字符：<script>alert("x")</script> & < > " ' 结尾标记 TAIL-完整尾部`,
  ].join("\n")
}

function longEvidence(): string[] {
  return [
    "证据一：仓库 https://github.com/ashhart/HKV 克隆于 /tmp/hkv-research/HKV；main/commit 74eb907a6f14e17ca92e47c0c6422dbfbc6301f3；尾部 EVIDENCE-TAIL-1",
    "证据二：README.md:7 的 51.83 MiB vs 25.00 GiB=493.9× 是 Active full-attention GPU KV 口径；尾部 EVIDENCE-TAIL-2",
    "证据三：palimpsest/mlx_x0/qwen4_hkv.py:1187-1206 对称 int8 量化+fp16 scale；尾部 EVIDENCE-TAIL-3",
    "证据四：scripts/bench_cuda_mla.py --tokens 16384 --layers 2 --sbox-size 8；尾部 EVIDENCE-TAIL-4",
    "证据五：pytest tests/test_qbox.py -k 'not torch' 10 passed；尾部 EVIDENCE-TAIL-5",
    "证据六：短",
    "证据七：收尾检查 74eb907a6f14e17ca92e47c0c6422dbfbc6301f3；尾部 EVIDENCE-TAIL-7",
  ]
}

function baseItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: FOCUS_ID,
    text: `任务全文第一行\n${"很长的任务正文。".repeat(40)}任务尾部`,
    title: "交付产物完整显示",
    state: "open",
    updatedAt: UPDATED_AT,
    parent: null,
    children: [],
    blockedBy: [],
    jobs: [],
    questions: [],
    checks: [],
    ...extra,
  }
}

function panelItem(item: Record<string, unknown>): Record<string, unknown> {
  const out = { ...item }
  if (typeof item.deliverable === "string") out.deliverable = clipPanel(item.deliverable, 120)
  if (Array.isArray(item.evidence)) out.evidence = item.evidence.map((entry) => (typeof entry === "string" ? clipPanel(entry, 40) : entry))
  if (Array.isArray(item.jobs)) {
    out.jobs = item.jobs.map((job: any) => (job && typeof job.task === "string" ? { ...job, task: clipPanel(job.task, 48) } : job))
  }
  return out
}

function fullEventView(item: Record<string, unknown>): Record<string, unknown> {
  return {
    ...item,
    goal: typeof item.text === "string" ? item.text : "",
    usage: { calls: 2, promptTokens: 1000, completionTokens: 200, cachedTokens: 0, steps: 3 },
    model: "test-model",
    messages: [],
    activity: [],
    limits: {},
  }
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function body(): FakeElement {
  return nodes("focus-detail-body")
}

function flat(node: FakeElement): FakeElement[] {
  const out: FakeElement[] = []
  for (const child of (node.children as FakeElement[]) ?? []) {
    if (!child || typeof child.className !== "string") continue
    out.push(child)
    out.push(...flat(child))
  }
  return out
}

function byClass(node: FakeElement, name: string): FakeElement[] {
  return flat(node).filter((child) => child.className.split(/\s+/).includes(name))
}

function first(node: FakeElement, name: string): FakeElement | undefined {
  return byClass(node, name)[0]
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, stopPropagation: () => undefined, ...event })
}

function settled(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

async function settleAsync(): Promise<void> {
  for (let index = 0; index < 16; index += 1) await settled()
}

function clickRow(id: string): void {
  const lists = ["focus-list", "focus-run", "focus-wait", "focus-review", "focus-unread-list", "focus-done-list"]
  for (const listId of lists) {
    const list = element(listId)
    if (!list) continue
    const row = (list.children as FakeElement[]).find((entry) => entry && entry.dataset && entry.dataset.id === id)
    if (row === undefined) continue
    fire(list, "click", { target: row })
    return
  }
  throw new Error(`no row for ${id}`)
}

function prepare(panelItems: Array<Record<string, unknown>>, detailItems: Record<string, Record<string, unknown>>, events: Record<string, Record<string, unknown>>): void {
  drawer.closeFocusDetail()
  if (!(store.state.focusFetched instanceof Map)) store.state.focusFetched = new Map()
  store.state.focusFetched.clear()
  resetRequests()
  respondWith((call: FetchCall) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: panelItems, unreadCount: 0, finishedTotal: 0 })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    if (call.path.includes("/events")) {
      const id = decodeURIComponent(call.path.split("/")[4] ?? "")
      const view = events[id]
      if (call.path.startsWith(`/api/v1/focus/${id}/events`)) return reply(view ?? {})
    }
    const detailMatch = /^\/api\/v1\/focus\/([^/?]+)$/u.exec(call.path)
    if (detailMatch !== null && call.init.method === "GET") {
      const id = decodeURIComponent(detailMatch[1])
      const item = detailItems[id]
      return item === undefined ? reply({}, 404) : reply({ item })
    }
    return reply({})
  })
}

async function openDetail(id: string): Promise<void> {
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "panel loaded")
  clickRow(id)
  await settleAsync()
}

function section(key: string): FakeElement {
  const found = flat(body()).find((node) => node.dataset && node.dataset.section === key)
  assert.ok(found, `section ${key} is drawn`)
  return found
}

test("detailData prefers the full stream deliverable and evidence over the trimmed panel summary", () => {
  const deliverable = longDeliverable()
  const evidence = longEvidence()
  const source = { id: FOCUS_ID, state: "done", updatedAt: UPDATED_AT, deliverable: clipPanel(deliverable, 120), evidence: evidence.map((entry) => clipPanel(entry, 40)) }
  const extra = { ...source, deliverable, evidence, updatedAt: UPDATED_AT }
  const data = detailInfo.detailData(source, extra)
  assert.equal(data.deliverable, deliverable, "the stream's full deliverable wins on the same timestamp")
  assert.deepEqual(data.evidence, evidence, "the stream's full evidence wins on the same timestamp")
  const newer = { ...source, updatedAt: "2026-12-27T14:00:00.000Z", deliverable: "新交付" }
  assert.equal(detailInfo.detailData(newer, extra).deliverable, "新交付", "a strictly newer source still wins")
  assert.deepEqual(detailInfo.detailData({ id: FOCUS_ID, state: "done", updatedAt: UPDATED_AT }, extra).deliverable, deliverable, "an empty source falls back to the stream")
})

test("an actor detail renders the complete deliverable and evidence and copies the untouched API text", async () => {
  const deliverable = longDeliverable()
  const evidence = longEvidence()
  const full = baseItem({ actorState: "done", actorStatus: "hibernated", deliverable, evidence })
  const panel = panelItem(full)
  prepare([panel], { [FOCUS_ID]: full }, { [FOCUS_ID]: fullEventView(full) })
  const scope = globalThis as unknown as Record<string, any>
  const original = scope.navigator
  let copied = ""
  scope.navigator = { clipboard: { writeText: async (text: string) => { copied = text } } }
  try {
    await openDetail(FOCUS_ID)
    const block = first(body(), "focus-detail-deliverable")
    assert.ok(block, "deliverable block is drawn")
    const text = flatText(block)
    const html = String(block?.innerHTML)
    assert.ok(text.includes("TAIL-完整尾部") || html.includes("TAIL-完整尾部"), "the full deliverable tail is visible in the DOM")
    assert.ok(text.includes("1.7–2.3×") || html.includes("1.7–2.3×"), "the middle of the deliverable is visible, not just the first 120 chars")
    assert.equal(text.includes("…") || html.includes("…"), false, "no silent ellipsis truncation remains in the deliverable")
    const rows = byClass(body(), "focus-detail-evidence")
    assert.equal(rows.length, evidence.length)
    assert.ok(String(rows[0]?.innerHTML).includes("EVIDENCE-TAIL-1"), "evidence items render their full text")
    assert.ok(String(rows[6]?.innerHTML).includes("EVIDENCE-TAIL-7"), "the last evidence item keeps its tail after opening")
    const copy = first(section("deliverable"), "fd-section-copy")
    assert.ok(copy, "deliverable has a copy action")
    fire(copy as FakeElement, "click")
    await settleAsync()
    assert.equal(copied, deliverable, "copy takes the complete raw deliverable, not DOM preview text")
  } finally {
    scope.navigator = original
    drawer.closeFocusDetail()
  }
})

test("a legacy detail fetches the single read, keeps full fields across panel refreshes, and opens the full job task", async () => {
  const deliverable = longDeliverable()
  const evidence = longEvidence()
  const task = `很长的 worker 任务 ${"t".repeat(90)} JOB-TASK-TAIL`
  const job = { id: "job-1", state: "exited", task }
  const full = baseItem({ deliverable, evidence, jobs: [job] })
  const panel = panelItem(full)
  prepare([panel], { [FOCUS_ID]: full }, {})
  try {
    await openDetail(FOCUS_ID)
    assert.ok(String(first(section("deliverable"), "focus-detail-deliverable")?.innerHTML).includes("TAIL-完整尾部"), "legacy single read fills the deliverable")
    assert.ok(String(byClass(section("evidence"), "focus-detail-evidence")[3]?.innerHTML).includes("EVIDENCE-TAIL-4"), "legacy single read fills the evidence")
    const taskNode = first(section("jobs"), "focus-detail-job-task")
    assert.ok(taskNode, "the job detail carries a full task node")
    assert.equal(String(taskNode?.textContent), task, "the job task is full, not clipped at 48 chars")
    prepare([panel], { [FOCUS_ID]: full }, {})
    assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
    await settleAsync()
    assert.ok(String(first(section("deliverable"), "focus-detail-deliverable")?.innerHTML).includes("TAIL-完整尾部"), "a later panel refresh does not re-truncate the deliverable")
    assert.ok(String(byClass(section("evidence"), "focus-detail-evidence")[3]?.innerHTML).includes("EVIDENCE-TAIL-4"), "a later panel refresh does not re-truncate the evidence")
    const folded = section("fold")
    assert.ok(String(first(folded, "ui-fold-body")?.innerHTML).includes("任务尾部"), "the task fold keeps the whole task text")
  } finally {
    drawer.closeFocusDetail()
  }
})

test("evidence folds past four rows with an accessible toggle and expands to the full items", async () => {
  const deliverable = longDeliverable()
  const evidence = longEvidence()
  const full = baseItem({ actorState: "done", actorStatus: "hibernated", deliverable, evidence })
  prepare([panelItem(full)], { [FOCUS_ID]: full }, { [FOCUS_ID]: fullEventView(full) })
  try {
    await openDetail(FOCUS_ID)
    const list = first(section("evidence"), "focus-detail-list")
    assert.ok(list, "evidence list exists")
    assert.equal(list?.id, `focus-evidence-list-${FOCUS_ID}`)
    const rows = byClass(section("evidence"), "focus-detail-evidence")
    assert.equal(rows.slice(4).every((row) => row.hidden), true, "rows past four start folded")
    const more = first(section("evidence"), "fd-evidence-more")
    assert.ok(more, "the evidence fold has a clear toggle")
    assert.equal(more?.tagName, "BUTTON", "the toggle is a native keyboard-reachable button")
    assert.equal(more?.getAttribute("aria-expanded"), "false")
    assert.equal(more?.getAttribute("aria-controls"), list?.id, "the toggle names the list it controls")
    fire(more as FakeElement, "click")
    assert.equal(more?.getAttribute("aria-expanded"), "true")
    assert.equal(more?.textContent, "收起证据")
    assert.equal(rows.slice(4).every((row) => row.hidden === false), true, "expanding reveals every evidence item")
    fire(more as FakeElement, "click")
    assert.equal(more?.getAttribute("aria-expanded"), "false")
    assert.equal(rows.slice(4).every((row) => row.hidden), true, "collapsing folds the tail again")
  } finally {
    drawer.closeFocusDetail()
  }
})

test("html-looking and dangerous links in a deliverable never become markup and copy keeps the raw source", async () => {
  const raw = `\n## 安全 & 转义\n\n<img src=x onerror="alert(1)">\n<script>alert(2)</script>\n[bad](javascript:alert(3))\n\n\`inline-code\` ${"长正文".repeat(600)}\n结尾 RAW-TAIL\n`
  const full = baseItem({ deliverable: raw, evidence: ["<b>证据</b> & 文本", "第二条"] })
  prepare([panelItem(full)], { [FOCUS_ID]: full }, {})
  const scope = globalThis as unknown as Record<string, any>
  const original = scope.navigator
  let copied = ""
  scope.navigator = { clipboard: { writeText: async (text: string) => { copied = text } } }
  try {
    await openDetail(FOCUS_ID)
    const block = first(body(), "focus-detail-deliverable")
    assert.ok(block, "deliverable block exists")
    const html = String(block?.innerHTML)
    assert.ok(!html.includes("<script"), "script tags never become markup")
    assert.ok(!html.includes("<img"), "image tags never become markup")
    assert.ok(!html.includes("href=\"javascript:"), "javascript links are not emitted as anchors")
    assert.ok(!html.includes("<a "), "dangerous links stay plain text")
    assert.ok(html.includes("&lt;script&gt;"), "dangerous html is escaped and still readable")
    assert.ok(html.includes("结尾 RAW-TAIL"), "the full long body and tail render")
    assert.ok(html.includes("<code>"), "markdown inside the deliverable still renders")
    const copy = first(section("deliverable"), "fd-section-copy")
    fire(copy as FakeElement, "click")
    await settleAsync()
    assert.equal(copied, raw, "copy keeps the exact raw deliverable including leading and trailing whitespace")
    const row = byClass(section("evidence"), "focus-detail-evidence")[0] as FakeElement
    assert.ok(!String(row.innerHTML).includes("<b>"), "evidence html is escaped too")
    assert.ok(String(row.innerHTML).includes("&lt;b&gt;证据&lt;/b&gt; &amp; 文本"), "evidence text stays readable")
  } finally {
    scope.navigator = original
    drawer.closeFocusDetail()
  }
})
