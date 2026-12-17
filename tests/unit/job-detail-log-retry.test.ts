import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, pendingTimers, reply, requests, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

await loadApp()

const drawerUrl = new URL("../../src/web/public/job-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>

const JOB_ID = "20261208T191728Z-aaaaaa"

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as unknown as FakeElement
}

function log(): FakeElement {
  return node("job-detail-log")
}

function retries(): FakeElement[] {
  return log().querySelectorAll(".ui-retry") as FakeElement[]
}

async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function prepare(): void {
  drawer.closeJobDetail()
  resetTimers()
  resetRequests()
}

function pollTimers() {
  return pendingTimers().filter((timer) => timer.ms === 2000 || timer.ms === 10000)
}

function runningReply(lines = "step 1\n"): () => Record<string, unknown> {
  return () => reply({ job: { id: JOB_ID, state: "running" }, log: lines, lines: 1 })
}

function failingReply(): () => Record<string, unknown> {
  return () => reply({ error: "this job has no log left" }, 500)
}

test("a failed job read still arms the next poll instead of stopping the drawer for good", async () => {
  prepare()
  respondWith(failingReply())
  drawer.openJobDetail(JOB_ID)
  await settled()
  const armed = pollTimers()
  assert.equal(armed.length, 1, "the failure leaves exactly one poll behind")
  assert.equal(armed[0].ms, 10000, "the failed read backs off instead of hammering the route every 2 seconds")
  const asked = requests.length
  tick(10000)
  await settled()
  assert.equal(requests.length, asked + 1, "the poll really went back to the server")
  assert.equal(pollTimers().length, 1, "the second failure arms a third attempt rather than going quiet")
})

test("a failed job read paints the error line with a retry button", async () => {
  prepare()
  respondWith(failingReply())
  drawer.openJobDetail(JOB_ID)
  await settled()
  const buttons = retries()
  assert.equal(buttons.length, 1, "the failure line carries its own way out")
  assert.equal(String(buttons[0].tagName).toLowerCase(), "button", "the retry is a button, not a painted word")
  assert.equal(buttons[0].type, "button", "a plain button never submits a form")
  assert.equal(String(buttons[0].textContent), "重试")
  assert.equal(flatText(log()), "读不到这个 job 的日志 重试", "one line: the sentence and its control share the row")
})

test("a second failed poll keeps the same button instead of repainting it", async () => {
  prepare()
  respondWith(failingReply())
  drawer.openJobDetail(JOB_ID)
  await settled()
  const first = retries()[0]
  assert.ok(first !== undefined)
  tick(10000)
  await settled()
  assert.equal(retries()[0], first, "a retry that fails again leaves the button under the reader's focus")
})

test("the retry button asks the job route again and a good reply takes the button away", async () => {
  prepare()
  respondWith(failingReply())
  drawer.openJobDetail(JOB_ID)
  await settled()
  const handlers = (retries()[0].handlers.get("click") ?? []) as Array<() => void>
  assert.equal(handlers.length, 1, "the retry is wired")
  respondWith(() => reply({ job: { id: JOB_ID, state: "exited", code: 0 }, log: "all done\n", lines: 1 }))
  resetRequests()
  handlers[0]()
  await settled()
  assert.deepEqual(
    requests.map((call) => call.path),
    ["/api/v1/jobs/" + JOB_ID],
    "the retry reads this job's detail instead of waiting for the next tick",
  )
  assert.equal(retries().length, 0, "the failure line goes away once the log is readable")
  assert.equal(flatText(log()), "all done", "the log the user asked for is what the drawer shows")
})

test("a good reply puts the poll back on its 2 second beat", async () => {
  prepare()
  respondWith(failingReply())
  drawer.openJobDetail(JOB_ID)
  await settled()
  respondWith(runningReply("step 1\nstep 2\n"))
  const handlers = (retries()[0].handlers.get("click") ?? []) as Array<() => void>
  const clicked = handlers[0]
  assert.ok(clicked !== undefined)
  clicked()
  await settled()
  const armed = pollTimers()
  assert.equal(armed.length, 1)
  assert.equal(armed[0].ms, 2000, "the backoff is only for failures; a readable running job returns to 2 seconds")
})

test("a finished job stops polling", async () => {
  prepare()
  respondWith(() => reply({ job: { id: JOB_ID, state: "exited", code: 0 }, log: "all done\n", lines: 1 }))
  drawer.openJobDetail(JOB_ID)
  await settled()
  assert.equal(pollTimers().length, 0, "a job that is not running has nothing left to poll")
})

test("closing the drawer clears the armed poll", async () => {
  prepare()
  respondWith(runningReply())
  drawer.openJobDetail(JOB_ID)
  await settled()
  assert.equal(pollTimers().length, 1, "a running job keeps one poll armed")
  drawer.closeJobDetail()
  assert.deepEqual(pollTimers(), [], "a closed drawer leaves no job poll behind")
})
