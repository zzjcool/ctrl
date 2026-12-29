import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { closeChrome, connect, consoleErrors, freePort, sleep, spawnChrome, waitForSocket, type Devtools, type Viewport } from "../support/cdp-page.ts"

type Vp = Viewport & { dpr: number; label: string }

type Page = {
  devtools: Devtools
  sessionId: string
  targetId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  screenshot: (file: string) => Promise<number>
  close: () => Promise<void>
}

const DESKTOP: Vp = { width: 1280, height: 900, mobile: false, dpr: 1, label: "desktop" }
const MOBILE: Vp = { width: 390, height: 844, mobile: true, dpr: 3, label: "mobile" }
const SHOTS = "/tmp/trigger-shots"

const PAGE_HOOK = `(() => {
  window.__t = {
    q: (s) => document.querySelector(s),
    qa: (s) => Array.from(document.querySelectorAll(s)),
    vis: (n) => !!(n && (n.checkVisibility ? n.checkVisibility() : n.getClientRects().length > 0)),
  }
})()`

let fixture: {
  running: RunningServer
  origin: string
  url: string
  root: string
  workspace: string
  profile: string
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
}

async function createPage(viewport: Vp, theme: "light" | "dark"): Promise<Page> {
  const devtools = fixture.devtools
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  for (const method of ["Runtime.enable", "Page.enable", "Log.enable"]) await devtools.send(method, {}, sessionId)
  await devtools.send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.dpr, mobile: viewport.mobile }, sessionId)
  if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "prefers-color-scheme", value: theme }, { name: "hover", value: viewport.mobile ? "none" : "hover" }, { name: "pointer", value: viewport.mobile ? "coarse" : "fine" }] }, sessionId)
  await devtools.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_HOOK }, sessionId)
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        if (await evaluate<boolean>(`Boolean(${expression})`)) return
      } catch {}
      await sleep(50)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const screenshot = async (file: string): Promise<number> => {
    const reply = await devtools.send("Page.captureScreenshot", { format: "png" }, sessionId)
    const data = String(reply.data ?? "")
    assert.ok(data.length > 100, `empty screenshot ${file}`)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, Buffer.from(data, "base64"))
    return (await stat(file)).size
  }
  await devtools.send("Page.navigate", { url: fixture.url }, sessionId)
  await waitFor(`document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting')`, 25_000)
  return {
    devtools, sessionId, targetId, evaluate, waitFor, screenshot,
    close: async () => { await devtools.send("Target.closeTarget", { targetId }) },
  }
}

function keyPayload(key: string): Record<string, unknown> {
  if (key === "Enter") return { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" }
  if (key === "Tab") return { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }
  return { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }
}

async function pressKey(page: Page, key: string): Promise<void> {
  const payload = keyPayload(key)
  await page.devtools.send("Input.dispatchKeyEvent", { ...payload, type: "keyDown" }, page.sessionId)
  if (key !== "Enter") await page.devtools.send("Input.dispatchKeyEvent", { ...payload, type: "keyUp" }, page.sessionId)
  else await page.devtools.send("Input.dispatchKeyEvent", { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, type: "keyUp" }, page.sessionId)
  await sleep(100)
}

async function click(page: Page, selector: string): Promise<void> {
  const message = JSON.stringify(`missing ${selector}`)
  await page.evaluate(`(() => { const n = document.querySelector(${JSON.stringify(selector)}); if (!n) throw new Error(${message}); n.click(); return true })()`)
  await sleep(60)
}

async function tap(page: Page, selector: string): Promise<void> {
  const message = JSON.stringify(`missing ${selector}`)
  const point = await page.evaluate<{ x: number; y: number }>(`(() => { const n = document.querySelector(${JSON.stringify(selector)}); if (!n) throw new Error(${message}); n.scrollIntoView({ block: "center" }); const b = n.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } })()`)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
  await sleep(40)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(140)
}

async function setField(page: Page, name: string, value: string): Promise<void> {
  const selector = `#triggers-detail [name="${name}"]`
  await page.evaluate(`(() => { const n = document.querySelector(${JSON.stringify(selector)}); if (!n) throw new Error("missing field ${name}"); n.value = ${JSON.stringify(value)}; n.dispatchEvent(new Event("input", { bubbles: true })); n.dispatchEvent(new Event("change", { bubbles: true })); return true })()`)
  await sleep(40)
}

async function setCheck(page: Page, name: string, checked: boolean): Promise<void> {
  const selector = `#triggers-detail [name="${name}"]`
  await page.evaluate(`(() => { const n = document.querySelector(${JSON.stringify(selector)}); if (!n) throw new Error("missing check ${name}"); n.checked = ${checked ? "true" : "false"}; n.dispatchEvent(new Event("change", { bubbles: true })); return true })()`)
  await sleep(40)
}

async function apiJson(pathname: string, init?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(fixture.origin + pathname, init as RequestInit)
  const text = await response.text()
  let body: Record<string, any> = {}
  try {
    body = JSON.parse(text) as Record<string, any>
  } catch {
    body = { text }
  }
  return { status: response.status, body }
}

async function deleteAllTriggers(): Promise<void> {
  const list = await apiJson("/api/v1/triggers")
  assert.equal(list.status, 200)
  for (const item of Array.isArray(list.body.items) ? list.body.items : []) {
    const removed = await apiJson(`/api/v1/triggers/${encodeURIComponent(String(item.id))}`, { method: "DELETE" })
    assert.equal(removed.status, 200)
  }
}

async function layoutCheck(page: Page, viewport: Vp, label: string): Promise<void> {
  const facts = await page.evaluate<Record<string, any>>(`(() => {
    const q = (s) => document.querySelector(s)
    const qa = (s) => Array.from(document.querySelectorAll(s))
    const vis = (n) => !!(n && (n.checkVisibility ? n.checkVisibility() : n.getClientRects().length > 0))
    const page = q('.work-page[data-work-page="triggers"]')
    const controls = qa('.work-page[data-work-page="triggers"] button, .work-page[data-work-page="triggers"] a[href], .work-page[data-work-page="triggers"] input:not([type="checkbox"]), .work-page[data-work-page="triggers"] select, .work-page[data-work-page="triggers"] textarea, .work-page[data-work-page="triggers"] label.trig-check-row').filter(vis)
    const small = controls.filter((n) => { const b = n.getBoundingClientRect(); return b.height > 0 && b.height < 43.5 }).map((n) => ({ cls: String(n.className).slice(0, 48), text: String(n.textContent || n.value || "").trim().slice(0, 18), h: Math.round(n.getBoundingClientRect().height) }))
    const doc = document.documentElement
    const panel = q('#triggers-panel')
    const detail = q('#triggers-detail')
    const detailVisible = !!(detail && !detail.hidden && vis(detail))
    const detailRect = detailVisible ? detail.getBoundingClientRect() : null
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      panelOverflow: panel ? panel.scrollWidth - panel.clientWidth : 0,
      detailOverflow: detailVisible ? detail.scrollWidth - detail.clientWidth : 0,
      detailRight: detailRect ? Math.ceil(detailRect.right) : 0,
      viewportW: window.innerWidth,
      dpr: window.devicePixelRatio,
      touch: navigator.maxTouchPoints || 0,
      pageVisible: !!(page && !page.hidden),
      small: ${viewport.mobile ? "small" : "[]"},
    }
  })()`)
  assert.equal(facts.pageVisible, true, `${label} triggers page is visible`)
  assert.ok(facts.docOverflow <= 1, `${label} document overflows horizontally by ${facts.docOverflow}`)
  assert.ok(facts.bodyOverflow <= 1, `${label} body overflows horizontally by ${facts.bodyOverflow}`)
  assert.ok(facts.panelOverflow <= 1, `${label} panel overflows horizontally by ${facts.panelOverflow}`)
  assert.ok(facts.detailOverflow <= 1, `${label} detail overflows horizontally by ${facts.detailOverflow}`)
  if (viewport.mobile) {
    assert.equal(facts.dpr, 3, `${label} DPR is 3`)
    assert.ok(facts.touch > 0, `${label} has touch points`)
    assert.deepEqual(facts.small, [], `${label} controls smaller than 44px`)
    assert.ok(facts.detailRight <= facts.viewportW + 1, `${label} detail stays inside ${facts.viewportW}`)
  }
}

async function waitEmpty(page: Page): Promise<void> {
  await page.waitFor(`(() => { const page = document.querySelector('.work-page[data-work-page="triggers"]'); const empty = document.getElementById('triggers-empty'); const count = document.getElementById('triggers-count'); const panel = document.getElementById('triggers-panel'); return !!(page && !page.hidden && empty && !empty.hidden && count && count.textContent === '0 个触发器' && panel && panel.getAttribute('aria-busy') !== 'true') })()`, 20_000)
}

async function waitDetail(page: Page): Promise<void> {
  await page.waitFor(`(() => { const d = document.getElementById('triggers-detail'); return !!(d && !d.hidden && d.querySelector('.trig-form')) })()`, 20_000)
  await sleep(160)
}

async function waitListOne(page: Page, expectedName: string): Promise<void> {
  await page.waitFor(`(() => { const d = document.getElementById('triggers-detail'); const cards = document.querySelectorAll('#triggers-list .trig-card'); return !!(d && d.hidden && cards.length === 1 && cards[0].textContent.includes(${JSON.stringify(expectedName)})) })()`, 20_000)
  await sleep(120)
}

async function cardFacts(page: Page): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => { const card = document.querySelector('#triggers-list .trig-card'); if (!card) return null; return { text: card.textContent, name: card.querySelector('.trig-name')?.textContent || '', state: card.querySelector('.trig-state')?.textContent || '', toggle: card.querySelector('.trig-toggle')?.textContent || '', run: card.querySelector('.trig-run')?.textContent || '', meta: card.querySelector('.trig-meta')?.textContent || '', schedule: card.querySelector('.trig-schedule')?.textContent || '', desc: card.querySelector('.trig-desc')?.textContent || '' } })()`)
}

async function previewState(page: Page): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => { const detail = document.getElementById('triggers-detail'); return { count: detail.querySelectorAll('.trig-preview-item').length, items: Array.from(detail.querySelectorAll('.trig-preview-item')).map((n) => n.textContent), tz: detail.querySelector('.trig-preview-tz')?.textContent || '', effective: detail.querySelector('.trig-tz')?.textContent || '', error: detail.querySelector('.trig-preview-error')?.textContent || '', errorHidden: detail.querySelector('.trig-preview-error')?.hidden !== false } })()`)
}

async function waitPreview(page: Page): Promise<Record<string, any>> {
  await page.waitFor(`document.querySelectorAll('#triggers-detail .trig-preview-item').length === 3`, 15_000)
  return await previewState(page)
}

async function openScenario(devtools: Devtools, viewport: Vp, theme: "light" | "dark"): Promise<{ label: string; from: number; page: Page; shots: string[]; snap: (name: string) => Promise<void> }> {
  const label = `${viewport.label}-${theme}`
  const prefix = `trigger-${label}`
  await deleteAllTriggers()
  const from = devtools.events.length
  const page = await createPage(viewport, theme)
  const shots: string[] = []
  const snap = async (name: string): Promise<void> => {
    const file = path.join(SHOTS, `${prefix}-${name}.png`)
    const size = await page.screenshot(file)
    assert.ok(size > 1_000, `${prefix}-${name} screenshot has content`)
    shots.push(file)
  }
  const media = await page.evaluate<{ dark: boolean }>(`({ dark: matchMedia('(prefers-color-scheme: dark)').matches })`)
  assert.equal(media.dark, theme === "dark", `${label} color scheme reaches the page`)
  if (viewport.mobile) {
    await click(page, "#panel-toggle")
    await page.waitFor(`(() => { const b = document.querySelector('[data-work-open="triggers"]'); if (!b) return false; const r = b.getBoundingClientRect(); const s = getComputedStyle(b); return s.visibility !== 'hidden' && s.display !== 'none' && r.width > 0 && r.height > 0 })()`)
    await sleep(220)
  }
  await page.evaluate(`(() => { document.querySelector('[data-work-open="triggers"]').focus(); return true })()`)
  await pressKey(page, "Enter")
  await waitEmpty(page)
  await sleep(320)
  await layoutCheck(page, viewport, `${label} empty`)
  assert.match(await page.evaluate<string>(`document.getElementById('triggers-empty').textContent`), /还没有触发器/)
  await snap("empty")
  await page.evaluate(`(() => { document.getElementById('triggers-refresh').focus(); return true })()`)
  await pressKey(page, "Tab")
  const focus = await page.evaluate<{ id: string; outline: string; width: string }>(`(() => { const a = document.activeElement; const s = getComputedStyle(a); return { id: a.id, outline: s.outlineStyle, width: s.outlineWidth } })()`)
  assert.equal(focus.id, "triggers-new", `${label} Tab moves from refresh to new`)
  assert.equal(focus.outline, "solid", `${label} focused button has a visible outline`)
  assert.equal(focus.width, "2px", `${label} focused outline is 2px`)
  await pressKey(page, "Enter")
  await waitDetail(page)
  assert.equal(await page.evaluate<string>(`document.getElementById('work-name').textContent`), "新建触发器")
  await layoutCheck(page, viewport, `${label} new form`)
  await click(page, "#triggers-detail .trig-save")
  await page.waitFor(`(() => { const e = document.querySelector('#triggers-detail .trig-form-error'); const n = document.querySelector('#triggers-detail [name="name"]'); return !!(e && !e.hidden && n && n.classList.contains('is-invalid')) })()`)
  assert.match(await page.evaluate<string>(`document.querySelector('#triggers-detail .trig-form-error').textContent`), /名称不能为空/)
  await layoutCheck(page, viewport, `${label} validation`)
  await snap("validation")
  return { label, from, page, shots, snap }
}

async function fillTriggerForm(page: Page, label: string): Promise<string> {
  assert.equal(await page.evaluate<boolean>(`document.querySelector('#triggers-detail .trig-kind-btn[data-trigger-kind="cron"]').classList.contains('is-active')`), true)
  await click(page, '#triggers-detail .trig-kind-btn[data-trigger-kind="every"]')
  await page.waitFor(`document.querySelector('#triggers-detail .trig-kind-btn[data-trigger-kind="every"]').classList.contains('is-active')`)
  assert.match(await page.evaluate<string>(`document.querySelector('#triggers-detail [name="expr"]').placeholder`), /every 15m/)
  await click(page, '#triggers-detail .trig-kind-btn[data-trigger-kind="cron"]')
  await page.waitFor(`document.querySelector('#triggers-detail .trig-kind-btn[data-trigger-kind="cron"]').classList.contains('is-active')`)
  const name = `每日巡检 ${label}`
  await setField(page, "name", name)
  await setField(page, "expr", "0 9 * * *")
  await setField(page, "title", "每日巡检焦点")
  await setField(page, "goal", "检查当天状态并汇报")
  await setField(page, "stages", "检查, 汇总")
  await setField(page, "token_budget", "5000")
  await setField(page, "max_steps", "12")
  await setField(page, "cwd", fixture.workspace)
  assert.match((await previewState(page)).effective, /有效时区：.+（继承全局）/)
  await sleep(360)
  let preview = await previewState(page)
  if (preview.count !== 3) {
    await click(page, "#triggers-detail .trig-preview-btn")
    preview = await waitPreview(page)
  }
  assert.equal(preview.count, 3)
  assert.match(preview.tz, /未来 3 次/)
  for (const item of preview.items) assert.match(String(item), /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
  assert.equal(preview.errorHidden, true)
  await setField(page, "timezone", "UTC")
  await sleep(360)
  preview = await previewState(page)
  if (preview.count !== 3) {
    await click(page, "#triggers-detail .trig-preview-btn")
    preview = await waitPreview(page)
  }
  assert.match(preview.effective, /有效时区：UTC$/)
  assert.match(preview.tz, /UTC/)
  await setField(page, "timezone", "")
  await sleep(360)
  assert.match((await previewState(page)).effective, /继承全局/)
  return name
}

async function saveNewTrigger(page: Page, viewport: Vp, label: string, name: string, snap: (name: string) => Promise<void>): Promise<void> {
  await page.evaluate(`(() => { document.querySelector('#triggers-detail .trig-save').focus(); return true })()`)
  await pressKey(page, "Enter")
  await waitListOne(page, name)
  const created = await cardFacts(page)
  assert.match(created.name, new RegExp(name))
  assert.match(created.state, /已启用/)
  assert.equal(created.toggle, "暂停")
  assert.equal(created.run, "立即试跑")
  assert.match(created.desc, /每日巡检焦点/)
  assert.match(created.desc, /2 阶段/)
  assert.match(created.schedule, /0 9 \* \* \*/)
  assert.match(created.schedule, /每天 09:00/)
  assert.match(created.meta, /时区：.+（继承）/)
  assert.match(created.meta, /下次：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
  assert.match(created.meta, /上次：尚未运行/)
  assert.equal(await page.evaluate<string>(`document.getElementById('triggers-count').textContent`), "1 个触发器")
  await layoutCheck(page, viewport, `${label} list`)
  await snap("list")
  const listed = await apiJson("/api/v1/triggers")
  assert.equal(listed.body.items.length, 1)
  const first = listed.body.items[0]
  assert.equal(first.name, name)
  assert.equal(first.kind, "cron")
  assert.equal(first.timezoneInherited, true)
  assert.equal(first.timezone, first.effectiveTimezone)
  assert.deepEqual(first.template.stages, ["检查", "汇总"])
  assert.equal(first.template.tokenBudget, 5000)
  assert.equal(first.template.maxSteps, 12)
}

async function editTrigger(page: Page, viewport: Vp, label: string, name: string): Promise<string> {
  await click(page, "#triggers-list .trig-card-main")
  await waitDetail(page)
  await page.waitFor(`document.querySelector('#triggers-detail [name="name"]').value === ${JSON.stringify(name)}`)
  assert.equal(await page.evaluate<string>(`document.querySelector('#triggers-detail [name="title"]').value`), "每日巡检焦点")
  assert.equal(await page.evaluate<string>(`document.querySelector('#triggers-detail [name="goal"]').value`), "检查当天状态并汇报")
  assert.equal(await page.evaluate<string>(`document.querySelector('#triggers-detail [name="stages"]').value`), "检查, 汇总")
  assert.equal(await page.evaluate<string>(`document.querySelector('#triggers-detail [name="token_budget"]').value`), "5000")
  assert.equal(await page.evaluate<string>(`document.querySelector('#triggers-detail [name="max_steps"]').value`), "12")
  await waitPreview(page)
  assert.match(await page.evaluate<string>(`document.querySelector('#triggers-detail .trig-tz').textContent`), /继承全局/)
  assert.equal(await page.evaluate<boolean>(`document.querySelector('#triggers-detail .trig-history-empty').hidden`), false)
  const editedName = `${name}改`
  await setField(page, "name", editedName)
  await setField(page, "catch_up", "once_within")
  await page.waitFor(`document.querySelector('#triggers-detail [name="grace_ms"]').disabled === false`)
  await setField(page, "grace_ms", "60000")
  await setField(page, "max_runs_per_day", "5")
  await setCheck(page, "notify_failures", true)
  await setField(page, "precheck_command", "true")
  await setField(page, "precheck_timeout_ms", "3000")
  await setField(page, "precheck_on_error", "run")
  await click(page, "#triggers-detail .trig-save")
  await waitListOne(page, editedName)
  await layoutCheck(page, viewport, `${label} edited list`)
  const listedEdited = await apiJson("/api/v1/triggers")
  assert.equal(listedEdited.body.items[0].name, editedName)
  assert.equal(listedEdited.body.items[0].catchUp, "once_within")
  assert.equal(listedEdited.body.items[0].graceMs, 60000)
  assert.equal(listedEdited.body.items[0].maxRunsPerDay, 5)
  assert.deepEqual(listedEdited.body.items[0].template.stages, ["检查", "汇总"])
  assert.equal(listedEdited.body.items[0].timezoneInherited, true)
  assert.deepEqual(listedEdited.body.items[0].template.precheck, { command: "true", timeoutMs: 3000, onError: "run" })
  return editedName
}

async function toggleTrigger(page: Page, viewport: Vp): Promise<void> {
  if (viewport.mobile) await tap(page, "#triggers-list .trig-toggle")
  else await click(page, "#triggers-list .trig-toggle")
  await page.waitFor(`document.querySelector('#triggers-list .trig-state').textContent === '已暂停' && document.querySelector('#triggers-list .trig-toggle').textContent === '启用'`, 15_000)
  await click(page, "#triggers-list .trig-toggle")
  await page.waitFor(`document.querySelector('#triggers-list .trig-state').textContent === '已启用' && document.querySelector('#triggers-list .trig-toggle').textContent === '暂停'`, 15_000)
}

async function runAndCheckHistory(page: Page, viewport: Vp, label: string, snap: (name: string) => Promise<void>): Promise<void> {
  if (viewport.mobile) await tap(page, "#triggers-list .trig-run")
  else await click(page, "#triggers-list .trig-run")
  await page.waitFor(`(() => { const r = document.getElementById('triggers-run-result'); const link = r && r.querySelector('.trig-focus-link'); return !!(r && !r.hidden && r.textContent.includes('试跑结果：已创建 Focus') && link) })()`, 25_000)
  const runFacts = await page.evaluate<Record<string, any>>(`(() => { const r = document.getElementById('triggers-run-result'); const a = r.querySelector('.trig-focus-link'); return { text: r.textContent, href: a.getAttribute('href'), focusId: a.dataset.focusId || '' } })()`)
  assert.match(runFacts.text, /试跑结果：已创建 Focus/)
  assert.match(runFacts.href, /^#\/focus\/[^/]+\/agent$/)
  assert.ok(runFacts.focusId.length > 0)
  await page.waitFor(`document.querySelector('#triggers-list .trig-meta').textContent.includes('上次：已创建 Focus')`, 15_000)
  await layoutCheck(page, viewport, `${label} run result`)
  await snap("run")
  await click(page, "#triggers-list .trig-card-main")
  await waitDetail(page)
  await page.waitFor(`document.querySelectorAll('#triggers-detail .trig-history .trig-run').length >= 1`, 20_000)
  const historyFacts = await page.evaluate<Record<string, any>>(`(() => { const row = document.querySelector('#triggers-detail .trig-history .trig-run'); const a = row.querySelector('.trig-focus-link'); return { text: row.textContent, href: a ? a.getAttribute('href') : '', count: document.querySelectorAll('#triggers-detail .trig-history .trig-run').length } })()`)
  assert.ok(historyFacts.count >= 1)
  assert.match(historyFacts.text, /已创建 Focus/)
  assert.match(historyFacts.text, /计划 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
  assert.match(historyFacts.text, /耗时/)
  assert.match(historyFacts.href, /^#\/focus\/[^/]+\/agent$/)
  await page.evaluate(`(() => { const h = document.querySelector('#triggers-detail .trig-history'); if (h) h.scrollIntoView({ block: 'start' }); return true })()`)
  await sleep(180)
  await layoutCheck(page, viewport, `${label} history`)
  await snap("history")
}

async function precheckSkipRun(page: Page, viewport: Vp, label: string, snap: (name: string) => Promise<void>): Promise<void> {
  await setField(page, "precheck_command", "echo already-done; exit 10")
  await setField(page, "precheck_timeout_ms", "3000")
  await setField(page, "overlap", "allow")
  await click(page, "#triggers-detail .trig-save")
  await page.waitFor(`(() => { const d = document.getElementById('triggers-detail'); return !!(d && d.hidden) })()`, 20_000)
  if (viewport.mobile) await tap(page, "#triggers-list .trig-run")
  else await click(page, "#triggers-list .trig-run")
  await page.waitFor(`(() => { const r = document.getElementById('triggers-run-result'); return !!(r && !r.hidden && r.textContent.includes('试跑结果：已跳过：前置检查跳过：already-done') && !r.querySelector('.trig-focus-link')) })()`, 25_000)
  assert.match(await page.evaluate<string>(`document.querySelector('#triggers-list .trig-meta').textContent`), /上次：已跳过/)
  const listed = await apiJson("/api/v1/triggers")
  const item = listed.body.items.find((entry: any) => entry.name.includes(label))
  assert.ok(item)
  const detail = await apiJson(`/api/v1/triggers/${encodeURIComponent(String(item.id))}`)
  assert.equal(detail.body.item.lastStatus, "skipped")
  assert.equal(detail.body.runs[0].status, "skipped")
  assert.equal(detail.body.runs[0].skipReason, "precheck: already-done")
  assert.equal(detail.body.runs[0].focusId, null)
  await layoutCheck(page, viewport, `${label} precheck skip result`)
  await snap("precheck-skip")
  await click(page, "#triggers-list .trig-card-main")
  await waitDetail(page)
  await page.waitFor(`document.querySelector('#triggers-detail .trig-history .trig-run .trig-run-reason')?.textContent?.includes('前置检查跳过：already-done')`, 20_000)
  await layoutCheck(page, viewport, `${label} precheck skip history`)
}

async function deleteAndConfirm(page: Page, viewport: Vp, label: string, snap: (name: string) => Promise<void>): Promise<void> {
  await click(page, "#triggers-detail .trig-delete")
  await page.waitFor(`(() => { const c = document.querySelector('#triggers-detail .trig-confirm'); const a = document.querySelector('#triggers-detail .trig-actions'); return !!(c && !c.hidden && a && a.hidden) })()`)
  const confirm = await page.evaluate<string>(`document.querySelector('#triggers-detail .trig-confirm').textContent`)
  assert.match(confirm, /级联删除运行历史/)
  assert.match(confirm, /已创建的 Focus 不会被取消/)
  await sleep(100)
  await layoutCheck(page, viewport, `${label} delete confirm`)
  await snap("delete-confirm")
  await click(page, "#triggers-detail .trig-confirm-cancel")
  await page.waitFor(`(() => { const c = document.querySelector('#triggers-detail .trig-confirm'); const a = document.querySelector('#triggers-detail .trig-actions'); return !!(c && c.hidden && a && !a.hidden) })()`)
  await click(page, "#triggers-detail .trig-delete")
  await page.waitFor(`(() => { const c = document.querySelector('#triggers-detail .trig-confirm'); return !!(c && !c.hidden) })()`)
  await click(page, "#triggers-detail .trig-confirm-delete")
  await waitEmpty(page)
  assert.equal(await page.evaluate<number>(`document.getElementById('triggers-list').querySelectorAll('.trig-card').length`), 0)
  const afterDelete = await apiJson("/api/v1/triggers")
  assert.equal(afterDelete.body.items.length, 0)
}

async function runScenario(devtools: Devtools, viewport: Vp, theme: "light" | "dark"): Promise<void> {
  const { label, from, page, shots, snap } = await openScenario(devtools, viewport, theme)
  try {
    const name = await fillTriggerForm(page, label)
    await saveNewTrigger(page, viewport, label, name, snap)
    await editTrigger(page, viewport, label, name)
    await toggleTrigger(page, viewport)
    await runAndCheckHistory(page, viewport, label, snap)
    await precheckSkipRun(page, viewport, label, snap)
    await deleteAndConfirm(page, viewport, label, snap)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has errors`)
    console.log(`trigger shots ${label}: ${shots.join(", ")}`)
  } finally {
    await page.close()
  }
}

before(async () => {
  await mkdir(SHOTS, { recursive: true })
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-triggers-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-triggers-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-triggers-e2e-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  try {
    const running = await startServer({
      root,
      agent: "triggers-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
      triggers: { enabled: false },
    })
    const devtools = await connect(await waitForSocket(port))
    const origin = `http://127.0.0.1:${running.port}`
    fixture = { running, origin, url: origin + "/", root, workspace, profile, chrome, devtools }
  } catch (error) {
    await closeChrome(chrome)
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
    await rm(profile, { recursive: true, force: true })
    throw error
  }
})

after(async () => {
  if (!fixture) return
  fixture.devtools?.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  await rm(fixture.root, { recursive: true, force: true })
  await rm(fixture.workspace, { recursive: true, force: true })
  await rm(fixture.profile, { recursive: true, force: true })
})

test("triggers work page runs the full flow at desktop and mobile in light and dark", { timeout: 240_000 }, async (t) => {
  for (const theme of ["light", "dark"] as const) {
    for (const viewport of [DESKTOP, MOBILE]) {
      await t.test(`${viewport.label} ${theme}`, async () => {
        await runScenario(fixture.devtools, viewport, theme)
      })
    }
  }
})
