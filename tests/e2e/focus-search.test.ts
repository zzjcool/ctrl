import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { upsertFocus, transitionFocus } from "../../src/memory/focus.ts"
import { markFocusDelivered } from "../../src/memory/focus-delivery.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import { archiveSettledFocus } from "../../src/memory/focus-archive.ts"
import { rmTree } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ROLE_ID = "foc-e2e-live-role"
const OPEN_ID = "foc-e2e-open"
const QUEUED_ID = "foc-e2e-queued"
const REVIEW_ID = "foc-e2e-review"
const UNREAD_ID = "foc-e2e-unread"
const ASK_ID = "foc-e2e-ask"
const FINISHED_ID = "foc-e2e-finished"
const ARCHIVED_ID = "foc-e2e-archived"

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free devtools port"))))
    })
  })
}

async function waitForSocket(port: number): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) })
      if (response.ok) {
        const body = (await response.json()) as { webSocketDebuggerUrl?: string }
        if (typeof body.webSocketDebuggerUrl === "string" && body.webSocketDebuggerUrl !== "") return body.webSocketDebuggerUrl
      }
    } catch {}
    await sleep(150)
  }
  throw new Error("headless chrome devtools did not answer")
}

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  events: Array<{ method: string; params: Record<string, unknown> }>
}

function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: Array<{ method: string; params: Record<string, unknown> }> = []
    let nextId = 0
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
    const socket = new WebSocket(socketUrl)
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true })
    socket.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
      const message = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } }
      if (message.id === undefined) {
        if (message.method !== undefined) events.push({ method: message.method, params: message.params ?? {} })
        return
      }
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(String(message.error.message ?? "devtools rejected")))
      else entry.resolve(message.result ?? {})
    })
    socket.addEventListener("open", () => {
      const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
        const id = (nextId += 1)
        return await new Promise((resolveCommand, rejectCommand) => {
          pending.set(id, { resolve: resolveCommand, reject: rejectCommand })
          socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
          setTimeout(() => {
            if (!pending.has(id)) return
            pending.delete(id)
            rejectCommand(new Error(`devtools ${method} timed out`))
          }, 20_000).unref()
        })
      }
      resolve({ send, events })
    })
  })
}

interface PageContext {
  devtools: Devtools
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
}

function pageContext(devtools: Devtools, sessionId: string): PageContext {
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
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/navigated or closed|Execution context was destroyed|Cannot find context/i.test(message)) throw error
      }
      await sleep(100)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  return { devtools, sessionId, evaluate, waitFor }
}

function consoleErrors(events: Array<{ method: string; params: Record<string, unknown> }>, from: number): string[] {
  const errors: string[] = []
  for (const event of events.slice(from)) {
    if (event.method === "Runtime.exceptionThrown") errors.push(`exception: ${JSON.stringify(event.params.exceptionDetails)}`)
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") errors.push(`console: ${JSON.stringify(event.params.args)}`)
    if (event.method === "Log.entryAdded") {
      const entry = event.params.entry as { level?: string; text?: string } | undefined
      if (entry?.level === "error") errors.push(`log: ${entry.text}`)
    }
  }
  return errors
}

async function openPage(devtools: Devtools, url: string, width: number, height: number, mobile: boolean): Promise<{ sessionId: string; targetId: string; context: PageContext }> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile }, sessionId)
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = mobile
    ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]
    : [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const context = pageContext(devtools, sessionId)
  await devtools.send("Page.navigate", { url }, sessionId)
  await context.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting')`)
  return { sessionId, targetId, context }
}

function applyTheme(context: PageContext, theme: string): Promise<boolean> {
  return context.evaluate<boolean>(`(() => {
    document.documentElement.dataset.theme = ${JSON.stringify(theme)}
    document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}
    return true
  })()`)
}

async function typeQuery(context: PageContext, value: string): Promise<void> {
  await context.evaluate(`(() => {
    const input = document.getElementById('focus-search-input')
    input.focus()
    input.value = ${JSON.stringify(value)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
}

function rowIds(context: PageContext, listId: string): Promise<string[]> {
  return context.evaluate<string[]>(`Array.from(document.querySelectorAll('#${listId} .focus-item')).map((row) => String(row.dataset.focusId || row.dataset.id || ''))`)
}

async function pressSlash(devtools: Devtools, context: PageContext): Promise<void> {
  await context.evaluate(`(() => {
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
    return true
  })()`)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "/", code: "Slash", text: "/", windowsVirtualKeyCode: 191 }, context.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "/", code: "Slash", windowsVirtualKeyCode: 191 }, context.sessionId)
  await sleep(120)
}

function baseFacts(context: PageContext): Promise<Record<string, any>> {
  return context.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('focus-search-input')
    const clear = document.getElementById('focus-search-clear')
    const summary = document.getElementById('focus-search-summary')
    const empty = document.getElementById('focus-search-empty')
    const search = document.getElementById('focus-search')
    const panel = document.getElementById('focus-panel')
    const inputBox = input.getBoundingClientRect()
    const panelBox = panel.getBoundingClientRect()
    const clearBox = clear.getBoundingClientRect()
    const style = getComputedStyle(input)
    const clearStyle = getComputedStyle(clear)
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      inputFontSize: parseFloat(style.fontSize),
      inputHeight: inputBox.height,
      inputLeft: inputBox.left,
      inputRight: inputBox.right,
      inputInsidePanel: inputBox.left >= panelBox.left - 1 && inputBox.right <= panelBox.right + 1,
      inputInViewport: inputBox.left >= 0 && inputBox.right <= window.innerWidth + 0.5,
      placeholder: input.getAttribute('placeholder') || '',
      inputType: input.getAttribute('type') || '',
      clearHidden: clear.hidden || clearStyle.display === 'none',
      summaryHidden: summary.hidden,
      emptyHidden: empty.hidden,
      searchMode: getComputedStyle(search).position,
      iconCount: search.querySelectorAll('.icon svg').length,
      clearWidth: clearBox.width,
      clearHeight: clearBox.height,
    }
  })()`)
}

function assertBaseFacts(base: Record<string, any>, width: number, theme: string): void {
  assert.equal(base.docOverflow, 0, `${width}px ${theme} document overflows before search`)
  assert.equal(base.bodyOverflow, 0, `${width}px ${theme} body overflows before search`)
  assert.ok(base.inputFontSize >= 16, `${width}px ${theme} search input font ${base.inputFontSize}px stays at least 16px`)
  assert.ok(base.inputHeight >= 44, `${width}px ${theme} search input stays 44px tall`)
  assert.equal(base.inputInsidePanel, true, `${width}px ${theme} search sits inside the focus panel width`)
  assert.equal(base.inputInViewport, true, `${width}px ${theme} search stays inside the viewport`)
  assert.match(String(base.placeholder), /搜 Focus/u)
  assert.equal(base.inputType, "search")
  assert.equal(base.clearHidden, true, `${width}px ${theme} clear button starts hidden`)
  assert.equal(base.summaryHidden, true)
  assert.equal(base.emptyHidden, true)
  assert.notEqual(base.searchMode, "fixed")
  assert.ok(base.iconCount >= 2, "search and clear icons hydrate")
}

function filteredFacts(context: PageContext): Promise<Record<string, any>> {
  return context.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('focus-search-input')
    const clear = document.getElementById('focus-search-clear')
    const clearBox = clear.getBoundingClientRect()
    const inputBox = input.getBoundingClientRect()
    return {
      inputValue: input.value,
      inputFocused: document.activeElement === input,
      clearHidden: clear.hidden,
      clearWidth: clearBox.width,
      clearHeight: clearBox.height,
      clearInsideInput: clearBox.top >= inputBox.top - 1 && clearBox.bottom <= inputBox.bottom + 1,
      runHead: document.getElementById('focus-run-head').textContent,
      queuedHead: document.getElementById('focus-queued-head').textContent,
      reviewHead: document.getElementById('focus-review-head').textContent,
      waitHead: document.getElementById('focus-wait-head').textContent,
      unreadTitle: document.getElementById('focus-unread-title').textContent,
      doneHeadText: document.getElementById('focus-search-done-head').textContent,
      archiveHeadText: document.getElementById('focus-search-archive-head').textContent,
      normalDoneHidden: document.getElementById('focus-done-head').hidden,
      historyHidden: document.getElementById('focus-search-history').hidden,
      emptyHidden: document.getElementById('focus-search-empty').hidden,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      inputLeft: inputBox.left,
      inputRight: inputBox.right,
      searchParam: new URL(location.href).searchParams.get('q'),
    }
  })()`)
}

async function assertFilteredGroups(devtools: Devtools, context: PageContext, sessionId: string, width: number, theme: string, mobile: boolean): Promise<void> {
  await pressSlash(devtools, context)
  const focused = await context.evaluate<string>(`String(document.activeElement && document.activeElement.id)`)
  assert.equal(focused, "focus-search-input", `${width}px ${theme} slash focuses search`)
  assert.equal(await context.evaluate<string>(`document.getElementById('focus-search-input').value`), "", "slash itself is not typed into the field")
  const focusRing = await context.evaluate<boolean>(`(() => { const input = document.getElementById('focus-search-input'); const s = getComputedStyle(input); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2 })()`)
  assert.equal(focusRing, true, `${width}px ${theme} focused search keeps a visible focus ring`)
  await devtools.send("Input.insertText", { text: "MQTT" }, sessionId)
  await context.waitFor(`document.getElementById('focus-search-summary')?.textContent === '匹配 7 条'`)
  await sleep(120)
  assert.deepEqual(await rowIds(context, "focus-run"), [ROLE_ID])
  assert.deepEqual(await rowIds(context, "focus-queued"), [QUEUED_ID])
  assert.deepEqual(await rowIds(context, "focus-review"), [REVIEW_ID])
  assert.deepEqual(await rowIds(context, "focus-wait"), [ASK_ID])
  assert.deepEqual(await rowIds(context, "focus-unread"), [UNREAD_ID])
  assert.deepEqual(await rowIds(context, "focus-list"), [])
  assert.deepEqual(await rowIds(context, "focus-search-done-list"), [FINISHED_ID])
  assert.deepEqual(await rowIds(context, "focus-search-archive-list"), [ARCHIVED_ID])
  const filtered = await filteredFacts(context)
  assert.equal(filtered.inputValue, "MQTT")
  assert.equal(filtered.inputFocused, true, `${width}px ${theme} filtering keeps focus in the input`)
  assert.equal(filtered.clearHidden, false)
  assert.equal(filtered.clearInsideInput, true, `${width}px ${theme} clear stays inside the input`)
  if (mobile) assert.ok(filtered.clearWidth >= 44 && filtered.clearHeight >= 44, `${width}px ${theme} mobile clear target is 44px: ${filtered.clearWidth}x${filtered.clearHeight}`)
  assert.equal(filtered.runHead, "在跑 1")
  assert.equal(filtered.queuedHead, "排队中 1")
  assert.equal(filtered.reviewHead, "待复核 1")
  assert.equal(filtered.waitHead, "等你处理 1")
  assert.equal(filtered.unreadTitle, "刚交付 · 未读 1")
  assert.equal(filtered.doneHeadText, "已完成 · 匹配 1")
  assert.equal(filtered.archiveHeadText, "已归档 · 匹配 1")
  assert.equal(filtered.normalDoneHidden, true)
  assert.equal(filtered.historyHidden, false)
  assert.equal(filtered.emptyHidden, true)
  assert.equal(filtered.docOverflow, 0, `${width}px ${theme} document overflows after search`)
  assert.equal(filtered.bodyOverflow, 0, `${width}px ${theme} body overflows after search`)
  assert.ok(filtered.inputLeft >= 0 && filtered.inputRight <= width + 0.5, `${width}px ${theme} search stays in viewport after filtering`)
  assert.equal(filtered.searchParam, "MQTT")
}

async function verifyNarrowQueriesAndDetail(context: PageContext, width: number, theme: string): Promise<void> {
  await typeQuery(context, "搜索框")
  await context.waitFor(`document.getElementById('focus-search-input').value === '搜索框' && document.getElementById('focus-search-summary')?.textContent === '匹配 1 条' && Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${OPEN_ID}"]'))`)
  assert.deepEqual(await rowIds(context, "focus-list"), [OPEN_ID])
  await typeQuery(context, "MQTT 实现")
  await context.waitFor(`document.getElementById('focus-search-input').value === 'MQTT 实现' && document.getElementById('focus-search-summary')?.textContent === '匹配 1 条' && document.getElementById('focus-run-head')?.textContent === '在跑 1' && document.getElementById('focus-search-history').hidden === true`)
  assert.deepEqual(await rowIds(context, "focus-run"), [ROLE_ID])
  for (const list of ["focus-queued", "focus-review", "focus-wait", "focus-unread", "focus-search-done-list", "focus-search-archive-list"]) {
    assert.deepEqual(await rowIds(context, list), [], `${width}px ${theme} ${list} hides non-matches`)
  }
  await typeQuery(context, ARCHIVED_ID)
  await context.waitFor(`document.getElementById('focus-search-input').value === '${ARCHIVED_ID}' && document.querySelector('#focus-search-archive-list .focus-item[data-focus-id="${ARCHIVED_ID}"]') && document.getElementById('focus-search-summary')?.textContent === '匹配 1 条'`)
  assert.deepEqual(await rowIds(context, "focus-search-archive-list"), [ARCHIVED_ID])
  await context.evaluate(`document.querySelector('#focus-search-archive-list .focus-item').click()`)
  await context.waitFor(`!document.getElementById('focus-detail').hidden && document.getElementById('focus-detail-title')?.textContent.includes('MQTT 归档记录')`)
  const detailState = await context.evaluate<Record<string, any>>(`({
    hash: location.hash,
    query: new URL(location.href).searchParams.get('q'),
    title: document.getElementById('focus-detail-title').textContent,
  })`)
  assert.match(String(detailState.hash), new RegExp(`^#/focus/${ARCHIVED_ID}$`, "u"))
  assert.equal(detailState.query, ARCHIVED_ID)
  await context.evaluate(`history.back(); true`)
  await context.waitFor(`document.getElementById('focus-search-input').value === '${ARCHIVED_ID}' && document.querySelector('#focus-search-archive-list .focus-item')`)
  assert.equal(await context.evaluate<boolean>(`document.getElementById('focus-detail').hidden`), true, "back returns to the filtered list")
}

async function verifyEmptyAndReset(context: PageContext, width: number, theme: string, mobile: boolean): Promise<void> {
  await typeQuery(context, "zzz-no-match")
  await context.waitFor(`document.getElementById('focus-search-empty')?.hidden === false`)
  const empty = await context.evaluate<Record<string, any>>(`(() => {
    const reset = document.getElementById('focus-search-reset')
    const box = reset.getBoundingClientRect()
    return {
      text: document.getElementById('focus-search-empty-text').textContent,
      summary: document.getElementById('focus-search-summary').textContent,
      resetText: reset.textContent,
      resetHeight: box.height,
      resetInsideViewport: box.left >= 0 && box.right <= window.innerWidth + 0.5,
      fakeEmptyHidden: document.getElementById('focus-empty').hidden,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    }
  })()`)
  assert.equal(empty.text, "没有匹配“zzz-no-match”的 Focus")
  assert.equal(empty.summary, "匹配 0 条")
  assert.equal(empty.resetText, "清空搜索")
  assert.equal(empty.resetInsideViewport, true)
  if (mobile) assert.ok(empty.resetHeight >= 44, `${width}px ${theme} mobile reset target is 44px: ${empty.resetHeight}`)
  assert.equal(empty.fakeEmptyHidden, true)
  assert.equal(empty.docOverflow, 0)
  assert.equal(empty.bodyOverflow, 0)
  assert.deepEqual(await rowIds(context, "focus-run"), [])
  assert.deepEqual(await rowIds(context, "focus-search-done-list"), [])
  await context.evaluate(`document.getElementById('focus-search-reset').click()`)
  await context.waitFor(`document.getElementById('focus-search-input').value === '' && document.querySelector('.focus-item[data-focus-id="${OPEN_ID}"]')`)
  assert.equal(await context.evaluate<string>(`document.getElementById('focus-search-summary').textContent`), "")
  assert.equal(await context.evaluate<boolean>(`document.getElementById('focus-search-clear').hidden`), true)
  assert.equal(await context.evaluate<boolean>(`document.getElementById('focus-done-head').hidden`), false)
  assert.equal(await context.evaluate<string>(`new URL(location.href).searchParams.get('q') ?? ''`), "")
}

async function verifyReloadAndEscape(devtools: Devtools, context: PageContext, sessionId: string, width: number, theme: string): Promise<void> {
  await pressSlash(devtools, context)
  await devtools.send("Input.insertText", { text: "MQTT" }, sessionId)
  await context.waitFor(`document.getElementById('focus-search-summary')?.textContent === '匹配 7 条'`)
  assert.match(String(await context.evaluate<string>(`location.href`)), /[?&]q=MQTT/u)
  await context.evaluate(`(() => { window.__ctrlReloadMark = true; return true })()`)
  await devtools.send("Page.reload", {}, sessionId)
  await context.waitFor(`typeof window.__ctrlReloadMark === "undefined" && !document.getElementById('timeline')?.classList.contains('is-booting')`)
  await applyTheme(context, theme)
  await context.waitFor(`document.getElementById('focus-search-input')?.value === 'MQTT'`)
  await context.waitFor(`document.getElementById('focus-search-summary')?.textContent === '匹配 7 条'`)
  await context.waitFor(`document.querySelector('#focus-search-archive-list .focus-item[data-focus-id="${ARCHIVED_ID}"]')`)
  await context.waitFor(`document.getElementById('focus-search-input').getBoundingClientRect().width > 0`)
  assert.deepEqual(await rowIds(context, "focus-run"), [ROLE_ID], `${width}px ${theme} reload restores the filtered run group`)
  const reloadOverflow = await context.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
  assert.equal(reloadOverflow, 0, `${width}px ${theme} reload keeps horizontal overflow at zero`)
  await context.evaluate(`document.getElementById('focus-search-input').focus()`)
  assert.equal(await context.evaluate<string>(`String(document.activeElement?.id)`), "focus-search-input", `${width}px ${theme} search accepts focus after reload`)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId)
  await sleep(120)
  const afterEscape = await context.evaluate<Record<string, any>>(`({
    value: document.getElementById('focus-search-input').value,
    query: new URL(location.href).searchParams.get('q') ?? '',
    active: String(document.activeElement?.id ?? document.activeElement?.tagName ?? ''),
  })`)
  assert.equal(afterEscape.value, "", `${width}px ${theme} escape clears value ${JSON.stringify(afterEscape)}`)
  assert.equal(afterEscape.query, "", `${width}px ${theme} escape clears q ${JSON.stringify(afterEscape)}`)
  assert.equal(afterEscape.active, "focus-search-input", `${width}px ${theme} escape keeps focus ${JSON.stringify(afterEscape)}`)
}

async function verifyViewport(devtools: Devtools, url: string, width: number, height: number, mobile: boolean, theme: string): Promise<void> {
  const from = devtools.events.length
  const session = await openPage(devtools, `${url}#/focus`, width, height, mobile)
  const { sessionId, context } = session
  try {
    await applyTheme(context, theme)
    await context.waitFor(`document.getElementById('focus-search-input') && document.getElementById('focus-search-input').getBoundingClientRect().width > 0`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${ROLE_ID}"]')`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${OPEN_ID}"]')`)
    await sleep(150)
    await context.waitFor(`document.getElementById('focus-search-input').getBoundingClientRect().height >= 44`, 3_000)
    assertBaseFacts(await baseFacts(context), width, theme)
    await assertFilteredGroups(devtools, context, sessionId, width, theme, mobile)
    await verifyNarrowQueriesAndDetail(context, width, theme)
    await verifyEmptyAndReset(context, width, theme, mobile)
    await verifyReloadAndEscape(devtools, context, sessionId, width, theme)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${width}px ${theme} console has errors`)
  } finally {
    await devtools.send("Target.closeTarget", { targetId: session.targetId })
  }
}

async function installLargeDatasetFetch(context: PageContext): Promise<void> {
  await context.evaluate(`(() => {
    const originalFetch = window.fetch.bind(window)
    const finished = Array.from({ length: 1200 }, (_, index) => ({
      id: 'foc-e2e-bulk-fin-' + index,
      title: 'BULK 历史任务 ' + index,
      text: 'BULK 批量正文 ' + index,
      state: 'done',
      unread: false,
      updatedAt: '2026-12-19T08:00:00.000Z',
      parent: null,
      children: [],
      jobs: [],
      blockedBy: [],
    }))
    const archived = Array.from({ length: 600 }, (_, index) => ({
      id: 'foc-e2e-bulk-arc-' + index,
      title: 'BULK 归档任务 ' + index,
      text: 'BULK 归档正文 ' + index,
      state: 'done',
      unread: false,
      archived: true,
      updatedAt: '2026-11-19T08:00:00.000Z',
      parent: null,
      children: [],
      jobs: [],
      blockedBy: [],
    }))
    window.fetch = (input, init) => {
      const raw = typeof input === 'string' ? input : input.url
      if (raw.startsWith('/api/v1/focus?view=finished')) {
        const parsed = new URL(raw, location.origin)
        const limit = Number(parsed.searchParams.get('limit') || 20)
        const cursor = parsed.searchParams.get('cursor')
        const offset = cursor === null || cursor === '' ? 0 : Number(cursor)
        const items = finished.slice(offset, offset + limit)
        const nextCursor = offset + items.length < finished.length ? String(offset + items.length) : null
        return Promise.resolve(new Response(JSON.stringify({ items, total: finished.length, nextCursor }), { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      if (raw.startsWith('/api/v1/focus?archived=1')) {
        const parsed = new URL(raw, location.origin)
        const limit = Number(parsed.searchParams.get('limit') || 50)
        return Promise.resolve(new Response(JSON.stringify({ items: archived.slice(0, limit) }), { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      return originalFetch(input, init)
    }
    window.__focusLongTasks = []
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__focusLongTasks.push(entry.duration)
      })
      observer.observe({ entryTypes: ['longtask'] })
      window.__focusLongTaskObserver = observer
    } catch {}
    return true
  })()`)
}

async function verifyLargeDataset(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const session = await openPage(devtools, `${url}#/focus`, 1280, 900, false)
  const { sessionId, context } = session
  try {
    await context.waitFor(`document.getElementById('focus-search-input') && document.getElementById('focus-search-input').getBoundingClientRect().width > 0`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${OPEN_ID}"]')`)
    await installLargeDatasetFetch(context)
    const elapsed = await context.evaluate<number>(`new Promise((resolve) => {
      const input = document.getElementById('focus-search-input')
      const started = performance.now()
      input.focus()
      input.value = 'BULK'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      const check = () => {
        const summary = document.getElementById('focus-search-summary')?.textContent || ''
        const done = document.querySelectorAll('#focus-search-done-list .focus-item').length
        if (summary.includes('匹配') && !summary.includes('正在读取历史') && done > 0) resolve(performance.now() - started)
        else requestAnimationFrame(check)
      }
      requestAnimationFrame(check)
    })`)
    await sleep(150)
    const metrics = await context.evaluate<Record<string, any>>(`(() => {
      const done = document.querySelectorAll('#focus-search-done-list .focus-item').length
      const archive = document.querySelectorAll('#focus-search-archive-list .focus-item').length
      const more = document.querySelector('#focus-search-history .focus-search-more')
      const longTasks = Array.isArray(window.__focusLongTasks) ? window.__focusLongTasks : []
      return {
        done,
        archive,
        dom: document.querySelectorAll('*').length,
        summary: document.getElementById('focus-search-summary')?.textContent || '',
        moreText: more ? more.textContent : '',
        longTasks,
        maxLongTask: longTasks.length > 0 ? Math.max(...longTasks) : 0,
      }
    })()`)
    assert.equal(metrics.done + metrics.archive, 24, "the first screen stays inside the 24 row window")
    assert.ok(metrics.done > 0 && metrics.archive > 0, "both history groups stay visible inside the window")
    assert.equal(metrics.summary, "匹配 600 条")
    assert.equal(metrics.moreText, "加载更多")
    assert.ok(metrics.dom < 5000, `search DOM stays under 5000 nodes: ${metrics.dom}`)
    assert.ok(elapsed < 1500, `typing completes inside 1500ms including the 280ms debounce: ${elapsed}`)
    assert.ok(metrics.maxLongTask < 500, `longest long task stays under 500ms: ${metrics.maxLongTask}`)
    await context.evaluate(`document.querySelector('#focus-search-history .focus-search-more').click()`)
    await context.waitFor(`document.querySelectorAll('#focus-search-done-list .focus-item').length + document.querySelectorAll('#focus-search-archive-list .focus-item').length === 48`)
    const afterMore = await context.evaluate<number>(`document.querySelectorAll('*').length`)
    assert.ok(afterMore < 5000, `load more keeps DOM under 5000 nodes: ${afterMore}`)
    await context.evaluate(`document.getElementById('focus-search-clear').click()`)
    await context.waitFor(`document.getElementById('focus-search-input').value === '' && Boolean(document.querySelector('.focus-item[data-focus-id="${OPEN_ID}"]'))`)
    const cleared = await context.evaluate<Record<string, any>>(`({
      searchRows: document.querySelectorAll('#focus-search-done-list .focus-item, #focus-search-archive-list .focus-item').length,
      more: Boolean(document.querySelector('#focus-search-history .focus-search-more')),
      dom: document.querySelectorAll('*').length,
    })`)
    assert.equal(cleared.searchRows, 0, "clearing leaves no stale search rows")
    assert.equal(cleared.more, false)
    assert.ok(cleared.dom < 5000, `clearing keeps DOM under 5000 nodes: ${cleared.dom}`)
    console.log("FOCUS_SEARCH_PERF", JSON.stringify({
      dom: metrics.dom,
      done: metrics.done,
      archive: metrics.archive,
      rows: metrics.done + metrics.archive,
      elapsedMs: Number(elapsed.toFixed(1)),
      maxLongTaskMs: Number(Number(metrics.maxLongTask).toFixed(1)),
      longTasks: metrics.longTasks.map((value: number) => Number(value.toFixed(1))),
      domAfterMore: afterMore,
      domAfterClear: cleared.dom,
      summary: metrics.summary,
    }))
    assert.deepEqual(consoleErrors(devtools.events, from), [], "large dataset search logs no console errors")
  } finally {
    await devtools.send("Target.closeTarget", { targetId: session.targetId })
  }
}

function seedFocus(db: NonNullable<ReturnType<RunningServer["ctx"]["memory"]["handle"]>>, workspace: string, root: string): void {
  const now = new Date()
  const old = new Date(now.getTime() - 40 * 24 * 60 * 60_000)
  createActorFocus(db, {
    id: ROLE_ID,
    title: "部署 MQTT 网关",
    goal: "验证搜索能命中标题、角色和阶段",
    cwd: workspace,
    sessionDir: path.join(root, "focus", ROLE_ID),
    stages: ["排查", "实现", "验收"],
    stageCurrent: "实现",
    roleId: "role-mqtt",
    roleName: "MQTT 专家",
    now: now.toISOString(),
  })
  updateActorFocusStatus(db, ROLE_ID, "running")
  createActorFocus(db, {
    id: QUEUED_ID,
    title: "MQTT 排队任务",
    goal: "验证搜索能命中排队组",
    cwd: workspace,
    sessionDir: path.join(root, "focus", QUEUED_ID),
    actorState: "queued",
    now: now.toISOString(),
  })
  upsertFocus(db, { id: REVIEW_ID, title: "MQTT 待复核", text: "验证搜索能命中待复核组", state: "open", accept: "复核", now })
  transitionFocus(db, { id: REVIEW_ID, state: "review", system: true, systemKind: "internal-migration", systemReason: "e2e seed", now })
  upsertFocus(db, { id: OPEN_ID, title: "整理 Focus 搜索框", text: "给 Focus 面板加检索", state: "open", accept: "搜索上线", now })
  upsertFocus(db, { id: UNREAD_ID, title: "MQTT 回执未读", text: "未读任务", state: "open", accept: "验收", now })
  transitionFocus(db, {
    id: UNREAD_ID,
    state: "done",
    evidence: ["交付完成"],
    system: true,
    systemKind: "internal-migration",
    systemReason: "e2e seed",
    now,
  })
  markFocusDelivered(db, { focusId: UNREAD_ID, deliveredAt: now.toISOString(), noticeSeq: 1, noticeSummary: "MQTT 交付摘要" })
  const question = createQuestion(db, { text: "MQTT 方案确认", focusId: ASK_ID })
  upsertFocus(db, { id: ASK_ID, title: "MQTT 等待确认", text: "等待用户确认", state: "open", accept: "确认", now })
  transitionFocus(db, {
    id: ASK_ID,
    state: "blocked",
    blockedBy: [{ kind: "user", id: question.id, note: "等待确认" }],
    system: true,
    systemKind: "internal-migration",
    systemReason: "e2e seed",
    now,
  })
  transitionFocus(db, { id: FINISHED_ID, title: "MQTT 发布说明", text: "发布说明正文", state: "open", accept: "发布完成", now })
  transitionFocus(db, {
    id: FINISHED_ID,
    state: "done",
    evidence: ["发布完成"],
    system: true,
    systemKind: "internal-migration",
    systemReason: "e2e seed",
    now,
  })
  transitionFocus(db, { id: ARCHIVED_ID, title: "MQTT 归档记录", text: "归档正文", state: "open", accept: "归档", now: old })
  transitionFocus(db, {
    id: ARCHIVED_ID,
    state: "done",
    evidence: ["归档完成"],
    system: true,
    systemKind: "internal-migration",
    systemReason: "e2e seed",
    now: old,
  })
  archiveSettledFocus(db, { now, olderThanDays: 30 })
}

test("focus search filters every group, reaches finished and archived history, and restores cleanly at 1280 and 390 in both themes", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-search-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-search-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-search-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--accept-lang=zh-CN",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  try {
    running = await startServer({
      root,
      agent: "focus-search-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seedFocus(db, workspace, root)
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const [width, height, mobile] of [[1280, 900, false], [390, 844, true]] as const) {
      for (const theme of ["light", "dark"]) {
        await verifyViewport(devtools, url, width, height, mobile, theme)
      }
    }
    await verifyLargeDataset(devtools, url)
  } finally {
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
