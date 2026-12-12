import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { documentHandlersOf, element, fakeElement, flatText, loadApp, reply, requests, resetRequests, resetTimers, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const drawerModule = (await import(new URL("../../src/web/public/proposal-detail.js", import.meta.url).href)) as Record<string, any>
const memoryModule = (await import(new URL("../../src/web/public/memory-drawer.js", import.meta.url).href)) as Record<string, any>
const cardsModule = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>
const overlayUrl = new URL("../../src/web/public/overlay.js", import.meta.url).href
const overlayModule = (await import(overlayUrl)) as Record<string, any>

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  const match = new RegExp(`${escaped} \\{([^}]*)\\}`).exec(css)
  assert.ok(match !== null, `${selector} has no rule`)
  return match[1] as string
}

function mediaBody(css: string, query: string): string {
  const at = css.indexOf(`@media ${query} {`)
  assert.notEqual(at, -1, `@media ${query} is missing`)
  const open = css.indexOf("{", at)
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1
    else if (css[index] === "}") {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

test("job ids in prose and on job cards are real buttons the delegation still owns", async () => {
  const parent = fakeElement("a11y-prose-host", "div")
  cardsModule.appendTextWithJobLinks(parent, "看 20261124T100000Z-aaaaaa 这个 job")
  const kids = (parent.children ?? []) as FakeElement[]
  const link = kids.find((kid) => String(kid.className).includes("job-id"))
  assert.ok(link !== undefined, "the prose job id is drawn")
  assert.equal(link.tagName, "BUTTON")
  assert.equal((link as unknown as { type?: string }).type, "button")
  assert.equal((link.dataset as Record<string, string>).jobId, "20261124T100000Z-aaaaaa")
  assert.equal(link.title, "查看这个 job")

  const card = cardsModule.createJobCard("delegate")
  cardsModule.registerJob(card, "20261124T100000Z-bbbbbb")
  assert.equal(card.idEl.tagName, "BUTTON", "the card head id is a button before it gains is-link")
  assert.equal(card.idEl.type, "button")
  assert.match(card.idEl.className, /is-link/)
  assert.equal(card.idEl.dataset.jobId, "20261124T100000Z-bbbbbb")
})

test("the unlock gate is the one focusable shell; the detail views are pages, not dialogs", () => {
  const html = read("index.html")
  const at = html.indexOf('id="auth-drawer"')
  assert.notEqual(at, -1, "#auth-drawer exists")
  assert.match(html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1), /tabindex="-1"/, "#auth-drawer can take the opening focus")
  for (const id of ["proposal-detail", "job-detail", "focus-detail"]) {
    const found = html.indexOf(`id="${id}"`)
    assert.notEqual(found, -1, `#${id} exists`)
    const tag = html.slice(html.lastIndexOf("<", found), html.indexOf(">", found) + 1)
    assert.doesNotMatch(tag, /role="dialog"/, `#${id} is a page inside the column, not a dialog`)
    assert.doesNotMatch(tag, /tabindex="-1"/, `#${id} takes no opening focus of its own`)
  }
  assert.equal((html.match(/role="dialog"/g) ?? []).length, 2, "two modals are left: the unlock gate and the preview")
  assert.equal(html.includes('id="drawer"'), false, "the memory overlay is gone")
  for (const id of ["focus-detail-backdrop", "job-detail-backdrop", "proposal-detail-backdrop"]) {
    assert.equal(html.includes(`id="${id}"`), false, `no ${id}: a detail view raises no scrim`)
  }
  assert.match(html, /id="proposal-view-detail"[\s\S]*?aria-controls="proposal-body"/)
  assert.match(html, /id="proposal-view-timeline"[\s\S]*?aria-controls="proposal-timeline"/)
  assert.match(html, /id="proposal-body" role="tabpanel"/)
  assert.match(html, /id="proposal-timeline" role="tabpanel"/)
})

test("proposal tabs rove their tabindex and answer the arrow keys", () => {
  const state = store.state as Record<string, any>
  const detail = node("proposal-view-detail")
  const timelineTab = node("proposal-view-timeline")
  respondWith(null)
  resetRequests()
  drawerModule.openProposalDetail("p-tabs")
  assert.equal(state.proposalView, "detail")
  assert.equal((detail as unknown as { tabIndex?: number }).tabIndex, 0)
  assert.equal((timelineTab as unknown as { tabIndex?: number }).tabIndex, -1)
  assert.equal(detail.getAttribute("aria-selected"), "true")

  let focused = false
  ;(timelineTab as unknown as { focus: () => void }).focus = () => {
    focused = true
  }
  const press = (tab: FakeElement, key: string): void => {
    for (const handler of tab.handlers.get("keydown") ?? []) handler({ key, preventDefault: () => undefined })
  }
  press(detail, "ArrowRight")
  assert.equal(state.proposalView, "timeline", "ArrowRight moves to the timeline tab")
  assert.equal((detail as unknown as { tabIndex?: number }).tabIndex, -1)
  assert.equal((timelineTab as unknown as { tabIndex?: number }).tabIndex, 0)
  assert.equal(timelineTab.getAttribute("aria-selected"), "true")
  assert.equal(focused, true, "the newly selected tab takes the focus")
  press(timelineTab, "ArrowLeft")
  assert.equal(state.proposalView, "detail", "ArrowLeft moves back")
  assert.equal((detail as unknown as { tabIndex?: number }).tabIndex, 0)
  drawerModule.closeProposalDetail()
})

test("End jumps to the latest, and only a real overlay holds it back", () => {
  const timeline = node("timeline")
  let prevented = 0
  const pressEnd = (): void => {
    const event = {
      key: "End",
      target: timeline,
      metaKey: false,
      ctrlKey: false,
      preventDefault: () => {
        prevented += 1
      },
    }
    for (const handler of documentHandlersOf("keydown")) handler(event)
  }
  respondWith(null)
  drawerModule.openProposalDetail("p-end")
  pressEnd()
  assert.equal(prevented, 1, "a detail view is a page, so End still jumps")
  const open = prevented
  const gate = overlayModule.createOverlay({ surface: fakeElement("a11y-gate-surface") })
  gate.open()
  pressEnd()
  assert.equal(prevented, open, "a real overlay leaves the timeline alone")
  gate.close()
  drawerModule.closeProposalDetail()
})

function memoryRows(): FakeElement[] {
  const list = node("memory-list")
  return (((list.children ?? []) as unknown[]).filter((child) => typeof child === "object" && child !== null) as FakeElement[])
}

function delText(): string {
  const row = memoryRows()[0] as FakeElement
  const button = (row.querySelectorAll(".memory-del") as FakeElement[])[0] as FakeElement
  return flatText(button)
}

function clickDel(target: FakeElement): void {
  for (const handler of node("memory-list").handlers.get("click") ?? []) handler({ target })
}

function armTarget(): FakeElement {
  const row = memoryRows()[0] as FakeElement
  return (row.querySelectorAll(".memory-del") as FakeElement[])[0] as FakeElement
}

test("an armed memory delete forgets itself after the timeout and when the page closes", async () => {
  const state = store.state as Record<string, any>
  app.closeWork()
  drawerModule.closeProposalDetail()
  app.__resetMemoryDrawerForTests()
  state.memories = [{ id: "mem-armed", text: "要删的记忆", kind: "fact", createdAt: "2026-12-08T09:00:00.000Z", importance: 0.5, state: "raw", pinned: false }]
  state.memoriesLoaded = true
  state.memoriesError = ""
  memoryModule.wireMemoryDrawer({ refreshMemories: () => false, refreshPanel: () => false })
  resetTimers()
  resetRequests()
  respondWith(null)
  app.renderMemories()
  assert.equal(memoryModule.ARMED_DELETE_MS, 5000)

  clickDel(armTarget())
  await settle()
  assert.equal(delText(), "确认删除")
  assert.equal(requests.length, 0)
  tick(memoryModule.ARMED_DELETE_MS)
  await settle()
  assert.equal(delText(), "删除", "the second click is only armed inside the window")

  clickDel(armTarget())
  await settle()
  assert.equal(delText(), "确认删除")
  assert.equal(requests.length, 0, "re-arming still sends nothing")
  app.openWork("memory")
  app.closeWork()
  app.renderMemories()
  assert.equal(delText(), "删除", "closing the page disarms the pending delete")
  respondWith(() => reply({ deleted: "mem-armed" }))
})

test("tap targets reach 44px without growing their painted boxes where the walk asked", () => {
  const ui = read("ui.css")
  assert.match(ruleBody(ui, ".ui-fold > summary"), /min-height: 44px/)
  assert.match(ruleBody(ui, ".ui-fold > summary"), /display: flex/)
  assert.match(ruleBody(ui, ".ui-fold > summary"), /align-items: center/)

  const work = read("work.css")
  assert.match(ruleBody(work, ".focus-answered-toggle"), /min-height: 44px/)
  assert.match(ruleBody(work, ".focus-answered-toggle"), /display: flex/)
  assert.match(ruleBody(work, ".recent-jobs-toggle"), /min-height: 44px/)
  assert.match(ruleBody(work, ".recent-jobs-toggle"), /display: flex/)
  assert.match(ruleBody(work, ".focus-detail-evidence-open,\n.focus-detail-job-open"), /min-height: 44px/)

  const styles = read("styles.css")
  assert.match(ruleBody(styles, ".worker-stop"), /min-height: 44px/)
  const phone = mediaBody(styles, "(max-width: 900px)")
  assert.match(ruleBody(phone, ".icon-btn"), /width: 44px/)
  assert.match(ruleBody(phone, ".icon-btn"), /height: 44px/)
  const humpBox = ruleBody(phone, ".bar .panel-toggle")
  assert.match(humpBox, /width: 180px/)
  const humpHeight = Number(/height: (\d+)px/.exec(humpBox)?.[1])
  assert.equal(humpHeight, 24, "the toggle draws the hump's own 24px box")
  const humpPad = ruleBody(phone, ".panel-toggle::after")
  const padStep = Number(/inset: 0 0 (-?\d+)px/.exec(humpPad)?.[1])
  assert.ok(Number.isFinite(padStep), "the hump's press pad steps out of the drawn box")
  assert.ok(humpHeight - padStep >= 44, `the hump's press pad reaches ${humpHeight - padStep}px, a thumb needs 44`)

  const narrow = mediaBody(styles, "(max-width: 620px)")
  const sendLabel = ruleBody(narrow, ".btn-send-label")
  assert.doesNotMatch(sendLabel, /display: none/, "the send label stays readable by assistive tech on the phone")
  assert.match(sendLabel, /width: 0/)
  assert.match(sendLabel, /clip-path: inset\(50%\)/)

  const memory = read("memory.css")
  for (const selector of [".memory-history", ".memory-pin", ".memory-del", ".memory-op-rollback"]) {
    assert.match(memory, new RegExp(`${selector.replace(".", "\\.")}::after`), `${selector} widens its hit area`)
  }
  assert.match(ruleBody(memory, ".memory-op-rollback"), /position: relative/)
})
