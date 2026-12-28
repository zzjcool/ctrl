import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { closeChrome, connect, consoleErrors, freePort, openPage, sleep, spawnChrome, waitForSocket, type Devtools, type PageContext, type Viewport } from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const ROLE_NAME = "Virtual Scroll E2E Role"
const TOTAL = 180
const OPEN_TOTAL = 120
const FIRST_TITLE = "第一条虚拟列表 Focus"
const LAST_TITLE = "最后一条虚拟列表 Focus"
const SHOTS = "/tmp/ctrl-virtual-scroll-shots"
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }

interface Variant {
  name: string
  viewport: Viewport
  theme: "light" | "dark"
  locale: "zh-CN" | "en-US"
}

const VARIANTS: Variant[] = [
  { name: "desktop-light-zh", viewport: DESKTOP, theme: "light", locale: "zh-CN" },
  { name: "desktop-dark-en", viewport: DESKTOP, theme: "dark", locale: "en-US" },
  { name: "mobile-light-en", viewport: MOBILE, theme: "light", locale: "en-US" },
  { name: "mobile-dark-zh", viewport: MOBILE, theme: "dark", locale: "zh-CN" },
]

async function setServerSetting(baseUrl: string, values: Record<string, string>): Promise<void> {
  const response = await fetch(new URL("/api/v1/settings", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values }),
  })
  assert.equal(response.ok, true, `save settings: HTTP ${response.status}`)
}

async function createRole(baseUrl: string, workspace: string): Promise<string> {
  const response = await fetch(new URL("/api/v1/roles", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: ROLE_NAME, description: "Virtual list e2e", workdir: workspace, systemPrompt: "验收虚拟列表。" }),
  })
  const text = await response.text()
  assert.equal(response.status, 201, `create role: ${text}`)
  const body = JSON.parse(text) as { id?: string }
  assert.ok(typeof body.id === "string" && body.id !== "")
  return body.id
}

function seedFocuses(db: Parameters<typeof createActorFocus>[0], root: string, workspace: string, roleId: string): void {
  const base = Date.UTC(2026, 11, 28, 0, 0, 0)
  for (let index = 0; index < TOTAL; index += 1) {
    const id = `foc-vs-${String(index).padStart(3, "0")}`
    const now = new Date(base - index * 60_000).toISOString()
    const title = index === 0 ? FIRST_TITLE : index === TOTAL - 1 ? LAST_TITLE : `虚拟列表记录 ${index + 1} — ${"长标题验证".repeat((index % 4) + 1)}`
    createActorFocus(db, { id, title, goal: title, cwd: workspace, sessionDir: path.join(root, "focus", id), roleId, roleName: ROLE_NAME, now })
    if (index % 3 === 0) updateActorFocusState(db, id, "done", { now, deliverable: `交付摘要 ${index}` })
  }
}

async function reloadReady(page: PageContext, baseUrl: string, variant: Variant): Promise<void> {
  await setServerSetting(baseUrl, { theme: variant.theme, language: variant.locale })
  await page.evaluate(`(() => {
    localStorage.setItem("ctrl-theme", ${JSON.stringify(variant.theme)});
    localStorage.setItem("ctrl-locale", ${JSON.stringify(variant.locale)});
    location.reload();
    return true
  })()`)
  await page.waitFor(
    `Boolean(document.getElementById("timeline") && !document.getElementById("timeline").classList.contains("is-booting")) && document.documentElement.lang === ${JSON.stringify(variant.locale)} && document.documentElement.getAttribute("data-theme") === ${JSON.stringify(variant.theme)}`,
    25_000,
  )
}

async function waitRoleReady(page: PageContext): Promise<void> {
  await page.waitFor(
    `Boolean(document.getElementById('roles-detail') && !document.getElementById('roles-detail').hidden && Boolean(document.querySelector('#roles-detail .role-recent')) && document.querySelectorAll('#roles-detail .role-recent-skeleton').length === 0 && document.querySelectorAll('#roles-detail .role-focus-link').length === 3)`,
    25_000,
  )
  await sleep(180)
}

async function expandRoleList(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const toggle = document.querySelector('#roles-detail .role-recent-toggle');
    toggle.scrollIntoView({ block: 'center' });
    toggle.focus();
    toggle.click();
    return true
  })()`)
  await page.waitFor(`document.querySelector('#roles-detail .role-recent-toggle')?.getAttribute('aria-expanded') === 'true' && document.querySelectorAll('#roles-detail .role-focus-row').length > 0 && Boolean(document.querySelector('#roles-detail .role-focus-list.is-virtualized'))`, 25_000)
  await sleep(200)
}

async function roleFacts(page: PageContext): Promise<any> {
  return await page.evaluate(`(() => {
    const detail = document.getElementById('roles-detail')
    const list = detail.querySelector('.role-focus-list')
    const links = [...detail.querySelectorAll('.role-focus-link')]
    const rows = [...detail.querySelectorAll('.role-focus-row')]
    const spacers = [...detail.querySelectorAll('.role-focus-list .virtual-list-spacer')]
    const texts = links.map((link) => link.textContent || '')
    return {
      count: links.length,
      rowCount: rows.length,
      virtualized: Boolean(list && list.classList.contains('is-virtualized')),
      spacers: spacers.length,
      spacerHidden: spacers.every((node) => node.getAttribute('aria-hidden') === 'true'),
      setsize: rows[0] ? rows[0].getAttribute('aria-setsize') : null,
      posinset: rows[0] ? rows[0].getAttribute('aria-posinset') : null,
      hasFirst: texts.some((text) => text.includes(${JSON.stringify(FIRST_TITLE)})),
      hasLast: texts.some((text) => text.includes(${JSON.stringify(LAST_TITLE)})),
      scrollTop: detail.scrollTop,
      scrollHeight: detail.scrollHeight,
      clientHeight: detail.clientHeight,
      overflow: detail.scrollWidth - detail.clientWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      linkWidth: links[0] ? links[0].getBoundingClientRect().width : 0,
      clientWidth: detail.clientWidth,
    }
  })()`)
}

async function scrollRole(page: PageContext, mode: "middle" | "bottom" | "top"): Promise<void> {
  await page.evaluate(`(() => {
    const detail = document.getElementById('roles-detail')
    if (${JSON.stringify(mode)} === 'bottom') detail.scrollTop = detail.scrollHeight
    else if (${JSON.stringify(mode)} === 'middle') detail.scrollTop = Math.floor(detail.scrollHeight / 2)
    else detail.scrollTop = 0
    return true
  })()`)
  await sleep(260)
}

async function verifyRoleVariant(page: PageContext, variant: Variant): Promise<void> {
  await waitRoleReady(page)
  const collapsed = await roleFacts(page)
  assert.ok(Math.abs(collapsed.linkWidth) > 0)
  await page.screenshot(path.join(SHOTS, `role-detail-collapsed-${variant.name}.png`))
  await expandRoleList(page)
  const expanded = await roleFacts(page)
  assert.equal(expanded.virtualized, true, `${variant.name} expanded list is virtualized`)
  assert.ok(expanded.count > 0 && expanded.count < 60, `${variant.name} expanded DOM bounded: ${expanded.count}`)
  assert.ok(expanded.rowCount <= expanded.count)
  assert.equal(expanded.spacers > 0, true, `${variant.name} renders spacers`)
  assert.equal(expanded.spacerHidden, true, `${variant.name} spacers are hidden from AT`)
  assert.equal(expanded.setsize, String(TOTAL), `${variant.name} aria-setsize carries the full list length`)
  assert.ok(Number(expanded.posinset) >= 1, `${variant.name} aria-posinset is set`)
  assert.equal(expanded.overflow, 0, `${variant.name} list has no horizontal overflow`)
  assert.equal(expanded.docOverflow, 0, `${variant.name} document has no horizontal overflow`)
  assert.equal(expanded.bodyOverflow, 0, `${variant.name} body has no horizontal overflow`)
  assert.ok(Math.abs(expanded.clientWidth - collapsed.clientWidth) <= 0.5, `${variant.name} scroller width did not move when the item count exploded`)
  assert.ok(Math.abs(expanded.linkWidth - collapsed.linkWidth) <= 0.5, `${variant.name} link width stayed stable with the scrollbar`)
  await page.screenshot(path.join(SHOTS, `role-detail-expanded-${variant.name}.png`))
  await scrollRole(page, "middle")
  const middle = await roleFacts(page)
  assert.ok(middle.count > 0 && middle.count < 60)
  assert.ok(middle.scrollTop > 0)
  await scrollRole(page, "bottom")
  await page.waitFor(`[...document.querySelectorAll('#roles-detail .role-focus-link')].some((link) => (link.textContent || '').includes(${JSON.stringify(LAST_TITLE)}))`, 15_000)
  const bottom = await roleFacts(page)
  assert.equal(bottom.hasLast, true, `${variant.name} last focus renders at the bottom`)
  assert.ok(bottom.count < 60, `${variant.name} bottom DOM bounded: ${bottom.count}`)
  assert.equal(bottom.overflow, 0)
  await page.screenshot(path.join(SHOTS, `role-detail-bottom-${variant.name}.png`))
  await scrollRole(page, "top")
  await page.waitFor(`[...document.querySelectorAll('#roles-detail .role-focus-link')].some((link) => (link.textContent || '').includes(${JSON.stringify(FIRST_TITLE)}))`, 15_000)
  const top = await roleFacts(page)
  assert.equal(top.hasFirst, true, `${variant.name} first focus returns at the top`)
  assert.ok(top.count < 60)
}

async function widthFacts(page: PageContext, targetId: string): Promise<any> {
  return await page.evaluate(`(() => {
    const root = document.getElementById(${JSON.stringify(targetId)})
    let scroller = root
    while (scroller && getComputedStyle(scroller).overflowY !== 'auto' && getComputedStyle(scroller).overflowY !== 'scroll') scroller = scroller.parentElement
    if (!scroller) return null
    const child = root.querySelector('.memory-list, .timeline-search-hits, .role-focus-list, #rows') || (root.firstElementChild || root)
    const style = getComputedStyle(scroller)
    return {
      id: scroller.id || scroller.className,
      gutter: style.scrollbarGutter,
      bar: style.scrollbarWidth,
      clientWidth: scroller.clientWidth,
      rectWidth: scroller.getBoundingClientRect().width,
      childWidth: child.getBoundingClientRect().width,
      overflowY: style.overflowY,
    }
  })()`)
}

async function toggleScrollerOverflow(page: PageContext, targetId: string): Promise<any> {
  return await page.evaluate(`(async () => {
    const root = document.getElementById(${JSON.stringify(targetId)})
    let scroller = root
    while (scroller && getComputedStyle(scroller).overflowY !== 'auto' && getComputedStyle(scroller).overflowY !== 'scroll') scroller = scroller.parentElement
    if (!scroller) return null
    const read = () => {
      const child = root.querySelector('.memory-list, .timeline-search-hits, .role-focus-list, #rows') || (root.firstElementChild || root)
      return { clientWidth: scroller.clientWidth, rectWidth: scroller.getBoundingClientRect().width, childWidth: child.getBoundingClientRect().width }
    }
    const before = read()
    const probe = document.createElement('div')
    probe.id = 'virtual-scroll-probe'
    probe.style.height = '3200px'
    probe.style.minHeight = '3200px'
    probe.style.flex = '0 0 3200px'
    probe.style.width = '1px'
    scroller.appendChild(probe)
    await new Promise((resolve) => setTimeout(resolve, 120))
    const during = read()
    const scrollable = scroller.scrollHeight > scroller.clientHeight + 10
    probe.remove()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const after = read()
    return { before, during, after, scrollable }
  })()`)
}

async function verifyScrollStability(page: PageContext, variant: Variant): Promise<void> {
  await page.evaluate(`(() => { document.querySelector('[data-work-open="memory"]').click(); return true })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="memory"]').hidden && Boolean(document.getElementById('memory-panel'))`, 15_000)
  await sleep(200)
  const memory = await widthFacts(page, "memory-panel")
  assert.ok(memory, `${variant.name} memory scroller exists`)
  assert.equal(memory.gutter, "stable", `${variant.name} memory scroller reserves stable gutter`)
  assert.equal(memory.bar, "thin", `${variant.name} memory scroller uses the unified thin bar`)
  const memoryToggle = await toggleScrollerOverflow(page, "memory-panel")
  assert.ok(memoryToggle && memoryToggle.scrollable, `${variant.name} memory scroller overflow probe works`)
  assert.ok(Math.abs(memoryToggle.during.clientWidth - memoryToggle.before.clientWidth) <= 0.5, `${variant.name} memory clientWidth stable when scrollbar appears`)
  assert.ok(Math.abs(memoryToggle.during.rectWidth - memoryToggle.before.rectWidth) <= 0.5, `${variant.name} memory border width stable`)
  assert.ok(Math.abs(memoryToggle.during.childWidth - memoryToggle.before.childWidth) <= 0.5, `${variant.name} memory content width stable`)
  assert.ok(Math.abs(memoryToggle.after.childWidth - memoryToggle.before.childWidth) <= 0.5, `${variant.name} memory width restores after probe`)
  const timeline = await widthFacts(page, "timeline")
  assert.ok(timeline, `${variant.name} timeline exists`)
  assert.equal(timeline.gutter, "stable", `${variant.name} timeline keeps stable gutter`)
  assert.equal(timeline.bar, "thin", `${variant.name} timeline uses unified thin bar`)
  const timelineToggle = await toggleScrollerOverflow(page, "timeline")
  assert.ok(timelineToggle && timelineToggle.scrollable, `${variant.name} timeline overflow probe works`)
  assert.ok(Math.abs(timelineToggle.during.clientWidth - timelineToggle.before.clientWidth) <= 0.5, `${variant.name} timeline width stable`)
  await page.screenshot(path.join(SHOTS, `timeline-${variant.name}.png`))
}

async function verifyTimelineSearch(page: PageContext, variant: Variant): Promise<void> {
  await page.evaluate(`(() => {
    const original = window.fetch.bind(window)
    window.__vsRestoreFetch = () => { window.fetch = original }
    window.fetch = async (url, init) => {
      const target = typeof url === 'string' ? url : String(url && url.url || '')
      if (target.includes('/events/search')) {
        const parsed = new URL(target, location.origin)
        const start = Number(parsed.searchParams.get('before') || 0)
        const total = 60
        const hits = Array.from({ length: 20 }, (_, index) => ({
          seq: start + index + 1,
          ts: new Date(Date.now() - (start + index) * 60000).toISOString(),
          type: index % 2 === 0 ? 'user_message' : 'assistant_message',
          snippet: 'virtual hit ' + (start + index + 1),
          score: 1,
        }))
        const next = start + 20 < total ? start + 20 : null
        return new Response(JSON.stringify({ query: 'virtual', hits, hasMore: next !== null, nextBefore: next }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return original(url, init)
    }
    document.getElementById('memory-scope-timeline').click()
    const input = document.getElementById('timeline-search-query')
    input.value = 'virtual'
    document.getElementById('timeline-search-form').requestSubmit()
    return true
  })()`)
  await page.waitFor(`document.querySelectorAll('.timeline-search-hit').length === 20`, 15_000)
  await page.evaluate(`(() => { document.getElementById('timeline-search-more').click(); return true })()`)
  await page.waitFor(`document.querySelectorAll('.timeline-search-hit').length === 40`, 15_000)
  await page.evaluate(`(() => { document.getElementById('timeline-search-more').click(); return true })()`)
  await page.waitFor(`Boolean(document.querySelector('.timeline-search-hits.is-virtualized')) && document.getElementById('timeline-search-more').hidden === true`, 15_000)
  await sleep(200)
  const facts = await page.evaluate<{ hits: number; spacers: number; scroller: boolean }>(`(() => {
    const hits = document.querySelectorAll('.timeline-search-hit').length
    const spacers = document.querySelectorAll('#timeline-search-hits .virtual-list-spacer').length
    const host = document.getElementById('timeline-search-hits')
    let scroller = host
    while (scroller && getComputedStyle(scroller).overflowY !== 'auto' && getComputedStyle(scroller).overflowY !== 'scroll') scroller = scroller.parentElement
    if (!scroller) return { hits, spacers, scroller: false }
    scroller.scrollTop = scroller.scrollHeight
    return { hits, spacers, scroller: true }
  })()`)
  assert.equal(facts.scroller, true, `${variant.name} timeline search scroller exists`)
  assert.ok(facts.hits > 0 && facts.hits < 40, `${variant.name} search DOM bounded: ${facts.hits}`)
  assert.ok(facts.spacers > 0, `${variant.name} search hits render spacers`)
  await page.waitFor(`[...document.querySelectorAll('.timeline-search-hit')].some((node) => (node.textContent || '').includes('virtual hit 60'))`, 15_000)
  const tail = await page.evaluate<number>(`document.querySelectorAll('.timeline-search-hit').length`)
  assert.ok(tail > 0 && tail < 40, `${variant.name} search tail stays bounded: ${tail}`)
  await page.evaluate(`(() => { if (typeof window.__vsRestoreFetch === 'function') window.__vsRestoreFetch(); document.getElementById('memory-scope-memory').click(); return true })()`)
}

async function focusFacts(page: PageContext): Promise<any> {
  return await page.evaluate(`(() => {
    const panel = document.getElementById('focus-panel')
    const list = document.getElementById('focus-more-list')
    let scroller = panel
    while (scroller && getComputedStyle(scroller).overflowY !== 'auto' && getComputedStyle(scroller).overflowY !== 'scroll') scroller = scroller.parentElement
    const more = document.getElementById('focus-more')
    return {
      items: panel.querySelectorAll('.focus-item').length,
      moreItems: list ? list.querySelectorAll('.focus-item').length : 0,
      moreVirtualized: Boolean(list && list.classList.contains('is-virtualized')),
      moreHidden: list ? list.hidden : null,
      moreSpacers: list ? list.querySelectorAll('.virtual-list-spacer').length : 0,
      moreLabel: more ? String(more.textContent || '') : '',
      expanded: more ? more.getAttribute('aria-expanded') : null,
      scroller: scroller ? (scroller.id || scroller.className) : '',
      scrollTop: scroller ? scroller.scrollTop : 0,
      scrollHeight: scroller ? scroller.scrollHeight : 0,
      clientHeight: scroller ? scroller.clientHeight : 0,
      overflow: panel.scrollWidth - panel.clientWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

async function scrollFocusPanel(page: PageContext, where: "bottom" | "top"): Promise<void> {
  await page.evaluate(`(() => {
    const panel = document.getElementById('focus-panel')
    let scroller = panel
    while (scroller && getComputedStyle(scroller).overflowY !== 'auto' && getComputedStyle(scroller).overflowY !== 'scroll') scroller = scroller.parentElement
    if (!scroller) return false
    scroller.scrollTop = ${JSON.stringify(where)} === 'bottom' ? scroller.scrollHeight : 0
    return true
  })()`)
  await sleep(280)
}

async function verifyFocusPanel(page: PageContext, variant: Variant): Promise<void> {
  await page.evaluate(`(() => { document.querySelector('[data-work-open="focus"]').click(); return true })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="focus"]').hidden && !document.getElementById('focus-panel').hidden && document.querySelectorAll('#focus-list .focus-item').length > 0 && Boolean(document.getElementById('focus-more'))`, 20_000)
  await sleep(300)
  const initial = await focusFacts(page)
  assert.ok(initial.items < OPEN_TOTAL, `${variant.name} focus panel keeps DOM below the open total: ${initial.items}`)
  assert.equal(initial.moreVirtualized, true, `${variant.name} focus-more list is virtualized`)
  assert.ok(initial.moreItems > 0 && initial.moreItems < 40, `${variant.name} hidden more-list renders a bounded window: ${initial.moreItems}`)
  assert.ok(initial.moreSpacers > 0, `${variant.name} focus-more list has spacers`)
  assert.match(initial.moreLabel, /\d+/u)
  assert.equal(initial.overflow, 0)
  assert.equal(initial.docOverflow, 0)
  await page.screenshot(path.join(SHOTS, `focus-panel-${variant.name}.png`))
  await page.evaluate(`(() => { const more = document.getElementById('focus-more'); more.scrollIntoView({ block: 'center' }); more.focus(); more.click(); return true })()`)
  await page.waitFor(`document.getElementById('focus-more')?.getAttribute('aria-expanded') === 'true' && document.getElementById('focus-more-list')?.hidden === false`, 10_000)
  await scrollFocusPanel(page, "bottom")
  await page.waitFor(`document.querySelectorAll('#focus-more-list .focus-item').length > 0`, 10_000)
  const expanded = await focusFacts(page)
  assert.equal(expanded.expanded, "true")
  assert.equal(expanded.moreHidden, false)
  assert.ok(expanded.items < OPEN_TOTAL, `${variant.name} expanded focus panel stays bounded: ${expanded.items}`)
  assert.ok(expanded.scrollTop > 0, `${variant.name} focus panel scrolled to the virtualized tail`)
  await scrollFocusPanel(page, "top")
  const returned = await focusFacts(page)
  assert.equal(returned.scrollTop, 0)
  assert.ok(returned.items < OPEN_TOTAL)
}

async function verifyVariant(devtools: Devtools, baseUrl: string, roleId: string, variant: Variant): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, `${baseUrl}#/roles/${roleId}`, variant.viewport, variant.theme)
  try {
    await reloadReady(page, baseUrl, variant)
    await verifyRoleVariant(page, variant)
    await verifyScrollStability(page, variant)
    await verifyTimelineSearch(page, variant)
    await verifyFocusPanel(page, variant)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${variant.name} has no console errors`)
  } finally {
    await page.close()
  }
}

test("unified scroll frame and virtual list keep widths stable and long lists bounded across four configurations", { timeout: 300_000 }, async () => {
  mkdirSync(SHOTS, { recursive: true })
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-virtual-scroll-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-virtual-scroll-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-virtual-scroll-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let devtools: Devtools | null = null
  try {
    running = await startServer({ root, agent: "virtual-scroll-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const baseUrl = `http://127.0.0.1:${running.port}/`
    const roleId = await createRole(baseUrl, workspace)
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seedFocuses(db, root, workspace, roleId)
    devtools = await connect(await waitForSocket(port))
    for (const variant of VARIANTS) await verifyVariant(devtools, baseUrl, roleId, variant)
  } finally {
    try { devtools?.close() } catch {}
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
