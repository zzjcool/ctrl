import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, isElement, loadApp, reply, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const sheet = readFileSync(path.join(repoRoot, "src/web/public/focus-question.css"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function childElements(node: FakeElement): FakeElement[] {
  return (node.children as unknown[]).filter(isElement)
}

function findAllIn(node: FakeElement, className: string): FakeElement[] {
  const hits: FakeElement[] = []
  if (node.className.split(" ").includes(className)) hits.push(node)
  for (const child of childElements(node)) hits.push(...findAllIn(child, className))
  return hits
}

function findIn(node: FakeElement, className: string): FakeElement | undefined {
  return findAllIn(node, className)[0]
}

function ids(id: string): string[] {
  return childElements(nodes(id)).map((child) => String(child.dataset.id ?? "")).filter((id) => id !== "")
}

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  const match = new RegExp(`${escaped} \\{([^}]*)\\}`, "u").exec(css)
  assert.ok(match !== null, `${selector} has no rule`)
  return String(match[1])
}

function item(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-queued",
    title: "Runnel Liquid Glass 重构",
    text: "等前置完成后开始",
    state: "queued",
    updatedAt: "2026-12-20T04:00:00.000Z",
    parent: null,
    children: [],
    jobs: [],
    blockedBy: [],
    ...extra,
  }
}

async function paint(items: Array<Record<string, unknown>>): Promise<void> {
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneTotal = 0
  store.state.focusDoneLoaded = false
  for (const id of ["focus-wait", "focus-run", "focus-queued", "focus-review", "focus-list", "focus-unread", "focus-done-list", "focus-answered-list"]) {
    nodes(id).children.length = 0
  }
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: [], total: 0, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: 0, finishedTotal: 0 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "the panel painted")
}

test("the panel places 排队中 directly below 在跑 and above 待复核", () => {
  const at = (needle: string): number => {
    const index = html.indexOf(needle)
    assert.ok(index >= 0, `index.html lost ${needle}`)
    return index
  }
  assert.ok(at('id="focus-run"') < at('id="focus-queued-head"'), "排队中 sits under 在跑")
  assert.ok(at('id="focus-queued-head"') < at('id="focus-queued"'), "the 排队中 head names the area above its cards")
  assert.ok(at('id="focus-queued"') < at('id="focus-review-head"'), "待复核 follows the queued cards")
  assert.match(styles, /\.focus-queued-head \{[^}]*margin: 8px 0 0;/u)
  assert.match(sheet, /\.focus-queued \{[^}]*gap: var\(--space-3\)/u)
})

test("a queued focus paints as a large card in its own group instead of the compact list", async () => {
  await paint([
    item({ id: "foc-run", state: "doing", title: "在跑的事", text: "在跑的事" }),
    item({
      id: "foc-queued",
      title: "Runnel Liquid Glass 重构",
      text: "等前置完成后开始",
      waitingOnFocus: [{ id: "foc-block", title: "修 Runnel Mac 红绿灯越界", state: "doing" }],
    }),
    item({ id: "foc-review", state: "review", title: "待复核的事", text: "待复核的事" }),
    item({ id: "foc-open", state: "open", title: "待做的事", text: "待做的事" }),
  ])
  assert.equal(String(nodes("focus-queued-head").textContent), "排队中 1")
  assert.equal(nodes("focus-queued-head").hidden, false)
  assert.deepEqual(ids("focus-queued"), ["foc-queued"])
  assert.deepEqual(ids("focus-list"), ["foc-open"], "the queued card leaves the compact list")
  assert.deepEqual(ids("focus-run"), ["foc-run"])
  assert.deepEqual(ids("focus-review"), ["foc-review"])
  const row = nodes("focus-queued").children[0] as FakeElement
  assert.equal(row.className.split(" ").includes("focus-item"), true)
  assert.equal(row.dataset.card, "large", "the queued row shares the large card shell")
  assert.equal(row.dataset.state, "queued")
  assert.equal(findIn(row, "focus-head") !== undefined, true)
  assert.equal(findIn(row, "focus-state")?.textContent, "排队中")
  assert.equal(findIn(row, "focus-dot"), undefined, "the card chip carries the state mark")
  assert.equal(findIn(row, "focus-band") !== undefined, true)
  const cardRule = ruleBody(sheet, '.focus-item[data-card="large"]')
  assert.match(cardRule, /padding: var\(--space-3\) var\(--space-4\) var\(--space-2\)/)
  assert.match(cardRule, /border-radius: var\(--radius-lg\)/)
  assert.match(cardRule, /background: var\(--card-bg\)/)
})

test("a queued card replaces its progress strip with the blocking focus names", async () => {
  await paint([
    item({
      stages: ["调研glass插件", "材质与全站重构", "实测打包上线"],
      stageCurrent: "调研glass插件",
      dependsOn: ["foc-block"],
      waitingOn: ["foc-block"],
      waitingOnFocus: [{ id: "foc-block", title: "修 Runnel Mac 红绿灯越界", state: "doing" }],
    }),
  ])
  const row = nodes("focus-queued").children[0] as FakeElement
  assert.equal(row.dataset.percent, "")
  assert.equal(row.dataset.stage, "")
  assert.equal(findIn(row, "focus-stage"), undefined, "the queued card paints no progress strip")
  assert.equal(findAllIn(row, "focus-stage-seg").length, 0)
  assert.equal(findIn(row, "focus-stage-summary"), undefined, "the card band names no stage percent")
  assert.equal(findIn(row, "focus-percent"), undefined)
  const bar = findIn(row, "focus-blocked-bar")
  assert.ok(bar !== undefined, "the card shows the blocking bar in the progress slot")
  assert.equal(findIn(bar, "focus-blocked-label")?.textContent, "被")
  const name = findIn(bar, "focus-blocked-name")
  assert.equal(name?.textContent, "「修 Runnel Mac 红绿灯越界」")
  assert.equal(name?.tagName, "BUTTON")
  assert.equal(name?.dataset.blockerId, "foc-block")
  assert.equal(name?.title, "", "the blocker button carries no native title")
  assert.equal(name?.dataset.blockerId, "foc-block")
  assert.equal(findIn(bar, "focus-blocked-state")?.textContent, "（在跑）")
  assert.equal(findIn(bar, "focus-blocked-tail")?.textContent, "阻塞")
})

test("the blocking bar lists two focuses plus a count and falls back to an id", async () => {
  await paint([
    item({
      waitingOnFocus: [
        { id: "foc-one", title: "第一条阻塞", state: "doing" },
        { id: "foc-two", title: "", state: "queued" },
        { id: "foc-three", title: "第三条阻塞", state: "blocked" },
      ],
    }),
  ])
  const row = nodes("focus-queued").children[0] as FakeElement
  const names = findAllIn(row, "focus-blocked-name")
  assert.deepEqual(names.map((node) => node.textContent), ["「第一条阻塞」", "「foc-two」"])
  assert.deepEqual(names.map((node) => node.dataset.blockerId), ["foc-one", "foc-two"])
  assert.equal(findIn(row, "focus-blocked-more")?.textContent, "+1")
  assert.equal(findIn(row, "focus-blocked-tail")?.textContent, "阻塞")
  assert.equal(findIn(row, "focus-stage"), undefined)
})

test("a queued focus waiting for a worker slot shows no progress bar and names the wait", async () => {
  await paint([item({ stages: ["计划", "实现"], stageCurrent: "计划" })])
  const row = nodes("focus-queued").children[0] as FakeElement
  assert.equal(findIn(row, "focus-stage"), undefined)
  assert.equal(findIn(row, "focus-stage-seg"), undefined)
  const bar = findIn(row, "focus-blocked-bar")
  assert.ok(bar !== undefined)
  assert.equal(findIn(bar, "focus-blocked-empty")?.textContent, "等待空位后启动")
})

test("an unread queued focus still belongs to the 排队中 group", async () => {
  await paint([
    item({ id: "foc-queued", unread: true, deliveredAt: "2026-12-20T03:00:00.000Z" }),
    item({ id: "foc-done", state: "done", unread: true, deliveredAt: "2026-12-20T02:00:00.000Z" }),
  ])
  assert.deepEqual(ids("focus-queued"), ["foc-queued"])
  assert.deepEqual(ids("focus-unread"), ["foc-done"])
})
