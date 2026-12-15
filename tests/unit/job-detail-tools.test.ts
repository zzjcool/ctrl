import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import {
  element,
  ensureElement,
  flatText,
  isElement,
  loadApp,
  reply,
  resetRequests,
  resetTimers,
  respondWith,
  tick,
  type FakeElement,
} from "./app-module.ts"
import { moduleText, webDir } from "./app-source.ts"

await loadApp()

const drawerUrl = new URL("../../src/web/public/job-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>
const workersUrl = new URL("../../src/web/public/workers.js", import.meta.url).href
const workers = (await import(workersUrl)) as Record<string, any>

const JOB_ID = "20261209T031152Z-4aaabf"

function cellsOf(row: FakeElement): FakeElement[] {
  return (row.children as unknown[]).filter((child): child is FakeElement => isElement(child))
}

function cellNamed(row: FakeElement, className: string): FakeElement | undefined {
  return cellsOf(row).find((cell) => cell.className.split(/\s+/).includes(className))
}

function rowOf(job: Record<string, unknown>): FakeElement {
  return workers.workerItemEl(job) as FakeElement
}

async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function prepare(): void {
  drawer.closeJobDetail()
  resetTimers()
  resetRequests()
}

function logNode(): FakeElement {
  const box = element("job-detail-log")
  assert.ok(box !== undefined, "index.html lost #job-detail-log")
  return box as unknown as FakeElement
}

async function openWithLog(log: string, extra: Record<string, unknown> = {}): Promise<FakeElement> {
  prepare()
  respondWith(() => reply({ job: { id: JOB_ID, state: "running", ...extra }, log, lines: log.split("\n").length }))
  drawer.openJobDetail(JOB_ID)
  await settled()
  return logNode()
}

function toolCards(box: FakeElement): FakeElement[] {
  return box.querySelectorAll(".tool") as FakeElement[]
}

function toolName(card: FakeElement): string {
  return String(card.querySelector(".tool-name")?.textContent ?? "")
}

function toolPre(card: FakeElement): string {
  return String(card.querySelector(".tool-pre")?.textContent ?? "")
}

function argKeys(card: FakeElement): string[] {
  return card.querySelectorAll(".tool-arg-key").map((node) => String(node.textContent))
}

function argVals(card: FakeElement): string[] {
  return card.querySelectorAll(".tool-arg-val").map((node) => String(node.textContent))
}

test("a worker row shows the server's last line, clipped to sixty characters", () => {
  const long = "y".repeat(90)
  const row = rowOf({ id: JOB_ID, task: "修登录", state: "running", lastLine: long })
  const out = cellNamed(row, "worker-out")
  assert.ok(out !== undefined, "a row whose job carries a last line shows it")
  assert.equal(out.textContent, `${long.slice(0, 59)}…`, "the shown line stops at sixty characters")
  assert.equal(out.title, long, "the title keeps the whole line")
  const short = rowOf({ id: JOB_ID, task: "修登录", state: "running", lastLine: "→ bash: ls" })
  assert.equal(cellNamed(short, "worker-out")?.textContent, "→ bash: ls", "a short line is shown whole")
})

test("a worker row without a last line carries no output cell", () => {
  for (const lastLine of ["", undefined, null]) {
    const row = rowOf({ id: JOB_ID, task: "修登录", state: "running", lastLine })
    assert.equal(cellNamed(row, "worker-out"), undefined, `lastLine ${JSON.stringify(lastLine)} leaves the row bare`)
  }
})

test("the output cell keeps the whole line as its title", () => {
  const line = "→ bash: TZ=Asia/Shanghai node --experimental-strip-types --test tests/unit/x.test.ts"
  const row = rowOf({ id: JOB_ID, task: "修登录", state: "running", lastLine: line })
  const out = cellNamed(row, "worker-out")
  assert.ok(out !== undefined, "the row shows the line the server picked")
  assert.equal(out.textContent, `${line.slice(0, 59)}…`)
  assert.equal(out.title, line, "hovering the cell reads the line the job ended on")
})

test("a worker row shows the assistant line the server picked, prefix dropped", () => {
  const row = rowOf({
    id: JOB_ID,
    task: "修登录",
    state: "running",
    lastLine: "改好了",
    output: "→ bash: ls\n← ok\nassistant: 改好了",
  })
  const out = cellNamed(row, "worker-out")
  assert.ok(out !== undefined, "a job with an assistant line carries an output cell")
  assert.equal(out.textContent, "改好了", "the row does not re-read the log to find it")
  assert.equal(out.title, "改好了")
})

test("the detail page renders the log as a timeline instead of a raw pre block", () => {
  const html = readFileSync(path.join(webDir, "index.html"), "utf8")
  assert.match(html, /<div class="job-detail-log" id="job-detail-log" aria-label="job 时间线"><\/div>/, "the timeline is a div, not a pre")
  assert.doesNotMatch(html, /id="job-detail-tools"/, "the old plain list is gone")
  assert.doesNotMatch(html, /<pre class="job-detail-log/, "the raw log block is gone")
  const source = moduleText("job-detail.js")
  assert.match(source, /from "\.\/cards\.js"/, "the detail page reuses the conversation cards")
  assert.match(source, /createCardFor\(/, "tool cards come from cards.js")
  assert.match(source, /callInto\(/, "calls use the conversation card filler")
  assert.match(source, /resultInto\(/, "results use the conversation card filler")
  assert.doesNotMatch(source, /TOOL_LIST_MAX|job-detail-tool/, "no second plain tool renderer survives")
  const styles = readFileSync(path.join(webDir, "styles.css"), "utf8")
  const task = /\.job-detail-task \{([^}]*)\}/.exec(styles)
  assert.ok(task !== null, "styles.css owns the task rule")
  assert.match(task[1] as string, /font-size: var\(--text-small\)/, "the task description reads at normal body-small size")
  assert.doesNotMatch(task[1] as string, /font-size: var\(--text-micro\)/, "the task description is no longer micro text")
})

test("a log with calls and results becomes chronological conversation-style tool cards", async () => {
  const box = await openWithLog([
    "pi prompt: started",
    "→ bash: cd /root && npm test",
    "← all green",
    "assistant: 改好了，测试通过了。",
    "→ read: /tmp/a.js",
    "← file body",
  ].join("\n"))
  const cards = toolCards(box)
  assert.deepEqual(cards.map(toolName), ["bash", "read"], "cards stay in log order, oldest first")
  assert.deepEqual(argKeys(cards[0] as FakeElement), ["command"], "a bash command is shown as a labelled argument")
  assert.deepEqual(argVals(cards[0] as FakeElement), ["cd /root && npm test"])
  assert.equal((cards[0] as FakeElement).dataset.state, "ok")
  const details = (cards[0] as FakeElement).querySelector(".tool-out")
  assert.ok(details !== null, "the output sits inside the card's disclosure")
  const head = details.querySelector(".disclosure-head")
  assert.equal(head?.getAttribute("aria-expanded"), "false", "the output stays folded until asked for")
  assert.equal(toolPre(cards[0] as FakeElement), "all green")
  assert.equal(toolPre(cards[1] as FakeElement), "file body")
  const kinds = cellsOf(box).map((child) => child.className)
  assert.equal(kinds[0], "job-detail-line", "plain log text stays readable in order")
  assert.equal(kinds[1], "tool")
  assert.ok(kinds.includes("row-body row-agent job-detail-entry"), "assistant text keeps the conversation prose wrapper")
  const prose = box.querySelector(".row-body")?.querySelector(".prose")
  assert.match(String(prose?.innerHTML ?? ""), /改好了/, "assistant text goes through the markdown renderer")
  assert.equal(cellsOf(box).some((child) => child.tagName.toLowerCase() === "pre"), false, "no raw log pre sits at the top level")
  assert.equal(cards[1]?.querySelector(".tool-out")?.querySelector(".disclosure-head")?.getAttribute("aria-expanded"), "false")
})

test("a log with thinking, calls and assistant text keeps every content type in order", async () => {
  const box = await openWithLog([
    "thinking: 先看看文件",
    "→ bash: ls",
    "← a.ts",
    "thinking: 再改一下",
    "assistant: 改好了，测试通过了。",
  ].join("\n"))
  const blocks = box.querySelectorAll(".thinking") as FakeElement[]
  assert.equal(blocks.length, 2, "each thinking line becomes a foldable thinking block")
  assert.deepEqual(
    blocks.map((block) => String(block.querySelector(".thinking-label")?.textContent)),
    ["思考", "思考"],
    "thinking blocks use the conversation label",
  )
  assert.deepEqual(
    blocks.map((block) => String(block.querySelector(".thinking-text")?.textContent)),
    ["先看看文件", "再改一下"],
    "thinking text reaches the folded body",
  )
  for (const toggle of box.querySelectorAll(".thinking-title") as FakeElement[]) {
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "a settled thinking block rests folded")
  }
  const kinds = cellsOf(box).map((child) => child.className)
  assert.equal(kinds[0], "row-body row-agent job-detail-entry", "thinking is the first entry")
  assert.equal(kinds[1], "tool", "the tool card keeps its chronological place")
  assert.equal(kinds[2], "row-body row-agent job-detail-entry", "the second thinking block stays in order")
  assert.equal(kinds[3], "row-body row-agent job-detail-entry", "assistant text keeps the conversation prose wrapper")
  const prose = box.querySelectorAll(".prose") as FakeElement[]
  assert.equal(prose.length, 1, "only the assistant entry carries prose")
  assert.match(String(prose[0]?.innerHTML ?? ""), /改好了/, "assistant text goes through the markdown renderer")
})

test("tool results pair FIFO with calls, and pending calls stay running", async () => {
  const box = await openWithLog([
    '→ bash: {"command":"pwd","cwd":"/tmp"}',
    "→ bash: echo two",
    "← /tmp",
    "← two",
    "→ read: /tmp/wait.js",
  ].join("\n"))
  const cards = toolCards(box)
  assert.deepEqual(cards.map(toolName), ["bash", "bash", "read"])
  assert.deepEqual(argKeys(cards[0] as FakeElement), ["command", "cwd"], "JSON args keep their labelled keys")
  assert.deepEqual(argVals(cards[0] as FakeElement), ["pwd", "/tmp"])
  assert.equal(toolPre(cards[0] as FakeElement), "/tmp", "the first result belongs to the first call")
  assert.equal(toolPre(cards[1] as FakeElement), "two", "the second result belongs to the second call")
  assert.equal((cards[2] as FakeElement).dataset.state, "running", "a call without a result is still running")
  assert.equal(toolPre(cards[2] as FakeElement), "", "a pending call has no fake output")
})

test("an unmatched result and an empty log still render readable timeline entries", async () => {
  const box = await openWithLog("← stray output")
  const cards = toolCards(box)
  assert.equal(cards.length, 1)
  assert.equal(toolName(cards[0] as FakeElement), "tool")
  assert.equal((cards[0] as FakeElement).dataset.state, "ok")
  assert.equal(toolPre(cards[0] as FakeElement), "stray output")

  const empty = await openWithLog("")
  assert.equal(toolCards(empty).length, 0)
  assert.equal(empty.querySelector(".job-detail-line")?.textContent, "(还没有输出)")
})

test("view_image cards reuse the conversation image card", async () => {
  const box = await openWithLog('→ view_image: {"path":"/tmp/shot.png"}\n← attached /tmp/shot.png — you will see it')
  const card = toolCards(box)[0] as FakeElement
  const image = card.querySelector(".tool-image")
  assert.ok(image !== null, "the inline image host comes from cards.js")
  assert.equal(image.getAttribute("data-image-src"), "/api/v1/image?path=%2Ftmp%2Fshot.png")
})

test("a multi-line assistant summary renders as one markdown block", async () => {
  const box = await openWithLog(
    ["assistant: ## 已完成", "  ", "  - 第一项", "  - 第二项", "→ bash: ls", "← ok"].join("\n"),
  )
  const entries = cellsOf(box).filter((child) => String(child.className).includes("job-detail-entry"))
  assert.equal(entries.length, 1, "continuation lines stay in the one assistant entry")
  const prose = entries[0]?.querySelector(".prose")
  assert.match(String(prose?.innerHTML ?? ""), /<h2>已完成<\/h2>/, "the heading renders as a heading")
  assert.match(String(prose?.innerHTML ?? ""), /<li>第一项<\/li>/, "list items stay list items")
  assert.equal(toolCards(box).length, 1, "the tool call after the summary still renders")
})

test("a collapsed legacy assistant summary splits into a bounded heading, prose and lists", async () => {
  const legacy = `## 已完成（本轮只读复核，未重做未改动） ${"说明文字。".repeat(40)} - 第一项 - 第二项 ## [证据] - 证据一`
  const box = await openWithLog(`assistant: ${legacy}`)
  const html = String(box.querySelector(".prose")?.innerHTML ?? "")
  assert.match(html, /<h2>已完成（本轮只读复核，未重做未改动）<\/h2>/, "the leading heading stops at its clause")
  assert.ok((html.match(/<h2>/g) ?? []).length >= 2, "each collapsed section heading is its own heading")
  assert.ok(html.includes("<li>第一项</li>"), "collapsed list items come back as list items")
  assert.doesNotMatch(html, /<h2>[^<]{160,}<\/h2>/, "no heading swallows the whole summary")
})

test("a collapsed legacy outcome breaks its result items and keeps inline code whole", async () => {
  const legacy = `本轮全部通过：CR grep 10.12.1.18:80 exit=0、pod init_env.sh grep RMQ_APISERVER_HOST="10.12.1.18:80" exit=0、/api/health HTTP 200 ok。本轮只读，未改文件、未重启或重建、无 commit。控制面状态 \`{"status":"ok","agent":"main"}\` 正常。`
  const box = await openWithLog(`assistant: ${legacy}`)
  const html = String(box.querySelector(".prose")?.innerHTML ?? "")
  assert.match(html, /exit=0、<br>pod init_env\.sh/, "result items break onto their own lines")
  assert.match(html, /<br>本轮只读/, "sentences break onto their own lines")
  assert.ok(html.includes("<code>{&quot;status&quot;:&quot;ok&quot;,&quot;agent&quot;:&quot;main&quot;}</code>"), "inline code stays one span")
})

test("the task shows the workdir lead and the more control stays a quiet button", () => {
  const css = readFileSync(path.join(webDir, "work.css"), "utf8")
  const task = /\.job-detail-task \{([^}]*)\}/.exec(css)
  assert.ok(task !== null, "work.css owns the task clamp")
  assert.match(task[1] as string, /-webkit-line-clamp: 8/, "the collapsed task keeps the workdir paragraph whole")
  assert.match(task[1] as string, /max-height: none/, "no height cap cuts the clamped lines")
  const more = /\.job-detail-task-more \{([^}]*)\}/.exec(css)
  assert.ok(more !== null, "work.css owns the more button")
  assert.match(more[1] as string, /color: var\(--fg-muted\)/, "the more button is secondary text, not link red")
  assert.match(more[1] as string, /text-decoration: none/, "the more button carries no link underline")
  assert.match(more[1] as string, /border: 1px solid var\(--line\)/, "the more control reads as a quiet button")
})

test("a long task clamps with a more button that expands and collapses it", async () => {
  prepare()
  const task = ensureElement("job-detail-task") as unknown as FakeElement
  const more = ensureElement("job-detail-task-more") as unknown as FakeElement
  task.clientHeight = 60
  task.scrollHeight = 300
  respondWith(() => reply({ job: { id: JOB_ID, state: "exited", task: "很长的工作任务" }, log: "done", lines: 1 }))
  drawer.openJobDetail(JOB_ID)
  await settled()
  assert.equal(task.textContent, "很长的工作任务")
  assert.equal(task.classList.contains("is-expanded"), false)
  assert.equal(more.hidden, false, "an overflowing task shows the more button")
  assert.equal(more.textContent, "展开全文")
  for (const handler of more.handlers.get("click") ?? []) handler({ target: more })
  assert.equal(task.classList.contains("is-expanded"), true)
  assert.equal(more.textContent, "收起")
  for (const handler of more.handlers.get("click") ?? []) handler({ target: more })
  assert.equal(task.classList.contains("is-expanded"), false)
  assert.equal(more.textContent, "展开全文")
})

test("steer and error lines keep their readable conversation wrappers", async () => {
  const box = await openWithLog(["↪ steer: 继续跑测试", "ctrl: 连接断开"].join("\n"))
  const system = box.querySelector(".row-system")
  assert.ok(system !== null)
  assert.match(flatText(system), /继续跑测试/)
  const error = box.querySelector(".err-line")
  assert.ok(error !== null)
  assert.match(flatText(error), /连接断开/)
})

test("a running poll with the same log reuses the timeline and keeps an open output open", async () => {
  const log = ["→ bash: ls", "← ok"].join("\n")
  const box = await openWithLog(log)
  const card = toolCards(box)[0] as FakeElement
  const details = card.querySelector(".tool-out") as FakeElement
  const head = details.querySelector(".disclosure-head") as FakeElement
  for (const handler of head.handlers.get("click") ?? []) handler({ target: head })
  assert.equal(details.getAttribute("data-disclosure-open"), "true", "the reader opened the output")
  respondWith(() => reply({ job: { id: JOB_ID, state: "running" }, log, lines: 2 }))
  tick(2000)
  await settled()
  assert.equal(toolCards(box)[0], card, "the same log does not rebuild cards on every poll")
  assert.equal(toolCards(box)[0]?.querySelector(".tool-out")?.getAttribute("data-disclosure-open"), "true", "an output the reader opened stays open")
})

test("opening a job clears the last head and hangs skeletons over meta and log", async () => {
  await openWithLog("→ bash: ls\n← ok\n")
  prepare()
  let release: (value: unknown) => void = () => {}
  respondWith(() => new Promise<unknown>((resolve) => { release = resolve }))
  const nextId = "20261209T999999Z-zzzzzz"
  drawer.openJobDetail(nextId)
  assert.equal(element("work-name")?.textContent, nextId, "the head names the new job, not the last one")
  assert.equal(element("job-detail-task")?.textContent, "")
  assert.equal(element("job-detail-badge")?.textContent, "")
  assert.equal(element("job-detail-lines")?.textContent, "日志")
  const meta = ensureElement("job-detail-meta") as unknown as FakeElement
  assert.ok(meta.querySelectorAll(".skeleton-line").length > 0, "the meta area carries a skeleton, not the last job's rows")
  const box = logNode()
  assert.ok(box.querySelectorAll(".skeleton-line").length > 0, "the timeline carries a skeleton while loading")
  assert.match(flatText(box), /读取中…/)
  assert.equal(element("job-detail-tools"), undefined, "the old tools box no longer exists")
  release(reply({ job: { id: nextId, state: "exited", startedAt: "2026-12-09T03:02:31Z", code: 0 }, log: "done\n", lines: 1 }))
  await settled()
  const metaText = flatText(meta)
  assert.match(metaText, /2026-12-09 \d{2}:02:31/, "the start stamp reads in the absolute site format")
  assert.doesNotMatch(metaText, /AM|PM/, "no locale clock reaches the meta rows")
  assert.equal(meta.querySelectorAll(".skeleton-line").length, 0, "the skeleton leaves when the job lands")
  assert.equal(box.querySelector(".job-detail-line")?.textContent, "done")
  assert.equal(box.querySelectorAll(".skeleton-line").length, 0, "the timeline skeleton leaves too")
})
