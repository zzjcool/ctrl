import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const numberOfSource = sliceFrom("function numberOf(value) {", "const pad2")
const schedulerSource = sliceFrom("function applySchedulerMeta(data) {", "function applyContextMeta")
const headSource = sliceFrom("function updateHead", "function updateEmpty")

const countTextLine = (/const countText = [^\n]+/.exec(appJs) ?? [""])[0]
assert.ok(countTextLine.startsWith("const countText"), "app.js needs the shared counter guard that updateHead calls")

type Node = { hidden?: boolean; title?: string; textContent?: string; className?: string }

type Switch = { className: string; title: string; classList: { toggle: (name: string, force: boolean) => void } }

function switchNode(): Switch {
  const names = new Set(["side-row", "side-dev"])
  return {
    title: "",
    classList: {
      toggle(name: string, force: boolean) {
        if (force) names.add(name)
        else names.delete(name)
      },
    },
    get className() {
      return [...names].join(" ")
    },
    set className(value: string) {
      names.clear()
      for (const name of value.split(/\s+/)) if (name !== "") names.add(name)
    },
  }
}

type HeadEls = {
  name: Node
  events: Node
  workers: Node
  last: Node
  resume: Node
  devModeToggle: Switch
  devModeValue: Node
  proposalBlock: Node
  memoryItem: Node
  memoryValue: Node
  memoryBtnCount: Node
  memoryBtn: Node
  windowItem: Node
  windowValue: Node
  selfEditItem: Node
  selfEditValue: Node
  proposalsItem: Node
  proposalsValue: Node
  schedulerItem: Node
  schedulerValue: Node
}

function headHarness() {
  const els: HeadEls = {
    name: { textContent: "" },
    events: { textContent: "" },
    workers: { textContent: "", title: "" },
    last: { textContent: "", title: "" },
    resume: { hidden: true, title: "" },
    devModeToggle: switchNode(),
    devModeValue: { textContent: "" },
    proposalBlock: { hidden: true },
    memoryItem: { hidden: true },
    memoryValue: { textContent: "" },
    memoryBtnCount: { textContent: "" },
    memoryBtn: { title: "" },
    windowItem: { hidden: true, title: "" },
    windowValue: { textContent: "" },
    selfEditItem: { hidden: true, title: "" },
    selfEditValue: { textContent: "" },
    proposalsItem: { hidden: true, title: "" },
    proposalsValue: { textContent: "" },
    schedulerItem: { hidden: true, title: "" },
    schedulerValue: { textContent: "—" },
  }
  const state: Record<string, unknown> = {
    name: "",
    eventCount: 3,
    lastActivity: "",
    workerCount: 0,
    workersLoaded: true,
    resumePoint: null,
    memoryCount: null,
    windowChars: null,
    windowStart: null,
    selfEdit: null,
    proposalOpen: null,
    workersMax: null,
    scheduler: null,
    devMode: false,
    loaded: true,
  }
  const fakeDocument = { title: "" }

  const factory = new Function(
    "els",
    "state",
    "document",
    "resumeKind",
    "timeAgo",
    "absoluteTime",
    `${numberOfSource}\n${schedulerSource}\n${countTextLine}\n${headSource}\nreturn { applySchedulerMeta, updateHead }`,
  ) as (
    els: HeadEls,
    state: Record<string, unknown>,
    document: { title: string },
    resumeKind: () => string,
    timeAgo: (when: string) => string,
    absoluteTime: (when: string) => string,
  ) => { applySchedulerMeta: (data: unknown) => void; updateHead: () => void }

  const api = factory(els, state, fakeDocument, () => "", (when) => when, (when) => when)
  return { els, state, applySchedulerMeta: api.applySchedulerMeta, updateHead: api.updateHead }
}

function statusItem(id: string): string {
  const anchor = html.indexOf(`id="${id}"`)
  assert.ok(anchor > 0, `index.html is missing #${id}`)
  const open = html.lastIndexOf("<span", anchor)
  assert.ok(open >= 0, `index.html has no opening span for #${id}`)
  let depth = 0
  let cursor = open
  while (cursor < html.length) {
    const nextOpen = html.indexOf("<span", cursor)
    const nextClose = html.indexOf("</span>", cursor)
    assert.ok(nextClose > 0, `index.html has no closing tag for #${id}`)
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1
      cursor = nextOpen + 5
      continue
    }
    depth -= 1
    cursor = nextClose + 7
    if (depth === 0) return html.slice(open, cursor)
  }
  assert.fail(`index.html has no closing tag for #${id}`)
}

test("the scheduler line starts hidden in the header", () => {
  const item = statusItem("status-scheduler-item")
  assert.match(item, /hidden/, "the scheduler line must not take up room before it has something to say")
  const head = headHarness()
  head.updateHead()
  assert.equal(head.els.schedulerItem.hidden, true)
  assert.match(appJs, /applyQueueMeta\(data\)\n  applySchedulerMeta\(data\)/, "the snapshot poll must feed the scheduler line")
})

test("a paused scheduler shows the total it is judged against, not the cached one", () => {
  const head = headHarness()
  head.applySchedulerMeta({
    scheduler: {
      paused: true,
      reason: "daily token budget is spent",
      todayTokens: 1_130_402,
      todayBillableTokens: 227_636,
      budget: 1_000_000,
    },
  })
  head.updateHead()
  assert.equal(head.els.schedulerItem.hidden, false)
  assert.equal(head.els.schedulerValue.textContent, "自己找活干已暂停：今日预算 0.23M/1.00M（含缓存共 1.13M）")
  assert.doesNotMatch(
    String(head.els.schedulerValue.textContent),
    /1\.13M\/1\.00M/,
    "the bar must not divide the cached total by the billable budget",
  )
  assert.match(String(head.els.schedulerItem.title), /0\.23M/)
  assert.match(String(head.els.schedulerItem.title), /1\.00M/)
  assert.match(String(head.els.schedulerItem.title), /1\.13M/, "the cached total must stay visible in the tooltip")
  assert.match(String(head.els.schedulerItem.title), /daily token budget is spent/, "the bar must carry the pause reason")
})

test("the cached total stays readable next to the billed one", () => {
  const head = headHarness()
  head.applySchedulerMeta({
    scheduler: { paused: true, reason: "daily token budget is spent", todayTokens: 1_130_402, todayBillableTokens: 227_636, budget: 1_000_000 },
  })
  head.updateHead()
  const line = String(head.els.schedulerValue.textContent)
  assert.match(line, /0\.23M/, "the billed spend must be the numerator")
  assert.match(line, /1\.13M/, "the cached total must still be on the line")
  assert.equal(line.includes("NaN"), false)
})

test("a reason-less pause still renders the budget line", () => {
  const head = headHarness()
  head.applySchedulerMeta({ scheduler: { paused: true, reason: null, todayTokens: 2_500_000, todayBillableTokens: 500_000, budget: 1_000_000 } })
  head.updateHead()
  assert.equal(head.els.schedulerItem.hidden, false)
  assert.equal(head.els.schedulerValue.textContent, "自己找活干已暂停：今日预算 0.50M/1.00M（含缓存共 2.50M）")
})

test("an old service without the billable total falls back to the number it sends", () => {
  const head = headHarness()
  head.applySchedulerMeta({ scheduler: { paused: true, reason: null, todayTokens: 2_500_000, budget: 1_000_000 } })
  head.updateHead()
  const line = String(head.els.schedulerValue.textContent)
  assert.equal(line, "自己找活干已暂停：今日预算 2.50M/1.00M")
  assert.equal(/NaN|undefined|null/.test(line), false, "a missing billable total must not leak into the bar")
  assert.match(headSource, /todayBillableTokens/, "the bar must read the billable total")
  assert.match(appJs, /todayBillableTokens:\s*numberOf\(scheduler\.todayBillableTokens\)/, "the snapshot must carry the billable total")
})

test("a running scheduler keeps the line out of the bar entirely", () => {
  const head = headHarness()
  head.applySchedulerMeta({
    scheduler: { paused: true, reason: "daily token budget is spent", todayTokens: 1_130_402, todayBillableTokens: 227_636, budget: 1_000_000 },
  })
  head.updateHead()
  assert.equal(head.els.schedulerItem.hidden, false)

  head.applySchedulerMeta({ scheduler: { paused: false, reason: null, todayTokens: 1_130_402, todayBillableTokens: 227_636, budget: 1_000_000 } })
  head.updateHead()
  assert.equal(head.els.schedulerItem.hidden, true, "an unpaused scheduler must not leave an empty line behind")
  assert.equal(head.els.schedulerValue.textContent, "自己找活干已暂停：今日预算 0.23M/1.00M（含缓存共 1.13M）", "a hidden line must not be rewritten")
})

test("an old service without the scheduler field stays silent", () => {
  const head = headHarness()
  head.applySchedulerMeta({ session: { eventCount: 3 }, jobs: { running: 0, max: 2 } })
  head.updateHead()
  assert.equal(head.els.schedulerItem.hidden, true)
  assert.equal(head.els.schedulerValue.textContent, "—", "a missing payload must not scribble over the bar")

  head.applySchedulerMeta(undefined)
  head.applySchedulerMeta(null)
  head.applySchedulerMeta({ scheduler: null })
  head.updateHead()
  assert.equal(head.els.schedulerItem.hidden, true)
})

test("a malformed scheduler payload never throws", () => {
  for (const payload of ["paused", 42, [], { paused: "yes" }, { scheduler: "nope" }, { scheduler: [] }]) {
    const head = headHarness()
    assert.doesNotThrow(() => head.applySchedulerMeta(payload))
    assert.doesNotThrow(() => head.updateHead())
    assert.equal(head.els.schedulerItem.hidden, true)
  }
})

test("a payload without numeric totals falls back to zero instead of NaN", () => {
  const head = headHarness()
  head.applySchedulerMeta({ scheduler: { paused: true, reason: "daily token budget is spent" } })
  head.updateHead()
  assert.equal(head.els.schedulerValue.textContent, "自己找活干已暂停：今日预算 0.00M/0.00M")
  assert.equal(String(head.els.schedulerValue.textContent).includes("NaN"), false)
})

test("the scheduler line adds no polling of its own", () => {
  const schedulerUses = appJs.split("applySchedulerMeta").length - 1
  assert.equal(schedulerUses, 2, "applySchedulerMeta must only be defined once and called from the snapshot apply")
  assert.equal(/setInterval/g.test(schedulerSource), false, "the scheduler line must ride the existing refresh loop")
})
