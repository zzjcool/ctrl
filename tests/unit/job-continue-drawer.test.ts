import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { element, flatText, loadApp, reply, requests, resetRequests, resetTimers, respondWith, type FakeElement } from "./app-module.ts"
import { webDir } from "./app-source.ts"

await loadApp()

const drawerUrl = new URL("../../src/web/public/job-drawer.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>

const JOB_ID = "20261209T043012Z-b7c1de"
const NEXT_ID = "20261209T044500Z-91ea02"

function indexHtml(): string {
  return readFileSync(path.join(webDir, "index.html"), "utf8")
}

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as unknown as FakeElement
}

function box(): FakeElement {
  return node("job-drawer-continue")
}

function field(): FakeElement {
  return node("job-drawer-continue-input")
}

function send(): FakeElement {
  return node("job-drawer-continue-send")
}

function note(): FakeElement {
  return node("job-drawer-continue-note")
}

function click(): void {
  const handlers = (send().handlers.get("click") ?? []) as Array<() => void>
  assert.equal(handlers.length, 1, "the 继续 button is wired exactly once")
  handlers[0]()
}

async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function prepare(): void {
  drawer.closeJobDrawer()
  resetTimers()
  resetRequests()
  respondWith(null)
}

function jobReply(state: string, extra: Record<string, unknown> = {}): () => Record<string, unknown> {
  return () => reply({ job: { id: JOB_ID, state, ...extra }, log: "step 1\n", lines: 1 })
}

async function openOn(state: string): Promise<void> {
  prepare()
  respondWith(jobReply(state))
  drawer.openJobDrawer(JOB_ID)
  await settled()
}

test("the drawer markup owns the continue area, hidden until a job has stopped", () => {
  const html = indexHtml()
  for (const id of ["job-drawer-continue", "job-drawer-continue-input", "job-drawer-continue-note", "job-drawer-continue-send"]) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html lost #${id}`)
  }
  assert.match(html, /id="job-drawer-continue"[^>]*hidden/, "the continue area starts out hidden")
  assert.match(html, /id="job-drawer-continue-send"[^>]*>继续</, "the control names the act it starts")
  assert.match(html, /<textarea[^>]*id="job-drawer-continue-input"/, "a message needs more than one line")
  assert.match(html, /for="job-drawer-continue-input"/, "the label names the field it belongs to")
})

test("an exited job gets the continue area, with no note and a message field", async () => {
  await openOn("exited")
  assert.equal(box().hidden, false, "the job has stopped, so there is something to continue")
  field().value = "看一下日志"
  assert.equal(field().value, "看一下日志", "the message is typed into its own field")
  assert.equal(note().hidden, true, "a fresh drawer says nothing about failing")
  assert.equal(flatText(note()), "")
})

test("a failed job gets it too, and so does a stopped one", async () => {
  await openOn("failed")
  assert.equal(box().hidden, false, "a failed job is still continuable")
  await openOn("killed")
  assert.equal(box().hidden, false, "a job the user stopped is the #49 case: it must offer 继续")
  await openOn("lost")
  assert.equal(box().hidden, false, "a lost job has no live process to wait for")
})

test("a running job hides the continue area instead of earning a 409", async () => {
  await openOn("running")
  assert.equal(box().hidden, true, "the server refuses a running job, so the drawer does not offer it")
  assert.equal(field().value, "", "nothing is left to type into")
})

test("a queued job hides it as well, because the server refuses queued jobs too", async () => {
  await openOn("queued")
  assert.equal(box().hidden, true, "queued is the other state isStoppableState refuses")
  assert.equal(note().hidden, true)
})

test("the continue button posts the typed message to the job's continue route", async () => {
  await openOn("exited")
  respondWith(() => reply({ state: "queued" }))
  resetRequests()
  field().value = "  接着把测试跑完  "
  click()
  await settled()
  assert.deepEqual(
    requests.map((call) => call.path),
    ["/api/v1/jobs/" + JOB_ID + "/continue"],
    "one POST, to this job's continue action",
  )
  assert.equal(requests[0]?.init.method, "POST")
  assert.deepEqual(requests[0]?.init.body, JSON.stringify({ message: "接着把测试跑完" }), "the body carries the message the route reads")
})

test("an empty message is refused in the drawer, so no empty POST leaves it", async () => {
  await openOn("exited")
  resetRequests()
  field().value = "   "
  click()
  await settled()
  assert.deepEqual(requests, [], "a blank message is not worth a round trip")
  assert.equal(note().hidden, false, "the drawer says what is missing instead of doing nothing")
  assert.equal(note().textContent, "先写要它接着做什么")
})

test("a 409 shows the server's reason where the user is typing", async () => {
  await openOn("exited")
  const reason = `job ${JOB_ID} has no pi session to continue (delegate a fresh job instead)`
  respondWith(() => reply({ error: reason }, 409))
  field().value = "接着做"
  click()
  await settled()
  assert.equal(note().hidden, false, "the refusal is on the page, not only in a toast")
  assert.equal(note().textContent, reason, "the server's own words reach the reader")
  assert.equal(box().hidden, false, "a refusal keeps the area open so the message can be fixed")
  assert.equal(field().value, "接着做", "the typed message survives the refusal")
  assert.equal(send().disabled, false, "the button is not left busy after a failure")
})

test("a 400 shows its reason the same way, so a rejected body is not a mystery", async () => {
  await openOn("exited")
  const reason = "continue requires a non-empty message"
  respondWith(() => reply({ error: reason }, 400))
  field().value = "x"
  click()
  await settled()
  assert.equal(note().textContent, reason, "the 400 reason is shown verbatim too")
})

test("a reason carried under `reason` is shown as well as one under `error`", async () => {
  await openOn("exited")
  respondWith(() => reply({ reason: "runner refused: no session left" }, 409))
  field().value = "x"
  click()
  await settled()
  assert.equal(note().textContent, "runner refused: no session left")
})

test("a failure with no reason still says 继续失败 instead of showing nothing", async () => {
  await openOn("exited")
  respondWith(() => reply({}, 500))
  field().value = "x"
  click()
  await settled()
  assert.match(note().textContent, /^继续失败/)
  assert.equal(note().hidden, false)
})

test("a good continue moves the drawer onto the job it started", async () => {
  await openOn("exited")
  respondWith((call) => {
    if (call.path.endsWith("/continue")) return reply({ id: NEXT_ID, state: "queued" })
    return reply({ job: { id: NEXT_ID, state: "running" }, log: "continued\n", lines: 1 })
  })
  resetRequests()
  field().value = "接着做"
  click()
  await settled()
  assert.deepEqual(
    requests.map((call) => call.path),
    ["/api/v1/jobs/" + JOB_ID + "/continue", "/api/v1/jobs/" + NEXT_ID],
    "the drawer follows the job the continue started",
  )
  assert.equal(node("job-drawer-title").textContent, NEXT_ID, "the reader is watching the continuation, not the parent")
  assert.equal(box().hidden, true, "the new job is running, so there is nothing to continue")
  assert.equal(field().value, "", "the sent message left the box")
})

test("opening another job clears a refusal left by the one before it", async () => {
  await openOn("exited")
  respondWith(() => reply({ error: "job is still running" }, 409))
  field().value = "x"
  click()
  await settled()
  assert.equal(note().textContent, "job is still running")
  await openOn("failed")
  assert.equal(note().hidden, true, "the previous job's refusal does not follow the reader")
  assert.equal(note().textContent, "")
  assert.equal(field().value, "", "and neither does its half-typed message")
})

test("a job that starts running takes the area away on the next poll", async () => {
  await openOn("exited")
  assert.equal(box().hidden, false)
  prepare()
  respondWith(jobReply("running"))
  drawer.openJobDrawer(JOB_ID)
  await settled()
  assert.equal(box().hidden, true, "the state is read on every paint, not once at open")
})
