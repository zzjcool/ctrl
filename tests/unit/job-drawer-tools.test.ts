import assert from "node:assert/strict"
import { test } from "node:test"
import {
  element,
  flatText,
  loadApp,
  reply,
  resetRequests,
  resetTimers,
  respondWith,
  type FakeElement,
} from "./app-module.ts"

await loadApp()

const drawerUrl = new URL("../../src/web/public/job-drawer.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>
const workersUrl = new URL("../../src/web/public/workers.js", import.meta.url).href
const workers = (await import(workersUrl)) as Record<string, any>

const JOB_ID = "20261209T031152Z-4aaabf"

function cellsOf(row: FakeElement): FakeElement[] {
  return (row.children as unknown[]).filter((child): child is FakeElement => {
    return Boolean(child) && typeof child === "object" && typeof (child as FakeElement).className === "string"
  })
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
  drawer.closeJobDrawer()
  resetTimers()
  resetRequests()
}

async function openWithLog(log: string): Promise<FakeElement> {
  prepare()
  respondWith(() => reply({ job: { id: JOB_ID, state: "running" }, log, lines: log.split("\n").length }))
  drawer.openJobDrawer(JOB_ID)
  await settled()
  const box = element("job-drawer-tools")
  assert.ok(box !== undefined, "index.html lost #job-drawer-tools")
  return box as unknown as FakeElement
}

function callsOf(box: FakeElement): FakeElement[] {
  return cellsOf(box).filter((cell) => cell.className === "job-drawer-tool")
}

test("a worker row shows the last line of the job output, clipped to sixty characters", () => {
  const long = "y".repeat(90)
  const row = rowOf({ id: JOB_ID, task: "修登录", state: "running", output: `step one\n${long}\n\n` })
  const out = cellNamed(row, "worker-out")
  assert.ok(out !== undefined, "a row with output carries the last line")
  assert.equal(out.textContent, `${long.slice(0, 59)}…`, "the shown line stops at sixty characters")
  assert.equal(out.title, long, "the title keeps the whole line")
  const short = rowOf({ id: JOB_ID, task: "修登录", state: "running", output: "step one\n→ bash: ls\n" })
  assert.equal(cellNamed(short, "worker-out")?.textContent, "→ bash: ls", "a short line is shown whole")
})

test("a worker row without output carries no output cell", () => {
  for (const output of ["", "   ", "\n\n", undefined]) {
    const row = rowOf({ id: JOB_ID, task: "修登录", state: "running", output })
    assert.equal(cellNamed(row, "worker-out"), undefined, `output ${JSON.stringify(output)} leaves the row bare`)
  }
})

test("the output cell keeps the whole line as its title", () => {
  const line = "→ bash: TZ=Asia/Shanghai node --experimental-strip-types --test tests/unit/x.test.ts"
  const row = rowOf({ id: JOB_ID, task: "修登录", state: "running", output: `a\nb\n${line}` })
  const out = cellNamed(row, "worker-out")
  assert.ok(out !== undefined, "the row shows the block's last line")
  assert.equal(out.textContent, `${line.slice(0, 59)}…`)
  assert.equal(out.title, line, "hovering the cell reads the line the job ended on")
})

test("a worker row prefers what the assistant said over the tool traffic around it", () => {
  const row = rowOf({
    id: JOB_ID,
    task: "修登录",
    state: "running",
    output: "→ bash: ls\n← ok\nassistant: 改好了",
  })
  const out = cellNamed(row, "worker-out")
  assert.ok(out !== undefined, "a job with an assistant line carries an output cell")
  assert.equal(out.textContent, "改好了", "the assistant line outranks the tool line after it")
  assert.equal(out.title, "改好了", "the title drops the prefix too")
})

test("a worker row falls back to the tool line when the job has not spoken", () => {
  const row = rowOf({ id: JOB_ID, task: "修登录", state: "running", output: "→ bash: ls\n← ok" })
  assert.equal(cellNamed(row, "worker-out")?.textContent, "← ok", "without an assistant line the last line still shows")
  const call = rowOf({ id: JOB_ID, task: "修登录", state: "running", output: "→ bash: ls" })
  assert.equal(cellNamed(call, "worker-out")?.textContent, "→ bash: ls", "a lone tool call is still worth a cell")
})

test("a worker row shows the newest assistant line once the job has spoken twice", () => {
  const row = rowOf({
    id: JOB_ID,
    task: "修登录",
    state: "running",
    output: "assistant: 先看代码\n→ read: /tmp/a.js\nassistant: 改好了",
  })
  assert.equal(cellNamed(row, "worker-out")?.textContent, "改好了", "the newest assistant line wins")
})

test("the drawer lists every tool call the log recorded, newest first", async () => {
  const box = await openWithLog(["→ bash: ls -la", "note", "→ read: /tmp/a.js", "→ edit: /tmp/b.js"].join("\r\n"))
  assert.equal(box.hidden, false, "a log with calls opens the tool section")
  assert.deepEqual(callsOf(box).map(flatText), ["edit /tmp/b.js", "read /tmp/a.js", "bash ls -la"])
})

test("a drawer whose log carries no tool call hides the tool section", async () => {
  const box = await openWithLog("plain line\nanother line")
  assert.equal(box.hidden, true, "nothing to list keeps the section out of the way")
  assert.deepEqual(callsOf(box), [])
})

test("the drawer shows the newest twenty calls and counts the rest", async () => {
  const log = Array.from({ length: 25 }, (_, index) => `→ bash: cmd-${index}`).join("\n")
  const box = await openWithLog(log)
  const rows = callsOf(box)
  assert.equal(rows.length, 20, "the section stops at twenty rows")
  assert.equal(flatText(rows[0] as FakeElement), "bash cmd-24", "the newest call leads")
  assert.equal(flatText(rows[19] as FakeElement), "bash cmd-5", "the twentieth row is still a call")
  const more = cellsOf(box).find((cell) => cell.className === "job-drawer-tool-more")
  assert.ok(more !== undefined, "the rest is counted")
  assert.equal(more.textContent, "还有 5 次调用")
})

test("a call with and a call without arguments are both read off the arrow", async () => {
  const box = await openWithLog(["→ read", "→ bash: ls -la"].join("\n"))
  const rows = callsOf(box)
  assert.equal(flatText(rows[0] as FakeElement), "bash ls -la", "the argument text follows the tool name")
  assert.equal(rows[0]?.title, "ls -la", "the whole argument text rides on the row")
  assert.equal(flatText(rows[1] as FakeElement), "read", "a bare call keeps its name and no argument")
  assert.equal(rows[1]?.title, "", "a bare call needs no title")
  assert.equal(cellNamed(rows[0] as FakeElement, "job-drawer-tool-name")?.textContent, "bash")
  assert.equal(cellNamed(rows[1] as FakeElement, "job-drawer-tool-name")?.textContent, "read")
})

test("a long argument is clipped on screen and kept whole in the title", async () => {
  const args = "a".repeat(100)
  const box = await openWithLog(`→ bash: ${args}`)
  const row = callsOf(box)[0] as FakeElement
  const shown = cellNamed(row, "job-drawer-tool-args")
  assert.ok(shown !== undefined, "the row carries its argument text")
  assert.equal(shown.textContent, `${"a".repeat(64)}…`, "the screen keeps sixty-four characters")
  assert.equal(row.title, args, "the title keeps every character")
})

test("opening a job clears the last head and hangs skeletons over meta and tools", async () => {
  await openWithLog("→ bash: ls\n")
  prepare()
  let release: (value: unknown) => void = () => {}
  respondWith(() => new Promise<unknown>((resolve) => { release = resolve }))
  drawer.openJobDrawer("20261209T999999Z-zzzzzz")
  assert.equal(element("job-drawer-title")?.textContent, "20261209T999999Z-zzzzzz", "the title is the new job, not the last one")
  assert.equal(element("job-drawer-task")?.textContent, "")
  assert.equal(element("job-drawer-badge")?.textContent, "")
  assert.equal(element("job-drawer-lines")?.textContent, "日志")
  const meta = element("job-drawer-meta") as unknown as FakeElement
  assert.ok(meta.querySelectorAll(".skeleton-line").length > 0, "the meta area carries a skeleton, not the last job's rows")
  const tools = element("job-drawer-tools") as unknown as FakeElement
  assert.equal(tools.hidden, false, "the tool section shows its skeleton while loading")
  assert.ok(tools.querySelectorAll(".skeleton-line").length > 0, "the tool area carries a skeleton too")
  release(reply({ job: { id: "20261209T999999Z-zzzzzz", state: "exited", startedAt: "2026-12-09T03:02:31Z" }, log: "done\n", lines: 1 }))
  await settled()
  const metaText = flatText(meta)
  assert.match(metaText, /2026-12-09 \d{2}:02:31/, "the start stamp reads in the absolute site format")
  assert.doesNotMatch(metaText, /AM|PM/, "no locale clock reaches the meta rows")
  assert.equal(meta.querySelectorAll(".skeleton-line").length, 0, "the skeleton leaves when the job lands")
})
