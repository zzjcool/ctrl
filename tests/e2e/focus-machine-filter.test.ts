import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { markFocusDelivered } from "../../src/memory/focus-delivery.ts"
import { transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import {
  connect,
  consoleErrors,
  freePort,
  openPage,
  sleep,
  waitForSocket,
  type Devtools,
  type PageContext,
} from "../support/browser-e2e.ts"
import { closeChrome, spawnChrome } from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const SHOTS = "/tmp/ctrl-focus-machine-filter-shots"
const GPU_ID = "mach-e2e-gpu"
const MAC_ID = "mach-e2e-mac"
const LOCAL_LIVE_ID = "foc-e2e-local-live"
const GPU_LIVE_ID = "foc-e2e-gpu-live"
const GPU_UNREAD_ID = "foc-e2e-gpu-unread"
const GPU_DONE_ID = "foc-e2e-gpu-done"
const LOCAL_DONE_ID = "foc-e2e-local-done"
const FILTER_KEY = "ctrl-focus-machine-filter"

function seed(db: NonNullable<ReturnType<RunningServer["ctx"]["memory"]["handle"]>>, workspace: string, root: string): void {
  const now = "2026-12-28T12:00:00.000Z"
  const insert = db.prepare(
    `INSERT INTO machines (id, name, kind, host, port, username, credential_ref, tags_json, roots_json, default_root, policy_json, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insert.run(GPU_ID, "GPU", "ssh", "127.0.0.1", 22, "root", null, "[]", "[]", "", "{}", "unknown", now, now)
  insert.run(MAC_ID, "Mac", "ssh", "127.0.0.1", 22, "root", null, "[]", "[]", "", "{}", "unknown", now, now)
  upsertFocus(db, { id: LOCAL_LIVE_ID, title: "本机实时任务 MQTT", text: "本机在办事项", state: "open", accept: "完成", now: new Date(now) })
  const actor = (id: string, title: string, extra: Record<string, unknown>) =>
    createActorFocus(db, {
      id,
      title,
      goal: `${title} 的目标`,
      cwd: workspace,
      sessionDir: path.join(root, "focus", id),
      now,
      ...extra,
    })
  actor(GPU_LIVE_ID, "GPU 远端任务 MQTT", { machineId: GPU_ID, machineName: "GPU" })
  updateActorFocusStatus(db, GPU_LIVE_ID, "running")
  actor(GPU_UNREAD_ID, "GPU 交付未读 MQTT", { machineId: GPU_ID, machineName: "GPU" })
  updateActorFocusStatus(db, GPU_UNREAD_ID, "running")
  updateActorFocusState(db, GPU_UNREAD_ID, "done", { now, evidence: ["GPU 交付完成"] })
  markFocusDelivered(db, { focusId: GPU_UNREAD_ID, deliveredAt: now, noticeSeq: 1, noticeSummary: "GPU 交付摘要 MQTT" })
  actor(GPU_DONE_ID, "GPU 已完成 MQTT", { machineId: GPU_ID, machineName: "GPU" })
  updateActorFocusStatus(db, GPU_DONE_ID, "running")
  updateActorFocusState(db, GPU_DONE_ID, "done", { now, evidence: ["GPU 完成"] })
  upsertFocus(db, { id: LOCAL_DONE_ID, title: "本机已完成 MQTT", text: "本机完成正文", state: "open", accept: "完成", now: new Date(now) })
  transitionFocus(db, {
    id: LOCAL_DONE_ID,
    state: "done",
    evidence: ["本机完成"],
    system: true,
    systemKind: "internal-migration",
    systemReason: "e2e seed",
    now: new Date(now),
  })
}

function rowIds(page: PageContext, listId: string): Promise<string[]> {
  return page.evaluate<string[]>(
    `Array.from(document.querySelectorAll('#${listId} .focus-item')).map((row) => String(row.dataset.focusId || row.dataset.id || ''))`,
  )
}

function clickSelectValue(page: PageContext, value: string): Promise<boolean> {
  return page.evaluate<boolean>(`(() => {
    const select = document.getElementById('focus-machine-filter')
    select.value = ${JSON.stringify(value)}
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
}

function filterFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate<Record<string, any>>(`(() => {
    const select = document.getElementById('focus-machine-filter')
    const label = document.querySelector('label[for="focus-machine-filter"]')
    const panel = document.getElementById('focus-panel')
    const box = select.getBoundingClientRect()
    const style = getComputedStyle(select)
    return {
      value: select.value,
      options: Array.from(select.options).map((option) => ({ value: option.value, text: option.textContent })),
      label: label ? label.textContent : '',
      ariaLabel: select.getAttribute('aria-label') || '',
      height: box.height,
      font: parseFloat(style.fontSize),
      left: box.left,
      right: box.right,
      viewport: window.innerWidth,
      insidePanel: box.left >= panel.getBoundingClientRect().left - 1 && box.right <= panel.getBoundingClientRect().right + 1,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      panelOverflow: panel.scrollWidth - panel.clientWidth,
      doneTitle: document.getElementById('focus-done-title').textContent,
      doneHeadHidden: document.getElementById('focus-done-head').hidden,
      emptyHidden: document.getElementById('focus-empty').hidden,
      filterEmptyHidden: document.getElementById('focus-filter-empty').hidden,
      filterEmptyText: document.getElementById('focus-filter-empty-text').textContent,
      resetText: document.getElementById('focus-filter-empty-reset').textContent,
      resetHeight: document.getElementById('focus-filter-empty-reset').getBoundingClientRect().height,
      storage: localStorage.getItem(${JSON.stringify(FILTER_KEY)}),
      query: new URL(location.href).searchParams.get('machine'),
      lang: document.documentElement.lang,
    }
  })()`)
}

async function setServerLanguage(origin: string, language: "zh-CN" | "en-US"): Promise<void> {
  const response = await fetch(`${origin}api/v1/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: { language } }),
  })
  assert.equal(response.ok, true, `server language ${language}`)
}

async function preparePage(page: PageContext, locale: "zh-CN" | "en-US", theme: "light" | "dark"): Promise<void> {
  await page.evaluate(`(() => {
    localStorage.removeItem(${JSON.stringify(FILTER_KEY)})
    localStorage.setItem('ctrl-theme', ${JSON.stringify(theme)})
    ${locale === "en-US" ? "localStorage.setItem('ctrl-locale', 'en-US')" : "localStorage.removeItem('ctrl-locale')"}
    document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})
    return true
  })()`)
  await page.reload()
  await page.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`)
  await page.waitFor(`document.getElementById('focus-machine-filter') && document.getElementById('focus-machine-filter').value === ''`)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${LOCAL_LIVE_ID}"]') && document.querySelector('.focus-item[data-focus-id="${GPU_LIVE_ID}"]')`)
  await page.waitFor(`document.getElementById('focus-done-title')?.textContent === ${JSON.stringify(locale === "en-US" ? "Done: 2" : "已完成 2")}`)
  await sleep(120)
}

async function assertDefaultAll(page: PageContext, label: string, locale: "zh-CN" | "en-US"): Promise<void> {
  const facts = await filterFacts(page)
  assert.equal(facts.value, "")
  assert.deepEqual(facts.options.map((option: any) => option.value), ["", "local", GPU_ID, MAC_ID])
  assert.equal(facts.options[0].text, locale === "en-US" ? "All machines" : "全部机器")
  assert.equal(facts.options[1].text, locale === "en-US" ? "Local machine" : "本机")
  assert.equal(facts.options[2].text, "GPU")
  assert.equal(facts.label, locale === "en-US" ? "Machine" : "机器")
  assert.equal(facts.ariaLabel, locale === "en-US" ? "Filter Focus by machine" : "按机器筛选 Focus")
  assert.ok(facts.height >= 44, `${label} filter select height ${facts.height} >= 44`)
  assert.ok(facts.font >= 16, `${label} filter select font ${facts.font} >= 16`)
  assert.ok(facts.left >= 0 && facts.right <= facts.viewport + 0.5, `${label} select stays inside viewport`)
  assert.equal(facts.insidePanel, true, `${label} select stays inside panel`)
  assert.equal(facts.docOverflow <= 1, true, `${label} document overflow ${facts.docOverflow}`)
  assert.equal(facts.bodyOverflow <= 1, true, `${label} body overflow ${facts.bodyOverflow}`)
  assert.equal(facts.panelOverflow <= 1, true, `${label} panel overflow ${facts.panelOverflow}`)
  assert.equal(facts.query, null)
  assert.equal(facts.storage, null)
  assert.deepEqual(await rowIds(page, "focus-list"), [LOCAL_LIVE_ID])
  assert.deepEqual(await rowIds(page, "focus-run"), [GPU_LIVE_ID])
  assert.deepEqual(await rowIds(page, "focus-unread"), [GPU_UNREAD_ID])
  const machineTag = await page.evaluate<string>(`document.querySelector('#focus-run .focus-item[data-focus-id="${GPU_LIVE_ID}"] .focus-machine')?.textContent || ''`)
  assert.equal(machineTag, "GPU", `${label} remote card keeps its machine badge`)
  const doneText = await page.evaluate<string>(`document.getElementById('focus-done-title').textContent`)
  assert.equal(doneText, locale === "en-US" ? "Done: 2" : "已完成 2")
}

async function verifyCompactPage(page: PageContext, prefix: string, label: string, locale: "zh-CN" | "en-US"): Promise<void> {
  await page.screenshot(`${prefix}-default-all.png`)
  await clickSelectValue(page, MAC_ID)
  await page.waitFor(`document.getElementById('focus-filter-empty').hidden === false`)
  const empty = await filterFacts(page)
  assert.equal(empty.filterEmptyText, locale === "en-US" ? "No Focus on this machine yet" : "这台机器还没有 Focus")
  assert.equal(empty.resetText, locale === "en-US" ? "View all machines" : "查看全部机器")
  assert.equal(empty.emptyHidden, true)
  assert.equal(empty.doneHeadHidden, true)
  assert.ok(empty.resetHeight >= 44, `${label} reset target ${empty.resetHeight} >= 44`)
  assert.equal(empty.docOverflow <= 1, true, `${label} empty overflow ${empty.docOverflow}`)
  assert.equal(empty.panelOverflow <= 1, true, `${label} empty panel overflow ${empty.panelOverflow}`)
  await page.screenshot(`${prefix}-empty-mac.png`)
  await page.evaluate(`document.getElementById('focus-filter-empty-reset').click()`)
  await page.waitFor(`document.getElementById('focus-machine-filter').value === '' && Boolean(document.querySelector('.focus-item[data-focus-id="${GPU_LIVE_ID}"]'))`)
}

async function verifySelectionsAndDone(page: PageContext, prefix: string, label: string, locale: "zh-CN" | "en-US"): Promise<void> {
  await page.evaluate(`document.getElementById('focus-machine-filter').focus()`)
  assert.equal(await page.evaluate<string>(`String(document.activeElement?.id || '')`), "focus-machine-filter", `${label} filter select is focusable`)
  await page.screenshot(`${prefix}-default-all.png`)
  await page.evaluate(`document.getElementById('focus-done-toggle').click()`)
  await page.waitFor(`Array.from(document.querySelectorAll('#focus-done-list .focus-item')).length === 2`)
  assert.deepEqual((await rowIds(page, "focus-done-list")).sort(), [GPU_DONE_ID, LOCAL_DONE_ID])
  await page.screenshot(`${prefix}-done-expanded.png`)
  await clickSelectValue(page, GPU_ID)
  await page.waitFor(`document.getElementById('focus-machine-filter').value === ${JSON.stringify(GPU_ID)} && document.querySelector('#focus-run .focus-item[data-focus-id="${GPU_LIVE_ID}"]')`)
  await page.waitFor(`document.getElementById('focus-done-title').textContent === ${JSON.stringify(locale === "en-US" ? "Done: 1" : "已完成 1")}`)
  await page.waitFor(`Array.from(document.querySelectorAll('#focus-done-list .focus-item')).map((row) => row.dataset.focusId || row.dataset.id).join() === ${JSON.stringify(GPU_DONE_ID)}`)
  await sleep(120)
  assert.deepEqual(await rowIds(page, "focus-list"), [])
  assert.deepEqual(await rowIds(page, "focus-run"), [GPU_LIVE_ID])
  assert.deepEqual(await rowIds(page, "focus-unread"), [GPU_UNREAD_ID])
  assert.deepEqual(await rowIds(page, "focus-done-list"), [GPU_DONE_ID])
  const gpuFacts = await filterFacts(page)
  assert.equal(gpuFacts.query, GPU_ID)
  assert.deepEqual(JSON.parse(String(gpuFacts.storage)), { v: 2, machine: GPU_ID })
  assert.equal(gpuFacts.docOverflow <= 1, true, `${label} GPU overflow ${gpuFacts.docOverflow}`)
  await page.screenshot(`${prefix}-gpu.png`)
  await clickSelectValue(page, "local")
  await page.waitFor(`document.getElementById('focus-machine-filter').value === 'local' && Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${LOCAL_LIVE_ID}"]'))`)
  await page.waitFor(`Array.from(document.querySelectorAll('#focus-done-list .focus-item')).map((row) => row.dataset.focusId || row.dataset.id).join() === ${JSON.stringify(LOCAL_DONE_ID)}`)
  await sleep(120)
  assert.deepEqual(await rowIds(page, "focus-list"), [LOCAL_LIVE_ID])
  assert.deepEqual(await rowIds(page, "focus-run"), [])
  assert.deepEqual(await rowIds(page, "focus-unread"), [])
  assert.deepEqual(await rowIds(page, "focus-done-list"), [LOCAL_DONE_ID])
  assert.equal((await filterFacts(page)).query, "local")
  await page.screenshot(`${prefix}-local.png`)
  await clickSelectValue(page, "")
  await page.waitFor(`document.getElementById('focus-machine-filter').value === '' && Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${LOCAL_LIVE_ID}"]')) && Boolean(document.querySelector('#focus-run .focus-item[data-focus-id="${GPU_LIVE_ID}"]'))`)
  await sleep(150)
  const allFacts = await filterFacts(page)
  assert.equal(allFacts.query, null)
  assert.equal(allFacts.storage, null)
  assert.equal(allFacts.doneHeadHidden, false)
}

async function verifyEmptyAndReload(page: PageContext, prefix: string, label: string, locale: "zh-CN" | "en-US"): Promise<void> {
  await clickSelectValue(page, MAC_ID)
  await page.waitFor(`document.getElementById('focus-machine-filter').value === ${JSON.stringify(MAC_ID)} && document.getElementById('focus-filter-empty').hidden === false`)
  await page.waitFor(`document.getElementById('focus-done-head').hidden === true`)
  await page.waitFor(`document.querySelectorAll('#focus-list .focus-item, #focus-run .focus-item, #focus-unread .focus-item').length === 0`)
  await sleep(140)
  const emptyFacts = await filterFacts(page)
  assert.equal(emptyFacts.emptyHidden, true)
  assert.equal(emptyFacts.filterEmptyText, locale === "en-US" ? "No Focus on this machine yet" : "这台机器还没有 Focus")
  assert.equal(emptyFacts.resetHeight >= 44, true, `${label} reset height ${emptyFacts.resetHeight} >= 44`)
  assert.deepEqual(await rowIds(page, "focus-list"), [])
  assert.deepEqual(await rowIds(page, "focus-run"), [])
  assert.deepEqual(await rowIds(page, "focus-unread"), [])
  await page.screenshot(`${prefix}-empty-mac.png`)
  await page.evaluate(`document.getElementById('focus-filter-empty-reset').click()`)
  await page.waitFor(`document.getElementById('focus-machine-filter').value === '' && Boolean(document.querySelector('.focus-item[data-focus-id="${GPU_LIVE_ID}"]'))`)
  await page.waitFor(`document.getElementById('focus-filter-empty').hidden === true`)
  await clickSelectValue(page, GPU_ID)
  await page.waitFor(`document.getElementById('focus-machine-filter').value === ${JSON.stringify(GPU_ID)} && new URL(location.href).searchParams.get('machine') === ${JSON.stringify(GPU_ID)}`)
  await page.reload()
  await page.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting') && document.getElementById('focus-machine-filter')?.value === ${JSON.stringify(GPU_ID)}`)
  await page.waitFor(`Boolean(document.querySelector('#focus-run .focus-item[data-focus-id="${GPU_LIVE_ID}"]'))`)
  assert.deepEqual(await rowIds(page, "focus-list"), [])
  assert.deepEqual(await rowIds(page, "focus-run"), [GPU_LIVE_ID])
  await clickSelectValue(page, "")
  await page.waitFor(`document.getElementById('focus-machine-filter').value === '' && !new URL(location.href).searchParams.get('machine')`)
  await page.reload()
  await page.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting') && document.getElementById('focus-machine-filter')?.value === ''`)
  await page.waitFor(`Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${LOCAL_LIVE_ID}"]')) && Boolean(document.querySelector('#focus-run .focus-item[data-focus-id="${GPU_LIVE_ID}"]'))`)
}

async function verifyLocaleViewport(devtools: Devtools, url: string, width: number, height: number, mobile: boolean, dpr: number, theme: "light" | "dark", locale: "zh-CN" | "en-US", full: boolean): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, `${url}#/focus`, { width, height, mobile, dpr }, theme, SHOTS)
  const prefix = `${width}-${theme}-${locale}`
  try {
    await preparePage(page, locale, theme)
    const label = `${width}px ${theme} ${locale}`
    await assertDefaultAll(page, label, locale)
    if (!full) await verifyCompactPage(page, prefix, label, locale)
    else {
      await verifySelectionsAndDone(page, prefix, label, locale)
      await verifyEmptyAndReload(page, prefix, label, locale)
    }
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console errors`)
  } finally {
    await page.close()
  }
}

async function verifyCompatibility(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, `${url}#/focus`, { width: 1280, height: 900, mobile: false, dpr: 1 }, "light", SHOTS)
  try {
    await preparePage(page, "zh-CN", "light")
    await page.evaluate(`localStorage.setItem(${JSON.stringify(FILTER_KEY)}, 'local'); true`)
    await page.reload()
    await page.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting') && document.getElementById('focus-machine-filter')?.value === ''`)
    await page.waitFor(`Boolean(document.querySelector('.focus-item[data-focus-id="${GPU_LIVE_ID}"]'))`)
    assert.equal(await page.evaluate<string>(`localStorage.getItem(${JSON.stringify(FILTER_KEY)}) ?? ''`), "", "legacy local default is removed")
    assert.deepEqual(await rowIds(page, "focus-run"), [GPU_LIVE_ID])
    await page.evaluate(`localStorage.setItem(${JSON.stringify(FILTER_KEY)}, ${JSON.stringify(JSON.stringify({ v: 2, machine: GPU_ID }))}); localStorage.removeItem('ctrl-locale'); true`)
    await page.devtools.send("Page.navigate", { url: `${url}?machine=local#/focus` }, page.sessionId)
    await page.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting') && document.getElementById('focus-machine-filter')?.value === 'local'`)
    await page.waitFor(`Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${LOCAL_LIVE_ID}"]'))`)
    assert.deepEqual(await rowIds(page, "focus-run"), [])
    assert.equal(await page.evaluate<string>(`new URL(location.href).searchParams.get('machine') || ''`), "local")
    await page.devtools.send("Page.navigate", { url: `${url}?machine=${GPU_ID}#/focus` }, page.sessionId)
    await page.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting') && document.getElementById('focus-machine-filter')?.value === ${JSON.stringify(GPU_ID)}`)
    await page.waitFor(`Boolean(document.querySelector('#focus-run .focus-item[data-focus-id="${GPU_LIVE_ID}"]'))`)
    assert.deepEqual(await rowIds(page, "focus-list"), [])
    assert.equal(await page.evaluate<string>(`new URL(location.href).searchParams.get('machine') || ''`), GPU_ID)
    await page.devtools.send("Page.navigate", { url: `${url}?machine=all#/focus` }, page.sessionId)
    await page.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting') && document.getElementById('focus-machine-filter')?.value === ''`)
    await page.waitFor(`Boolean(document.querySelector('.focus-item[data-focus-id="${GPU_LIVE_ID}"]'))`)
    assert.equal(await page.evaluate<string>(`new URL(location.href).searchParams.get('machine') || ''`), "all")
    assert.deepEqual(consoleErrors(devtools.events, from), [], "compatibility console errors")
  } finally {
    await page.close()
  }
}

test("focus machine filter defaults to all, keeps manual filtering, URL and legacy storage, and works at 1280 and 390 in both themes and locales", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-filter-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-filter-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-filter-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  try {
    running = await startServer({
      root,
      agent: "focus-machine-filter-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seed(db, workspace, root)
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const [width, height, mobile, dpr, theme] of [
      [1280, 900, false, 1, "light"],
      [1280, 900, false, 1, "dark"],
      [390, 844, true, 3, "light"],
      [390, 844, true, 3, "dark"],
    ] as const) {
      await verifyLocaleViewport(devtools, url, width, height, mobile, dpr, theme, "zh-CN", true)
    }
    await setServerLanguage(url, "en-US")
    await verifyLocaleViewport(devtools, url, 1280, 900, false, 1, "light", "en-US", false)
    await verifyLocaleViewport(devtools, url, 390, 844, true, 3, "dark", "en-US", false)
    await setServerLanguage(url, "zh-CN")
    await verifyCompatibility(devtools, url)
    devtools.close()
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
