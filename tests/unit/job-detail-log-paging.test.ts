import assert from "node:assert/strict"
import { test } from "node:test"
import { ensureElement, isElement, loadApp, pendingTimers, reply, requests, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

await loadApp()

const drawerUrl = new URL("../../src/web/public/job-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>

const JOB_ID = "20261209T031500Z-page02"
const TAIL = "tail " + "t".repeat(395) + "\n"
const OLD = "older " + "o".repeat(394) + "\n"

function node(id: string): FakeElement {
  return ensureElement(id) as unknown as FakeElement
}

function log(): FakeElement {
  return node("job-detail-log")
}

function hint(): FakeElement {
  return node("job-detail-hint")
}

function earlier(): FakeElement[] {
  return hint().querySelectorAll(".ui-retry") as FakeElement[]
}

async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function scrollable(inner: FakeElement): FakeElement {
  let top = 0
  Object.defineProperty(inner, "scrollHeight", {
    configurable: true,
    get: () => Math.max(1, inner.children.filter(isElement).length) * 200,
  })
  Object.defineProperty(inner, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: unknown) => {
      top = Number(value)
    },
  })
  inner.clientHeight = 100
  top = 0
  return inner
}

function lines(): string[] {
  return log().children.filter(isElement).map((child) => String(child.textContent ?? ""))
}

function prepare(): void {
  drawer.closeJobDetail()
  resetTimers()
  resetRequests()
  scrollable(log())
}

function detail(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { log: text, lines: 40, tail: "", offset: 0, hasMore: true, truncated: true, ...extra }
}

function pagedReply(more: string, state = "exited"): (call: { path: string }) => unknown {
  const job = { id: JOB_ID, state, code: state === "running" ? null : 0 }
  return (call) => {
    if (call.path.includes("?offset=")) return reply({ job, ...detail(more, { offset: TAIL.length, truncated: false, hasMore: false }) })
    return reply({ job, ...detail(TAIL) })
  }
}

async function openTail(): Promise<void> {
  drawer.openJobDetail(JOB_ID)
  await settled()
}

async function loaded(): Promise<void> {
  await openTail()
  log().scrollTop = 0
  const buttons = earlier()
  assert.equal(buttons.length, 1, "the fixture offers a way back")
  const handlers = (buttons[0].handlers.get("click") ?? []) as Array<() => void>
  handlers[0]()
  await settled()
}

test("a truncated log offers a loading control, and a whole log does not", async () => {
  prepare()
  respondWith(() => reply({ job: { id: JOB_ID, state: "exited", code: 0 }, ...detail(TAIL) }))
  await openTail()
  assert.equal(String(hint().textContent), "只显示末尾", "the hint stops claiming the log only lives in the job dir")
  assert.equal(earlier().length, 1, "there is a way to ask for what came before")
  assert.equal(String(earlier()[0].textContent), "加载更早")
  assert.equal(earlier()[0].type, "button", "a plain button never submits a form")

  prepare()
  respondWith(() => reply({ job: { id: JOB_ID, state: "exited", code: 0 }, ...detail(TAIL, { truncated: false, hasMore: false }) }))
  await openTail()
  assert.equal(earlier().length, 0, "a log that fits offers nothing to load")
  assert.equal(String(hint().textContent), "")
})

test("clicking the control prepends the earlier page instead of replacing the tail", async () => {
  prepare()
  respondWith(pagedReply(OLD))
  log().scrollTop = 0
  await openTail()
  const handlers = (earlier()[0].handlers.get("click") ?? []) as Array<() => void>
  handlers[0]()
  await settled()
  assert.deepEqual(
    requests.map((call) => call.path),
    ["/api/v1/jobs/" + JOB_ID, "/api/v1/jobs/" + JOB_ID, "/api/v1/jobs/" + JOB_ID + "?offset=" + TAIL.length],
    "the click re-reads the tail to make sure it is still the same log, then asks for the chars before it",
  )
  assert.deepEqual(lines(), [OLD.trim(), TAIL.trim()], "the new page sits in front and the old text is still there")
  assert.equal(earlier().length, 0, "the server said there was nothing older, so the control goes away")
})

test("the reader keeps the line they were looking at when a page lands on top", async () => {
  prepare()
  respondWith(pagedReply(OLD))
  await openTail()
  log().scrollTop = 200
  const handlers = (earlier()[0].handlers.get("click") ?? []) as Array<() => void>
  handlers[0]()
  await settled()
  assert.equal(log().scrollTop, 400, "the scroll offset grows by exactly the height that was inserted above")
})

test("a running job keeps the loaded pages while the tail is unchanged", async () => {
  prepare()
  respondWith(pagedReply(OLD, "running"))
  await loaded()
  const painted = log().children.slice()
  const asked = requests.length
  tick(2000)
  await settled()
  assert.equal(requests.length, asked + 1, "the poll really ran")
  assert.deepEqual(log().children, painted, "the pages the reader loaded survive the poll")
  assert.equal(pendingTimers().length, 1, "the running job is still on its beat")
})

test("a tail that changed brings the drawer back to the end and says so", async () => {
  prepare()
  respondWith(pagedReply(OLD, "running"))
  await loaded()
  const fresh = TAIL + "brand new output\n"
  respondWith(() =>
    reply({ job: { id: JOB_ID, state: "running", code: null }, ...detail(fresh) }),
  )
  tick(2000)
  await settled()
  assert.deepEqual(lines(), [TAIL.trim(), "brand new output"], "stale pages are dropped rather than piling up out of order")
  assert.equal(String(hint().textContent), "日志有更新，已回到末尾", "the reader is told why their pages went away")
  assert.equal(earlier().length, 1, "the way back is still offered")
  assert.equal(log().scrollTop, log().scrollHeight, "the drawer lands at the new end")
})
