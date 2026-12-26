import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { closeChrome, connect, consoleErrors, freePort, sleep, spawnChrome, waitForSocket, type Devtools } from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

type Setting = {
  key: string; group: string; block: string; tier: string; kind: string; value: unknown; fallback: unknown; label: string; notes: string; overridden: boolean
  restartRequired?: boolean; valueUnknown?: boolean; min?: number; max?: number; unit?: string; options?: string[]
}
type SettingsPayload = { settings: Setting[]; clamped?: unknown[] }
type FetchCall = { url: string; method: string; body: string }
type Page = {
  devtools: Devtools; sessionId: string; targetId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  click: (x: number, y: number, touch?: boolean) => Promise<void>
  close: () => Promise<void>
}
let fixture: {
  running: RunningServer; root: string; workspace: string; profile: string
  chrome: ReturnType<typeof spawnChrome>; devtools: Devtools; origin: string; url: string; payload: SettingsPayload
}

const BLOCK_ORDER = ["model", "memory", "jobs", "automation", "observe", "appearance"]
const BLOCK_LABELS: Record<string, string> = {
  model: "模型与推理", memory: "记忆与召回", jobs: "并发与任务", automation: "自动调度", observe: "观测与告警", appearance: "外观", other: "其他",
}
const textOf = (value: unknown): string => (value === null || value === undefined ? "—" : String(value))

function settingHint(setting: Setting): string {
  const hasMin = typeof setting.min === "number"
  const hasMax = typeof setting.max === "number"
  const bounds = hasMin && hasMax ? `${setting.min} – ${setting.max}` : hasMin ? `≥ ${setting.min}` : hasMax ? `≤ ${setting.max}` : ""
  const range = bounds === "" ? "" : setting.unit ? `${bounds} ${setting.unit}` : bounds
  const fallback = setting.fallback === null || setting.fallback === undefined ? "—" : textOf(setting.fallback) === "" ? "空" : textOf(setting.fallback)
  return range === "" ? `默认 ${fallback}` : `${range} · 默认 ${fallback}`
}

function settingSearchText(setting: Setting): string {
  const options = Array.isArray(setting.options) ? setting.options.join(" ") : ""
  return [setting.key, setting.label, setting.notes, BLOCK_LABELS[setting.block] ?? BLOCK_LABELS.other, textOf(setting.value), textOf(setting.fallback), options, setting.unit ?? ""].join(" ").toLowerCase()
}

function expectedSearchKeys(query: string): string[] {
  const needle = query.trim().toLowerCase()
  const ordered = [...BLOCK_ORDER, "other"].flatMap((block) => fixture.payload.settings.filter((setting) => setting.block === block))
  return ordered.filter((setting) => settingSearchText(setting).includes(needle)).map((setting) => setting.key)
}

async function resetServer(): Promise<void> {
  const response = await fetch(`${fixture.origin}/api/v1/settings`, { method: "DELETE" })
  assert.equal(response.status, 200)
  await response.text()
}

async function settingsFromServer(): Promise<SettingsPayload> {
  const response = await fetch(`${fixture.origin}/api/v1/settings`)
  assert.equal(response.status, 200)
  return (await response.json()) as SettingsPayload
}

const PAGE_HOOK = `(() => {
  const t = window.__t = {
    q: (s) => document.querySelector(s),
    qa: (s) => Array.from(document.querySelectorAll(s)),
    vis: (n) => !!(n && (n.checkVisibility ? n.checkVisibility() : n.getClientRects().length > 0)),
    row: (k) => document.querySelector('.setting-row[data-key="' + k + '"]'),
    group: (b) => document.querySelector('.settings-group[data-block="' + b + '"]'),
    after: (n) => { const s = getComputedStyle(n, "::after"); return { top: parseFloat(s.top) || 0, bottom: parseFloat(s.bottom) || 0, left: parseFloat(s.left) || 0, right: parseFloat(s.right) || 0 } },
    rowState: (k) => {
      const r = t.row(k), q = (s) => r.querySelector(s), f = q(".setting-input")
      return {
        value: f ? f.value : null, tagHidden: q(".setting-tag.is-changed").hidden,
        saveHidden: q(".btn-setting-save").hidden, resetHidden: q(".btn-setting-reset").hidden,
        actionsHidden: q(".setting-actions").hidden, errorHidden: q(".setting-error").hidden,
        errorText: q(".setting-error").textContent, feedback: q(".row-feedback").textContent,
        warn: Array.from(r.querySelectorAll(".setting-tag.is-warn")).map((n) => ({ text: n.textContent, hidden: n.hidden })),
        actions: Array.from(q(".setting-actions").children).map((n) => n.className),
        children: Array.from(r.children).map((n) => n.className),
        radios: Array.from(r.querySelectorAll(".setting-radio-input")).map((n) => ({ name: n.name, value: n.value, checked: n.checked })),
      }
    },
    searchState: () => {
      const q = t.q, input = q("#settings-search"), clear = q("#settings-search-clear"), empty = q("#settings-search-empty"), sc = q("#settings-search-count")
      return {
        query: input.value, active: document.activeElement ? document.activeElement.id : "",
        clearHidden: clear.hidden, clearVisible: t.vis(clear), emptyHidden: empty.hidden, emptyVisible: t.vis(empty), emptyText: empty.textContent,
        searchCount: sc.textContent, searchCountHidden: sc.hidden, count: q("#settings-count").textContent,
        providersHidden: q("#settings-providers").hidden, providersVisible: t.vis(q("#settings-providers")),
        systemHidden: q("#settings-system").hidden, systemVisible: t.vis(q("#settings-system")), versionHidden: q("#settings-version").hidden,
        visibleKeys: t.qa(".setting-row").filter(t.vis).map((n) => n.dataset.key),
        visibleGroups: t.qa(".settings-group").filter(t.vis).map((n) => n.dataset.block),
        groups: t.qa(".settings-group").reduce((o, g) => {
          const d = g.querySelector(".settings-adv"), fold = g.querySelector(".settings-group-fold"), body = g.querySelector(".settings-group-body")
          o[g.dataset.block] = { hidden: g.hidden, count: g.querySelector(".settings-group-count").textContent, foldHidden: fold.hidden, foldExpanded: fold.getAttribute("aria-expanded"), foldText: g.querySelector(".settings-group-fold-text").textContent, bodyHidden: body.hidden, details: d ? { open: d.open, hidden: d.hidden } : null }
          return o
        }, {}),
        foldStorage: localStorage.getItem("ctrl-settings-folds"), advStorage: localStorage.getItem("ctrl-settings-advanced"),
        advancedPressed: q(".settings-advanced").getAttribute("aria-pressed"), advancedText: q(".settings-advanced").textContent,
      }
    },
  }
  const original = window.fetch.bind(window)
  window.__settingsCalls = []
  window.__settingsPlan = { getMode: "pass", payload: null, waiters: [], postQueue: [], deleteQueue: [] }
  window.__settingsRelease = () => { const plan = window.__settingsPlan; const waiters = plan.waiters || []; plan.waiters = []; for (const resolve of waiters) resolve(true) }
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input && input.url ? input.url : String(input)
    if (!url.includes("/api/v1/settings")) return original(input, init)
    const method = init && init.method ? String(init.method).toUpperCase() : "GET"
    const body = init && typeof init.body === "string" ? init.body : ""
    window.__settingsCalls.push({ url, method, body })
    const plan = window.__settingsPlan
    const reply = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
    if (method === "GET") {
      if (plan.getMode === "fail") throw new TypeError("fetch failed")
      if (plan.getMode === "empty") return reply(200, { settings: [], clamped: [] })
      if (plan.getMode === "payload") return reply(200, plan.payload)
      if (plan.getMode === "hold") { await new Promise((resolve) => { plan.waiters.push(resolve) }); return reply(200, plan.payload) }
    }
    if (method === "POST" && plan.postQueue && plan.postQueue.length > 0) { const next = plan.postQueue.shift(); if (next.network) throw new TypeError("Failed to fetch"); return reply(next.status, next.body) }
    if (method === "DELETE" && plan.deleteQueue && plan.deleteQueue.length > 0) { const next = plan.deleteQueue.shift(); if (next.network) throw new TypeError("Failed to fetch"); return reply(next.status, next.body) }
    return original(input, init)
  }
})()`

function makePage(devtools: Devtools, sessionId: string, targetId: string): Page {
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try { if (await evaluate<boolean>(`Boolean(${expression})`)) return } catch {}
      await sleep(50)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const click = async (x: number, y: number, touch = false): Promise<void> => {
    if (touch) {
      await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, sessionId)
      await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId)
    } else {
      await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId)
      await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId)
      await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId)
    }
    await sleep(100)
  }
  return { devtools, sessionId, targetId, evaluate, waitFor, click, close: async () => { await devtools.send("Target.closeTarget", { targetId }) } }
}

async function createPage(options: { width?: number; height?: number; dpr?: number; mobile?: boolean; scheme?: "light" | "dark" } = {}): Promise<Page> {
  const devtools = fixture.devtools
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  for (const method of ["Runtime.enable", "Page.enable", "Log.enable"]) await devtools.send(method, {}, sessionId)
  const mobile = options.mobile ?? false
  const scheme = options.scheme ?? "light"
  await devtools.send("Emulation.setDeviceMetricsOverride", { width: options.width ?? 1280, height: options.height ?? 900, deviceScaleFactor: options.dpr ?? 1, mobile }, sessionId)
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "prefers-color-scheme", value: scheme }, { name: "hover", value: mobile ? "none" : "hover" }, { name: "pointer", value: mobile ? "coarse" : "fine" }] }, sessionId)
  await devtools.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_HOOK }, sessionId)
  return makePage(devtools, sessionId, targetId)
}

async function openSettings(page: Page, options: { cleanStorage?: boolean; beforeOpen?: (page: Page) => Promise<void>; waitRows?: boolean | number; waitFor?: string } = {}): Promise<void> {
  await page.devtools.send("Page.navigate", { url: fixture.url }, page.sessionId)
  await page.waitFor(`document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting')`, 25_000)
  if (options.beforeOpen !== undefined) await options.beforeOpen(page)
  if (options.cleanStorage !== false) await page.evaluate(`(() => { for (const key of ["ctrl-settings-advanced", "ctrl-settings-folds", "ctrl-theme", "ctrl-palette"]) localStorage.removeItem(key); return true })()`)
  await page.evaluate(`(() => { document.querySelector('[data-work-open="settings"]').click(); return true })()`)
  await page.waitFor(`document.querySelector('.work-page[data-work-page="settings"]') && !document.querySelector('.work-page[data-work-page="settings"]').hidden`)
  if (options.waitRows === true) await page.waitFor(`document.querySelectorAll('.setting-row:not(.is-skeleton)').length === 44`)
  else if (typeof options.waitRows === "number") await page.waitFor(`document.querySelectorAll('.setting-row:not(.is-skeleton)').length === ${options.waitRows}`)
  if (options.waitFor !== undefined) await page.waitFor(options.waitFor)
  await sleep(120)
}

async function openSettingsPage(options: { width?: number; height?: number; dpr?: number; mobile?: boolean; scheme?: "light" | "dark"; cleanStorage?: boolean; beforeOpen?: (page: Page) => Promise<void>; waitRows?: boolean | number; waitFor?: string } = {}): Promise<Page> {
  const page = await createPage(options)
  await openSettings(page, options)
  return page
}

async function setPlan(page: Page, plan: Record<string, unknown>): Promise<void> {
  await page.evaluate(`(() => { window.__settingsPlan = { ...window.__settingsPlan, ...${JSON.stringify(plan)} }; return true })()`)
}
const fetchCalls = (page: Page): Promise<FetchCall[]> => page.evaluate<FetchCall[]>("window.__settingsCalls || []")
async function clickSelector(page: Page, selector: string): Promise<void> {
  await page.evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) throw new Error("missing " + ${JSON.stringify(selector)}); node.click(); return true })()`)
  await sleep(40)
}
async function setField(page: Page, selector: string, value: string): Promise<void> {
  await page.evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) throw new Error("missing " + ${JSON.stringify(selector)}); node.value = ${JSON.stringify(value)}; node.dispatchEvent(new Event("input", { bubbles: true })); return true })()`)
  await sleep(30)
}
async function setSearch(page: Page, query: string): Promise<void> {
  await page.evaluate(`(() => { const input = document.getElementById("settings-search"); input.value = ${JSON.stringify(query)}; input.dispatchEvent(new Event("input", { bubbles: true })); return true })()`)
  await sleep(40)
}
async function pressEscape(page: Page): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
  await sleep(80)
}
const searchState = (page: Page): Promise<any> => page.evaluate<any>("__t.searchState()")
const rowState = (page: Page, key: string): Promise<any> => page.evaluate<any>(`__t.rowState(${JSON.stringify(key)})`)

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-settings-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-settings-e2e-chrome-"))
  const running = await startServer({ root, agent: "settings-ui", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  const origin = `http://127.0.0.1:${running.port}`
  const response = await fetch(`${origin}/api/v1/settings`)
  assert.equal(response.status, 200)
  fixture = { running, root, workspace, profile, chrome, devtools, origin, url: `${origin}/`, payload: (await response.json()) as SettingsPayload }
})

afterEach(async () => {
  if (fixture === undefined) return
  const response = await fetch(`${fixture.origin}/api/v1/settings`, { method: "DELETE" })
  assert.equal(response.status, 200)
  await response.text()
})

after(async () => {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
})

async function collectSettingsFacts(page: Page): Promise<any> {
  return await page.evaluate<any>(`(() => {
    const q = __t.q, qa = __t.qa, vis = __t.vis
    const rows = qa(".setting-row"), groups = qa(".settings-group"), adv = q(".settings-advanced")
    return {
      structure: {
        page: !!q('.work-page[data-work-page="settings"] .settings-content > .work-body > .settings-panel'),
        searchIcon: !!q(".settings-search .settings-search-icon"), searchType: q("#settings-search").type,
        clearHidden: q("#settings-search-clear").hidden, clearLabel: q("#settings-search-clear").getAttribute("aria-label"), clearIcon: !!q("#settings-search-clear .icon"),
        providersBeforeBody: (q("#settings-providers").compareDocumentPosition(q("#settings-body")) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        bodyBeforeSystem: (q("#settings-body").compareDocumentPosition(q("#settings-system")) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        systemBeforeVersion: (q("#settings-system").compareDocumentPosition(q("#settings-version")) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        errorHidden: q("#settings-error").hidden, clampedHidden: q("#settings-clamped").hidden, emptyHidden: q("#settings-search-empty").hidden,
        searchCountHidden: q("#settings-search-count").hidden, advancedControl: !!q("#settings-tools .settings-advanced"), advText: adv.textContent, advPressed: adv.getAttribute("aria-pressed"),
      },
      rows: rows.map((row) => {
        const control = row.querySelector(".setting-control"), field = control.querySelector(".setting-input")
        const select = field && field.tagName === "SELECT" ? field : null, input = field && field.tagName !== "SELECT" ? field : null
        const label = row.querySelector(".setting-label"), desc = row.querySelector(".setting-desc"), more = row.querySelector(".setting-more"), meta = row.querySelector(".setting-meta")
        const save = row.querySelector(".btn-setting-save"), reset = row.querySelector(".btn-setting-reset"), actions = row.querySelector(".setting-actions"), unit = row.querySelector(".setting-unit")
        const actionsKids = Array.from(actions.children)
        return {
          key: row.dataset.key, settingKey: row.dataset.settingKey, block: row.dataset.block, tier: row.dataset.tier,
          childClasses: Array.from(row.children).map((n) => n.className), label: label.textContent, labelTag: label.tagName, labelType: label.type,
          labelExpanded: label.getAttribute("aria-expanded"), labelControls: label.getAttribute("aria-controls"), descId: desc.id, descHidden: desc.hidden, descText: desc.textContent,
          moreLabel: more.getAttribute("aria-label"), moreExpanded: more.getAttribute("aria-expanded"), moreControls: more.getAttribute("aria-controls"), moreSvg: !!more.querySelector("svg"), moreText: more.textContent.trim(),
          metaKey: meta.querySelector(".setting-key").textContent, metaText: meta.textContent,
          fieldId: field ? field.id : null, fieldTag: field ? field.tagName : null, fieldType: input ? input.type : null, fieldValue: field ? field.value : null,
          fieldMin: input ? input.min : null, fieldMax: input ? input.max : null, fieldMinAttr: input ? input.getAttribute("min") : null, fieldMaxAttr: input ? input.getAttribute("max") : null,
          placeholder: input ? input.placeholder : null, unit: unit ? unit.textContent : null,
          selectOptions: select ? Array.from(select.options).map((option) => ({ value: option.value, text: option.textContent })) : null,
          radios: Array.from(control.querySelectorAll(".setting-radio-input")).map((radio) => ({ name: radio.name, value: radio.value, checked: radio.checked, type: radio.type, className: radio.className })),
          segmented: row.querySelectorAll(".setting-segmented .setting-segment").length, paletteOptions: row.querySelectorAll(".setting-palette-grid .setting-palette-option").length,
          swatches: Array.from(row.querySelectorAll(".setting-palette-swatch")).map((n) => n.className),
          saveHidden: save.hidden, saveText: save.textContent, resetHidden: reset.hidden, resetText: reset.textContent, actionsHidden: actions.hidden,
          actionOrder: actionsKids.map((n) => n.className), actionFeedback: actionsKids[0].className,
          changedHidden: row.querySelector(".setting-tag.is-changed").hidden, changedText: row.querySelector(".setting-tag.is-changed").textContent,
          warnTags: Array.from(row.querySelectorAll(".setting-tag.is-warn")).map((n) => ({ text: n.textContent, hidden: n.hidden })),
        }
      }),
      groups: groups.map((group) => {
        const details = group.querySelector(".settings-adv")
        return { block: group.dataset.block, name: group.querySelector(".settings-group-name").textContent, count: group.querySelector(".settings-group-count").textContent, rows: group.querySelectorAll(".setting-row").length, detailsOpen: details ? details.open : null, detailsHidden: details ? details.hidden : null, detailsSummary: details ? details.querySelector(".settings-adv-summary").textContent : null }
      }),
      counts: { rows: rows.length, visible: rows.filter(vis).length, count: q("#settings-count").textContent, changedHidden: q("#settings-changed-count").hidden },
      oldNodes: qa(".setting-values, .setting-value, .setting-head, .setting-notes-wrap, .setting-badge").length,
      labelCounts: qa(".setting-label").reduce((o, n) => { o[n.textContent] = (o[n.textContent] || 0) + 1; return o }, {}),
    }
  })()`)
}

function assertSettingsPageFacts(facts: any): void {
  assert.equal(fixture.payload.settings.length, 44)
  assert.deepEqual(facts.structure, {
    page: true, searchIcon: true, searchType: "search", clearHidden: true, clearLabel: "清空搜索", clearIcon: true,
    providersBeforeBody: true, bodyBeforeSystem: true, systemBeforeVersion: true, errorHidden: true, clampedHidden: true, emptyHidden: true,
    searchCountHidden: true, advancedControl: true, advText: "显示高级配置", advPressed: "false",
  })
  assert.deepEqual(facts.counts, { rows: 44, visible: 14, count: "14 项", changedHidden: true })
  assert.deepEqual(facts.groups.map((g: any) => g.block), BLOCK_ORDER)
  assert.deepEqual(facts.groups.map((g: any) => g.name), BLOCK_ORDER.map((block) => BLOCK_LABELS[block]))
  for (const group of facts.groups) {
    const owned = fixture.payload.settings.filter((setting) => setting.block === group.block)
    const advanced = owned.filter((setting) => setting.tier === "advanced")
    assert.equal(group.rows, owned.length)
    assert.equal(group.count, String(owned.length))
    if (advanced.length > 0) assert.deepEqual([group.detailsOpen, group.detailsHidden, group.detailsSummary], [false, false, `高级配置 ${advanced.length} 项`])
    else assert.deepEqual([group.detailsOpen, group.detailsSummary], [null, null])
  }
  const expectedOrder = BLOCK_ORDER.flatMap((block) => {
    const owned = fixture.payload.settings.filter((setting) => setting.block === block)
    return [...owned.filter((setting) => setting.tier !== "advanced"), ...owned.filter((setting) => setting.tier === "advanced")].map((setting) => setting.key)
  })
  assert.deepEqual(facts.rows.map((row: any) => row.key), expectedOrder)
  assert.equal(facts.oldNodes, 0)
  assert.equal(Object.keys(facts.labelCounts).length, 44)
  for (const count of Object.values(facts.labelCounts)) assert.equal(count, 1)
}

function assertSettingRows(facts: any): void {
  for (const setting of fixture.payload.settings) {
    const row = facts.rows.find((entry: any) => entry.key === setting.key)
    assert.ok(row !== undefined, `missing row ${setting.key}`)
    assert.deepEqual([row.settingKey, row.block, row.tier], [setting.key, setting.block, setting.tier])
    assert.deepEqual(row.childClasses, ["setting-label-line", "setting-meta", "setting-desc", "setting-control"])
    assert.deepEqual([row.label, row.labelTag, row.labelType, row.labelExpanded], [setting.label, "BUTTON", "button", "false"])
    assert.equal(row.descId, `desc-${setting.key}`)
    assert.equal(row.labelControls, row.descId)
    assert.deepEqual([row.moreLabel, row.moreExpanded, row.moreControls, row.moreSvg, row.moreText], [`说明：${setting.label}`, "false", row.descId, true, ""])
    assert.equal(row.descHidden, true)
    assert.ok(row.descText.includes(setting.notes.slice(0, 20)))
    assert.equal(row.metaKey, setting.key)
    assert.ok(row.metaText.includes(settingHint(setting)), `${setting.key} meta missing ${settingHint(setting)}`)
    assert.deepEqual([row.saveHidden, row.saveText, row.resetHidden, row.resetText, row.actionsHidden], [true, "保存", true, "恢复默认", true])
    assert.deepEqual(row.actionOrder, ["row-feedback", "btn-setting-save", "btn-setting-reset"])
    assert.deepEqual([row.changedHidden, row.changedText], [true, "已改"])
    const restart = row.warnTags.find((tag: any) => tag.text === "需重启")
    if (setting.restartRequired === true) assert.deepEqual([restart !== undefined, restart.hidden], [true, false])
    else assert.equal(restart, undefined)
    if (setting.key === "theme") {
      assert.deepEqual([row.segmented, row.paletteOptions, row.fieldTag], [3, 0, null])
      assert.deepEqual(row.radios.map((radio: any) => radio.name), ["setting-theme", "setting-theme", "setting-theme"])
      assert.deepEqual(row.radios.map((radio: any) => radio.value), ["auto", "light", "dark"])
      assert.deepEqual(row.radios.filter((radio: any) => radio.checked).map((radio: any) => radio.value), [String(setting.value)])
      for (const radio of row.radios) assert.deepEqual([radio.type, radio.className.includes("setting-radio"), radio.className.includes("setting-radio-input")], ["radio", true, true])
    } else if (setting.key === "palette") {
      assert.deepEqual([row.paletteOptions, row.segmented, row.fieldTag], [4, 0, null])
      assert.deepEqual(row.radios.map((radio: any) => radio.name), Array(4).fill("setting-palette"))
      assert.deepEqual(row.radios.map((radio: any) => radio.value), ["candy", "terracotta", "forest", "dusk"])
      assert.deepEqual(row.radios.filter((radio: any) => radio.checked).map((radio: any) => radio.value), [String(setting.value)])
      assert.deepEqual(row.swatches, ["setting-palette-swatch is-candy", "setting-palette-swatch is-terracotta", "setting-palette-swatch is-forest", "setting-palette-swatch is-dusk"])
    } else if (setting.key === "language") {
      assert.deepEqual([row.segmented, row.paletteOptions, row.fieldTag], [3, 0, null])
      assert.deepEqual(row.radios.map((radio: any) => radio.name), ["setting-language", "setting-language", "setting-language"])
      assert.deepEqual(row.radios.map((radio: any) => radio.value), ["auto", "zh-CN", "en-US"])
      assert.deepEqual(row.radios.filter((radio: any) => radio.checked).map((radio: any) => radio.value), [String(setting.value)])
    } else if (setting.kind === "enum" && Array.isArray(setting.options)) {
      assert.deepEqual([row.fieldTag, row.fieldId, row.fieldValue], ["SELECT", `set-${setting.key}`, String(setting.value)])
      assert.deepEqual(row.selectOptions.map((option: any) => option.value), setting.options)
    } else {
      assert.deepEqual([row.fieldTag, row.fieldId, row.fieldValue, row.placeholder], ["INPUT", `set-${setting.key}`, String(setting.value), settingHint(setting)])
      if (setting.kind === "int") assert.deepEqual([row.fieldType, row.fieldMin, row.fieldMax, row.fieldMinAttr, row.fieldMaxAttr], ["number", String(setting.min), String(setting.max), String(setting.min), String(setting.max)])
      else assert.equal(row.fieldType, "text")
      assert.equal(row.unit, setting.unit ?? null)
    }
  }
}

async function collectRepeatedSelectValues(page: Page): Promise<string[][]> {
  return await page.evaluate<string[][]>(`(() => {
    const out = []
    for (const row of document.querySelectorAll(".setting-row")) {
      const select = row.querySelector("select.setting-select")
      if (!select || select.selectedIndex < 0) continue
      const chosen = (select.options[select.selectedIndex].textContent || "").trim()
      if (chosen === "") continue
      for (const node of row.querySelectorAll("*")) {
        if (node === select || select.contains(node) || node.closest(".setting-control") || node.closest(".setting-desc")) continue
        if (node.textContent.trim() === chosen && !node.closest(".setting-default")) out.push([row.dataset.key, node.className])
      }
    }
    return out
  })()`)
}

async function assertAdvancedGate(page: Page): Promise<void> {
  await clickSelector(page, ".settings-advanced")
  const on = await page.evaluate<any>(`(() => ({ text: __t.q(".settings-advanced").textContent, pressed: __t.q(".settings-advanced").getAttribute("aria-pressed"), storage: localStorage.getItem("ctrl-settings-advanced"), count: __t.q("#settings-count").textContent, visible: __t.qa(".setting-row").filter(__t.vis).length, details: __t.qa("details.settings-adv").map((n) => ({ open: n.open, hidden: n.hidden })) }))()`)
  assert.deepEqual([on.text, on.pressed, on.storage, on.count, on.visible], ["隐藏高级配置", "true", "1", "44 项", 44])
  for (const detail of on.details) assert.deepEqual([detail.open, detail.hidden], [true, false])
  await clickSelector(page, ".settings-advanced")
  const off = await page.evaluate<any>(`(() => ({ text: __t.q(".settings-advanced").textContent, pressed: __t.q(".settings-advanced").getAttribute("aria-pressed"), storage: localStorage.getItem("ctrl-settings-advanced"), count: __t.q("#settings-count").textContent, visible: __t.qa(".setting-row").filter(__t.vis).length, details: __t.qa("details.settings-adv").map((n) => ({ open: n.open, hidden: n.hidden })) }))()`)
  assert.deepEqual([off.text, off.pressed, off.storage, off.count, off.visible], ["显示高级配置", "false", null, "14 项", 14])
  for (const detail of off.details) assert.deepEqual([detail.open, detail.hidden], [false, false])
}

test("the page renders all 44 API settings in six fixed groups with metadata and the advanced gate", async () => {
  await resetServer()
  const start = fixture.devtools.events.length
  const page = await openSettingsPage({ waitRows: true })
  try {
    const facts = await collectSettingsFacts(page)
    assertSettingsPageFacts(facts)
    assertSettingRows(facts)
    const repeatedValues = await collectRepeatedSelectValues(page)
    assert.deepEqual(repeatedValues, [])
    assert.equal(fixture.payload.settings.filter((setting) => setting.tier === "basic").length, 14)
    assert.equal(fixture.payload.settings.filter((setting) => setting.tier === "advanced").length, 30)
    await assertAdvancedGate(page)
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
})

test("the advanced switch and group folds survive a reload while details follow the tier gate", async () => {
  const start = fixture.devtools.events.length
  const page = await openSettingsPage({ waitRows: true })
  try {
    await clickSelector(page, ".settings-advanced")
    assert.equal(await page.evaluate<string>("localStorage.getItem('ctrl-settings-advanced')"), "1")
    await clickSelector(page, '.settings-group[data-block="model"] .settings-group-fold')
    const folded = await page.evaluate<any>(`(() => { const g = __t.group("model"); return { text: g.querySelector(".settings-group-fold-text").textContent, expanded: g.querySelector(".settings-group-fold").getAttribute("aria-expanded"), bodyHidden: g.querySelector(".settings-group-body").hidden, count: g.querySelector(".settings-group-count").textContent, visible: __t.qa(".setting-row").filter(__t.vis).length, storage: localStorage.getItem("ctrl-settings-folds") } })()`)
    assert.deepEqual(folded, { text: "展开", expanded: "false", bodyHidden: true, count: "10", visible: 34, storage: "model" })
    await openSettings(page, { cleanStorage: false, waitRows: true })
    const reloaded = await page.evaluate<any>(`(() => { const g = __t.group("model"); return { text: __t.q(".settings-advanced").textContent, pressed: __t.q(".settings-advanced").getAttribute("aria-pressed"), advStorage: localStorage.getItem("ctrl-settings-advanced"), foldText: g.querySelector(".settings-group-fold-text").textContent, foldExpanded: g.querySelector(".settings-group-fold").getAttribute("aria-expanded"), bodyHidden: g.querySelector(".settings-group-body").hidden, count: __t.q("#settings-count").textContent, visible: __t.qa(".setting-row").filter(__t.vis).length, details: __t.qa("details.settings-adv").map((n) => ({ open: n.open, hidden: n.hidden })), blocks: __t.qa(".settings-group").map((n) => n.dataset.block) } })()`)
    assert.deepEqual([reloaded.text, reloaded.pressed, reloaded.advStorage, reloaded.foldText, reloaded.foldExpanded, reloaded.bodyHidden, reloaded.count, reloaded.visible], ["隐藏高级配置", "true", "1", "展开", "false", true, "44 项", 34])
    assert.equal(reloaded.details.length, 4)
    for (const detail of reloaded.details) assert.deepEqual([detail.open, detail.hidden], [true, false])
    assert.deepEqual(reloaded.blocks, BLOCK_ORDER)
    await clickSelector(page, '.settings-group[data-block="model"] .settings-group-fold')
    const unfolded = await page.evaluate<any>(`(() => { const g = __t.group("model"); return { storage: localStorage.getItem("ctrl-settings-folds"), bodyHidden: g.querySelector(".settings-group-body").hidden, text: g.querySelector(".settings-group-fold-text").textContent, expanded: g.querySelector(".settings-group-fold").getAttribute("aria-expanded"), visible: __t.qa(".setting-row").filter(__t.vis).length } })()`)
    assert.deepEqual(unfolded, { storage: null, bodyHidden: false, text: "收起", expanded: "true", visible: 44 })
    await clickSelector(page, ".settings-advanced")
    const gated = await page.evaluate<any>(`(() => { const a = __t.group("automation"); return { pressed: __t.q(".settings-advanced").getAttribute("aria-pressed"), text: __t.q(".settings-advanced").textContent, count: __t.q("#settings-count").textContent, visible: __t.qa(".setting-row").filter(__t.vis).length, details: __t.qa("details.settings-adv").map((n) => ({ open: n.open, hidden: n.hidden })), automationVisible: __t.vis(a), summary: a.querySelector(".settings-adv-summary").textContent, automationRows: Array.from(a.querySelectorAll(".setting-row")).filter(__t.vis).length, automationCount: a.querySelector(".settings-group-count").textContent, blocks: __t.qa(".settings-group").map((n) => n.dataset.block) } })()`)
    assert.deepEqual([gated.pressed, gated.text, gated.count, gated.visible, gated.automationVisible, gated.summary, gated.automationRows, gated.automationCount], ["false", "显示高级配置", "14 项", 14, true, "高级配置 11 项", 0, "11"])
    assert.deepEqual(gated.blocks, BLOCK_ORDER)
    for (const detail of gated.details) assert.deepEqual([detail.open, detail.hidden], [false, false])
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
})

test("stale stored values stay selected and are called out without changing the whitelist", async () => {
  const stale = "workbuddy/retired-model"
  const source = fixture.payload.settings
  const originalTheme = source.find((setting) => setting.key === "theme")
  const originalTurn = source.find((setting) => setting.key === "turnModel")
  assert.ok(originalTheme !== undefined && originalTurn !== undefined)
  const stalePayload: SettingsPayload = {
    settings: source.map((setting) => {
      if (setting.key === "turnModel") return { ...setting, value: stale, overridden: true, valueUnknown: true }
      if (setting.key === "theme") return { ...setting, value: "sepia", overridden: true, valueUnknown: true }
      if (setting.key === "observeMaxWorktrees") return { ...setting, value: 32, overridden: true }
      return setting
    }),
    clamped: [],
  }
  const start = fixture.devtools.events.length
  const page = await openSettingsPage({ waitRows: true, beforeOpen: (target) => setPlan(target, { getMode: "payload", payload: stalePayload }) })
  try {
    const facts = await page.evaluate<any>(`(() => {
      const turn = __t.row("turnModel"), theme = __t.row("theme"), observe = __t.row("observeMaxWorktrees"), select = turn.querySelector("select.setting-select")
      const st = (key) => __t.rowState(key)
      return {
        turn: { ...st("turnModel"), selectValue: select.value, options: Array.from(select.options).map((o) => ({ value: o.value, text: o.textContent })), placeholder: turn.querySelector(".setting-input").placeholder, meta: turn.querySelector(".setting-meta").textContent },
        theme: { ...st("theme"), labels: Array.from(theme.querySelectorAll(".setting-segment")).map((n) => n.textContent) },
        observe: { ...st("observeMaxWorktrees"), meta: observe.querySelector(".setting-meta").textContent, placeholder: observe.querySelector(".setting-input").placeholder },
        changedCount: __t.q("#settings-changed-count").textContent, changedCountHidden: __t.q("#settings-changed-count").hidden,
      }
    })()`)
    const originalOptions = originalTurn.options ?? []
    assert.equal(facts.turn.selectValue, stale)
    assert.deepEqual(facts.turn.options.map((option: any) => option.value), [...originalOptions, stale])
    assert.equal(facts.turn.options[facts.turn.options.length - 1].text, `${stale}（当前值已不可用）`)
    assert.deepEqual([facts.turn.tagHidden, facts.turn.saveHidden, facts.turn.resetHidden, facts.turn.actionsHidden], [false, true, false, false])
    assert.ok(facts.turn.warn.some((tag: any) => tag.text === "当前值已不可用" && tag.hidden === false))
    assert.deepEqual(facts.theme.radios.map((radio: any) => radio.value), ["auto", "light", "dark", "sepia"])
    assert.deepEqual(facts.theme.radios.filter((radio: any) => radio.checked).map((radio: any) => radio.value), ["sepia"])
    assert.ok(facts.theme.labels.some((label: string) => label.includes("sepia（当前值已不可用）")))
    assert.ok(facts.theme.warn.some((tag: any) => tag.text === "当前值已不可用" && tag.hidden === false))
    assert.deepEqual([facts.theme.tagHidden, facts.theme.resetHidden], [false, false])
    assert.equal(facts.observe.value, "32")
    assert.deepEqual([facts.observe.tagHidden, facts.observe.resetHidden, facts.observe.saveHidden], [false, false, true])
    assert.ok(facts.observe.meta.includes("默认 10"))
    assert.ok(facts.observe.placeholder.includes("0 – 999 个"))
    assert.deepEqual([facts.changedCountHidden, facts.changedCount], [false, "已改 3 项"])
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
})

test("rows follow the API payload and the page source hardcodes no setting key or label", async () => {
  const dynamicPayload: SettingsPayload = {
    settings: [
      { key: "zzqAlpha", group: "core", block: "observe", tier: "basic", kind: "int", min: 1, max: 9, fallback: 5, value: 6, label: "动态数值项", notes: "动态接口说明 Alpha", overridden: false },
      { key: "zzqBeta", group: "core", block: "appearance", tier: "advanced", kind: "string", fallback: "hi", value: "hello", label: "动态文本项", notes: "动态接口说明 Beta", overridden: false },
      { key: "zzqGamma", group: "core", block: "model", tier: "basic", kind: "enum", options: ["one", "two"], fallback: "one", value: "two", label: "动态枚举项", notes: "动态接口说明 Gamma", overridden: false },
    ],
    clamped: [],
  }
  const start = fixture.devtools.events.length
  const page = await openSettingsPage({ beforeOpen: (target) => setPlan(target, { getMode: "payload", payload: dynamicPayload }), waitFor: `document.querySelectorAll(".setting-row:not(.is-skeleton)").length === 3` })
  try {
    const facts = await page.evaluate<any>(`(() => {
      const rows = __t.qa(".setting-row"), groups = __t.qa(".settings-group")
      return {
        keys: rows.map((r) => r.dataset.key), labels: rows.map((r) => r.querySelector(".setting-label").textContent),
        meta: rows.map((r) => r.querySelector(".setting-meta").textContent), descs: rows.map((r) => r.querySelector(".setting-desc").textContent),
        groupBlocks: groups.map((g) => g.dataset.block), groupNames: groups.map((g) => g.querySelector(".settings-group-name").textContent),
        visibleKeys: rows.filter(__t.vis).map((r) => r.dataset.key), count: __t.q("#settings-count").textContent,
        selectValue: __t.q('[data-key="zzqGamma"] select').value, selectOptions: Array.from(__t.q('[data-key="zzqGamma"] select').options).map((o) => o.value),
        bodyText: __t.q("#settings-body").textContent,
      }
    })()`)
    assert.deepEqual(facts.keys, ["zzqGamma", "zzqAlpha", "zzqBeta"])
    assert.deepEqual(facts.labels, ["动态枚举项", "动态数值项", "动态文本项"])
    assert.deepEqual(facts.groupBlocks, ["model", "observe", "appearance"])
    assert.deepEqual(facts.groupNames, ["模型与推理", "观测与告警", "外观"])
    assert.deepEqual(facts.visibleKeys, ["zzqGamma", "zzqAlpha"])
    assert.equal(facts.count, "2 项")
    assert.deepEqual([facts.selectValue, facts.selectOptions], ["two", ["one", "two"]])
    assert.ok(facts.meta[0].includes("默认 one"))
    assert.ok(facts.meta[1].includes("1 – 9 · 默认 5"))
    assert.ok(facts.descs[1].includes("动态接口说明 Alpha"))
    assert.equal(facts.bodyText.includes("focusMaxConcurrent"), false)
    await clickSelector(page, ".settings-advanced")
    assert.deepEqual(await page.evaluate<any>(`(() => ({ count: __t.q("#settings-count").textContent, visible: __t.qa(".setting-row").filter(__t.vis).length }))()`), { count: "3 项", visible: 3 })
    const source = `${readFileSync(new URL("../../src/web/public/settings.js", import.meta.url), "utf8")}\n${readFileSync(new URL("../../src/web/public/settings-rows.js", import.meta.url), "utf8")}`
    for (const setting of fixture.payload.settings) {
      if (setting.key !== "theme" && setting.key !== "palette" && setting.key !== "language") assert.equal(source.includes(setting.key), false, `${setting.key} must come from /api/v1/settings`)
      assert.equal(source.includes(setting.label), false, `the label ${setting.label} must come from /api/v1/settings`)
    }
    assert.ok(source.includes("notes") && source.includes("fallback"))
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
})

async function assertIntInitialState(page: Page, target: string, original: Setting): Promise<void> {
  const initial = await page.evaluate<any>(`(() => { const row = __t.row("${target}"), input = row.querySelector(".setting-input"); return { type: input.type, value: input.value, min: input.min, max: input.max, minAttr: input.getAttribute("min"), maxAttr: input.getAttribute("max"), state: __t.rowState("${target}") } })()`)
  assert.deepEqual([initial.type, initial.value, initial.min, initial.max, initial.minAttr, initial.maxAttr], ["number", String(original.value), String(original.min), String(original.max), String(original.min), String(original.max)])
  assert.deepEqual([initial.state.saveHidden, initial.state.resetHidden, initial.state.actionsHidden, initial.state.tagHidden], [true, true, true, true])
}

async function saveTruncatedInt(page: Page, target: string): Promise<void> {
  await setField(page, `[data-key="${target}"] .setting-input`, "7.9")
  const dirty = await rowState(page, target)
  assert.deepEqual([dirty.value, dirty.saveHidden, dirty.resetHidden, dirty.actionsHidden, dirty.tagHidden], ["7.9", false, false, false, false])
  assert.equal(await page.evaluate<string>(`document.querySelector("#settings-changed-count").textContent`), "已改 1 项")
  await page.evaluate(`(() => { document.querySelector('.work-page[data-work-page="settings"] .work-body').scrollTop = 240; return true })()`)
  const scrollBefore = await page.evaluate<number>(`document.querySelector('.work-page[data-work-page="settings"] .work-body').scrollTop`)
  assert.ok(scrollBefore > 0)
  await clickSelector(page, `[data-key="${target}"] .btn-setting-save`)
  await page.waitFor(`__t.row("${target}").querySelector(".setting-input").value === "7" && __t.row("${target}").querySelector(".btn-setting-save").hidden`)
  const scrollAfter = await page.evaluate<number>(`document.querySelector('.work-page[data-work-page="settings"] .work-body').scrollTop`)
  assert.ok(Math.abs(scrollAfter - scrollBefore) <= 1)
  const post1 = (await fetchCalls(page)).filter((call) => call.method === "POST")
  assert.equal(post1.length, 1)
  assert.deepEqual([post1[0].url, post1[0].body], ["/api/v1/settings", JSON.stringify({ values: { [target]: 7 } })])
  const saved = await rowState(page, target)
  assert.deepEqual([saved.value, saved.saveHidden, saved.resetHidden, saved.actionsHidden, saved.tagHidden], ["7", true, false, false, false])
  assert.equal(await page.evaluate<boolean>(`__t.q("#settings-error").hidden`), true)
  const stored = (await settingsFromServer()).settings.find((setting) => setting.key === target)
  assert.ok(stored !== undefined)
  assert.deepEqual([stored.value, stored.overridden], [7, true])
}

async function assertIntEmptyRejected(page: Page, target: string): Promise<void> {
  await setField(page, `[data-key="${target}"] .setting-input`, "")
  await clickSelector(page, `[data-key="${target}"] .btn-setting-save`)
  await page.waitFor(`!__t.row("${target}").querySelector(".setting-error").hidden && __t.row("${target}").querySelector(".setting-error").textContent.includes("请输入数字")`)
  const invalid = await rowState(page, target)
  assert.deepEqual([invalid.errorHidden, invalid.errorText], [false, "请输入数字"])
  assert.equal(await page.evaluate<boolean>(`__t.q("#settings-error").hidden`), true)
  assert.equal(await page.evaluate<boolean>(`__t.row("${target}").querySelector(".setting-input").getAttribute("aria-invalid") === "true"`), true)
  assert.equal((await fetchCalls(page)).filter((call) => call.method === "POST").length, 1)
}

async function assertIntServerError(page: Page, target: string): Promise<void> {
  await setPlan(page, { postQueue: [{ status: 400, body: { error: "focusMaxConcurrent must be between 1 and 999" } }] })
  await setField(page, `[data-key="${target}"] .setting-input`, "99")
  await clickSelector(page, `[data-key="${target}"] .btn-setting-save`)
  await page.waitFor(`!__t.q("#settings-error").hidden && __t.q("#settings-error").textContent.includes("focusMaxConcurrent must be between 1 and 999")`)
  const post2 = (await fetchCalls(page)).filter((call) => call.method === "POST")
  assert.equal(post2.length, 2)
  assert.equal(post2[1].body, JSON.stringify({ values: { [target]: 99 } }))
}

async function assertIntNetworkRetry(page: Page, target: string): Promise<void> {
  await setPlan(page, { postQueue: [{ network: true }] })
  await setField(page, `[data-key="${target}"] .setting-input`, "4")
  await clickSelector(page, `[data-key="${target}"] .btn-setting-save`)
  await page.waitFor(`!__t.q("#settings-error").hidden && __t.q("#settings-error").textContent.includes("保存失败，请重试")`)
  const network = await rowState(page, target)
  assert.deepEqual([network.value, network.saveHidden, network.resetHidden, network.actionsHidden], ["4", false, false, false])
  assert.ok((await page.evaluate<string>(`__t.q("#settings-error").textContent`)).includes("保存失败，请重试"))
  await clickSelector(page, `[data-key="${target}"] .btn-setting-save`)
  await page.waitFor(`__t.row("${target}").querySelector(".setting-input").value === "4" && __t.row("${target}").querySelector(".btn-setting-save").hidden && __t.q("#settings-error").hidden`)
  const post4 = (await fetchCalls(page)).filter((call) => call.method === "POST")
  assert.equal(post4.length, 4)
  assert.deepEqual([post4[2].body, post4[3].body], [JSON.stringify({ values: { [target]: 4 } }), JSON.stringify({ values: { [target]: 4 } })])
}

async function assertIntResetFlow(page: Page, target: string, fallback: unknown): Promise<void> {
  await clickSelector(page, `[data-key="${target}"] .btn-setting-reset`)
  await page.waitFor(`__t.row("${target}").querySelector(".setting-input").value === "${fallback}" && __t.row("${target}").querySelector(".btn-setting-reset").hidden && __t.row("${target}").querySelector(".row-feedback").textContent === "" && __t.row("${target}").querySelector(".setting-actions").hidden`)
  const deletes = (await fetchCalls(page)).filter((call) => call.method === "DELETE")
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0].url, `/api/v1/settings?key=${target}`)
  const resetRow = await rowState(page, target)
  assert.deepEqual([resetRow.value, resetRow.saveHidden, resetRow.resetHidden, resetRow.actionsHidden, resetRow.tagHidden], [String(fallback), true, true, true, true])
  assert.equal(await page.evaluate<boolean>(`__t.q("#settings-changed-count").hidden`), true)
  const metaText = await page.evaluate<string>(`__t.row("${target}").querySelector(".setting-meta").textContent`)
  assert.ok(metaText.includes(`默认 ${fallback}`))
  const serverReset = (await settingsFromServer()).settings.find((setting) => setting.key === target)
  assert.ok(serverReset !== undefined)
  assert.deepEqual([serverReset.value, serverReset.overridden], [fallback, false])
  await setField(page, `[data-key="${target}"] .setting-input`, "6")
  await clickSelector(page, `[data-key="${target}"] .btn-setting-save`)
  await page.waitFor(`__t.row("${target}").querySelector(".setting-input").value === "6" && __t.row("${target}").querySelector(".btn-setting-save").hidden`)
  await setPlan(page, { deleteQueue: [{ status: 400, body: { error: "reset rejected by server" } }, { network: true }] })
  await clickSelector(page, `[data-key="${target}"] .btn-setting-reset`)
  await page.waitFor(`!__t.q("#settings-error").hidden && __t.q("#settings-error").textContent.includes("reset rejected by server")`)
  assert.deepEqual(await page.evaluate<any>(`(() => ({ value: __t.row("${target}").querySelector(".setting-input").value, resetHidden: __t.row("${target}").querySelector(".btn-setting-reset").hidden }))()`), { value: "6", resetHidden: false })
  await clickSelector(page, `[data-key="${target}"] .btn-setting-reset`)
  await page.waitFor(`!__t.q("#settings-error").hidden && __t.q("#settings-error").textContent.includes("恢复失败，请重试")`)
  assert.deepEqual(await page.evaluate<any>(`(() => ({ value: __t.row("${target}").querySelector(".setting-input").value, resetHidden: __t.row("${target}").querySelector(".btn-setting-reset").hidden }))()`), { value: "6", resetHidden: false })
  await clickSelector(page, `[data-key="${target}"] .btn-setting-reset`)
  await page.waitFor(`__t.row("${target}").querySelector(".setting-input").value === "${fallback}" && __t.row("${target}").querySelector(".btn-setting-reset").hidden && __t.q("#settings-error").hidden`)
  const allDeletes = (await fetchCalls(page)).filter((call) => call.method === "DELETE")
  assert.equal(allDeletes.length, 4)
  for (const call of allDeletes) assert.equal(call.url, `/api/v1/settings?key=${target}`)
}

test("editing an int saves a truncated body, reports failures, retries and restores defaults", async () => {
  await resetServer()
  const start = fixture.devtools.events.length
  const target = "focusMaxConcurrent"
  const original = fixture.payload.settings.find((setting) => setting.key === target)
  assert.ok(original !== undefined)
  const fallback = original.fallback
  const page = await openSettingsPage({ waitRows: true })
  try {
    await assertIntInitialState(page, target, original)
    await saveTruncatedInt(page, target)
    await assertIntEmptyRejected(page, target)
    await assertIntServerError(page, target)
    await assertIntNetworkRetry(page, target)
    await assertIntResetFlow(page, target, fallback)
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
})

test("label and help controls open one inline description and Escape or an outside press closes it", async () => {
  const start = fixture.devtools.events.length
  const page = await openSettingsPage({ waitRows: true })
  try {
    const first = fixture.payload.settings.find((setting) => setting.key === "turnModel")
    assert.ok(first !== undefined)
    const initial = await page.evaluate<any>(`(() => { const r = __t.row("turnModel"), l = r.querySelector(".setting-label"), m = r.querySelector(".setting-more"), d = r.querySelector(".setting-desc"); return { tag: l.tagName, type: l.type, expanded: l.getAttribute("aria-expanded"), controls: l.getAttribute("aria-controls"), descId: d.id, descHidden: d.hidden, moreLabel: m.getAttribute("aria-label"), moreExpanded: m.getAttribute("aria-expanded"), moreControls: m.getAttribute("aria-controls"), moreSvg: !!m.querySelector("svg"), moreText: m.textContent.trim() } })()`)
    assert.deepEqual(initial, { tag: "BUTTON", type: "button", expanded: "false", controls: "desc-turnModel", descId: "desc-turnModel", descHidden: true, moreLabel: "说明：对话模型", moreExpanded: "false", moreControls: "desc-turnModel", moreSvg: true, moreText: "" })
    await clickSelector(page, '[data-key="turnModel"] .setting-label')
    const opened = await page.evaluate<any>(`(() => { const r = __t.row("turnModel"); return { hidden: r.querySelector(".setting-desc").hidden, text: r.querySelector(".setting-desc").textContent, label: r.querySelector(".setting-label").getAttribute("aria-expanded"), more: r.querySelector(".setting-more").getAttribute("aria-expanded") } })()`)
    assert.equal(opened.hidden, false)
    assert.ok(opened.text.includes(first.notes.slice(0, 20)))
    assert.deepEqual([opened.label, opened.more], ["true", "true"])
    await clickSelector(page, '[data-key="turnModel"] .setting-label')
    assert.deepEqual(await page.evaluate<any>(`(() => { const r = __t.row("turnModel"); return { hidden: r.querySelector(".setting-desc").hidden, label: r.querySelector(".setting-label").getAttribute("aria-expanded"), more: r.querySelector(".setting-more").getAttribute("aria-expanded") } })()`), { hidden: true, label: "false", more: "false" })
    await clickSelector(page, '[data-key="turnModel"] .setting-more')
    assert.equal(await page.evaluate<boolean>(`__t.row("turnModel").querySelector(".setting-desc").hidden`), false)
    await clickSelector(page, '[data-key="focusMaxConcurrent"] .setting-label')
    assert.deepEqual(await page.evaluate<any>(`(() => { const a = __t.row("turnModel"), b = __t.row("focusMaxConcurrent"); return { aHidden: a.querySelector(".setting-desc").hidden, aLabel: a.querySelector(".setting-label").getAttribute("aria-expanded"), bHidden: b.querySelector(".setting-desc").hidden, bLabel: b.querySelector(".setting-label").getAttribute("aria-expanded"), bMore: b.querySelector(".setting-more").getAttribute("aria-expanded") } })()`), { aHidden: true, aLabel: "false", bHidden: false, bLabel: "true", bMore: "true" })
    await page.evaluate(`__t.row("focusMaxConcurrent").querySelector(".setting-more").focus()`)
    await pressEscape(page)
    assert.deepEqual(await page.evaluate<any>(`(() => { const r = __t.row("focusMaxConcurrent"); return { hidden: r.querySelector(".setting-desc").hidden, label: r.querySelector(".setting-label").getAttribute("aria-expanded"), more: r.querySelector(".setting-more").getAttribute("aria-expanded") } })()`), { hidden: true, label: "false", more: "false" })
    await clickSelector(page, '[data-key="focusMaxConcurrent"] .setting-more')
    const searchPoint = await page.evaluate<{ x: number; y: number }>(`(() => { const r = __t.q("#settings-search").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    await page.click(searchPoint.x, searchPoint.y)
    assert.equal(await page.evaluate<boolean>(`__t.row("focusMaxConcurrent").querySelector(".setting-desc").hidden`), true)
    assert.equal(await page.evaluate<string>(`__t.row("focusMaxConcurrent").querySelector(".setting-label").getAttribute("aria-expanded")`), "false")
    await clickSelector(page, '[data-key="focusMaxConcurrent"] .setting-more')
    const headPoint = await page.evaluate<{ x: number; y: number }>(`(() => { const r = __t.group("model").querySelector(".settings-group-name").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    await page.click(headPoint.x, headPoint.y)
    assert.equal(await page.evaluate<boolean>(`__t.row("focusMaxConcurrent").querySelector(".setting-desc").hidden`), true)
    assert.equal(await page.evaluate<string>(`__t.row("focusMaxConcurrent").querySelector(".setting-more").getAttribute("aria-expanded")`), "false")
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
})

test("search filters by every field, auto-opens matching advanced details and restores folds and state", async () => {
  const start = fixture.devtools.events.length
  const page = await openSettingsPage({ waitRows: true })
  try {
    await clickSelector(page, '.settings-group[data-block="model"] .settings-group-fold')
    const before = await searchState(page)
    assert.deepEqual([before.foldStorage, before.visibleKeys.length, before.versionHidden], ["model", 12, true])
    for (const query of ["SDKMAXTOKENS", "外观", "FIFO", "TERRACOTTA", "inherit", "workQueueLimit", "对话模型"]) {
      await setSearch(page, query)
      const snap = await searchState(page)
      const expected = expectedSearchKeys(query)
      assert.ok(expected.length > 0, `query ${query} must match`)
      assert.deepEqual(snap.visibleKeys, expected, `query ${query} matched wrong rows`)
      const expectedGroups = expected.map((key) => fixture.payload.settings.find((setting) => setting.key === key)?.block).filter((block, index, list) => list.indexOf(block) === index)
      assert.deepEqual(snap.visibleGroups, expectedGroups)
      assert.deepEqual([snap.searchCountHidden, snap.searchCount, snap.clearHidden, snap.clearVisible, snap.emptyHidden, snap.providersHidden, snap.systemHidden, snap.providersVisible, snap.systemVisible], [false, `· 匹配 ${expected.length} 项`, false, true, true, true, true, false, false])
      assert.deepEqual([snap.groups.model.foldHidden, snap.groups.model.foldExpanded, snap.groups.model.foldText, snap.foldStorage], [false, "true", "收起", "model"])
      if (query === "SDKMAXTOKENS") {
        assert.deepEqual([snap.groups.model.details.open, snap.groups.model.details.hidden, snap.groups.model.bodyHidden], [true, false, false])
        await clickSelector(page, '.settings-group[data-block="model"] .settings-group-fold')
        const afterFold = await searchState(page)
        assert.deepEqual([afterFold.visibleKeys, afterFold.groups.model.bodyHidden, afterFold.groups.model.foldExpanded, afterFold.foldStorage], [expected, false, "true", "model"])
      }
      if (query === "FIFO") assert.deepEqual([snap.groups.jobs.details.open, snap.groups.jobs.details.hidden], [true, false])
      if (query === "workQueueLimit") assert.deepEqual([snap.groups.jobs.details.open, snap.groups.jobs.details.hidden], [false, true])
    }
    await setSearch(page, "zzzz-no-such-setting")
    const empty = await searchState(page)
    assert.deepEqual([empty.visibleKeys, empty.visibleGroups, empty.searchCount, empty.clearHidden, empty.emptyHidden, empty.emptyVisible, empty.providersHidden, empty.systemHidden], [[], [], "· 匹配 0 项", false, false, true, true, true])
    assert.ok(empty.emptyText.includes("没有匹配的设置项"))
    assert.equal(await page.evaluate<boolean>(`!!__t.q("#settings-search-empty #settings-search-reset")`), true)
    await clickSelector(page, "#settings-search-reset")
    const restored = await searchState(page)
    assert.deepEqual([restored.query, restored.active, restored.clearHidden, restored.emptyHidden, restored.searchCountHidden, restored.providersHidden, restored.providersVisible, restored.systemHidden, restored.systemVisible, restored.versionHidden, restored.visibleGroups.length], ["", "settings-search", true, true, true, false, true, false, true, before.versionHidden, 6])
    assert.deepEqual(restored.visibleKeys, before.visibleKeys)
    assert.deepEqual([restored.groups.model.foldExpanded, restored.groups.model.foldText, restored.groups.model.bodyHidden, restored.foldStorage, restored.advancedPressed], ["false", "展开", true, "model", "false"])
    for (const group of Object.values(restored.groups) as any[]) if (group.details !== null) assert.deepEqual([group.details.open, group.details.hidden], [false, false])
    await clickSelector(page, ".settings-advanced")
    const advancedOn = await searchState(page)
    assert.deepEqual([advancedOn.advancedPressed, advancedOn.advStorage, advancedOn.count, advancedOn.visibleKeys.length, advancedOn.groups.model.bodyHidden], ["true", "1", "44 项", 34, true])
    await setSearch(page, "外观")
    assert.deepEqual((await searchState(page)).visibleKeys, expectedSearchKeys("外观"))
    await clickSelector(page, "#settings-search-clear")
    const cleared = await searchState(page)
    assert.deepEqual([cleared.query, cleared.active, cleared.clearHidden, cleared.emptyHidden, cleared.searchCountHidden, cleared.providersHidden, cleared.systemHidden, cleared.versionHidden, cleared.advancedPressed, cleared.advStorage, cleared.count, cleared.visibleKeys.length, cleared.groups.model.foldExpanded, cleared.groups.model.bodyHidden, cleared.foldStorage], ["", "settings-search", true, true, true, false, false, before.versionHidden, "true", "1", "44 项", 34, "false", true, "model"])
    for (const group of Object.values(cleared.groups) as any[]) if (group.details !== null) assert.equal(group.details.open, true)
    await setSearch(page, "外观")
    await page.evaluate(`__t.q("#settings-search").focus()`)
    await pressEscape(page)
    const escaped = await searchState(page)
    assert.deepEqual([escaped.query, escaped.active, escaped.clearHidden, escaped.emptyHidden, escaped.advancedPressed, escaped.advStorage, escaped.visibleKeys.length, escaped.groups.model.bodyHidden, escaped.foldStorage], ["", "settings-search", true, true, "true", "1", 34, true, "model"])
    for (const group of Object.values(escaped.groups) as any[]) if (group.details !== null) assert.equal(group.details.open, true)
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
})

test("loading shows the shaped skeleton, failures retry into a fresh request and empty lists explain themselves", async () => {
  const loading = await openSettingsPage({ beforeOpen: (target) => setPlan(target, { getMode: "hold", payload: fixture.payload }) })
  try {
    await loading.waitFor(`document.querySelectorAll(".settings-group.is-skeleton").length === 6`)
    const waiting = await loading.evaluate<any>(`(() => ({ groups: __t.qa(".settings-group.is-skeleton").length, rows: __t.qa(".setting-row.is-skeleton").length, lines: __t.qa("#settings-body .skeleton-line").length, label: __t.q("#settings-body .skeleton-label").textContent, realRows: __t.qa(".setting-row:not(.is-skeleton)").length, count: __t.q("#settings-count").textContent, errorHidden: __t.q("#settings-error").hidden }))()`)
    assert.deepEqual([waiting.groups, waiting.rows, waiting.realRows, waiting.count, waiting.errorHidden], [6, 44, 0, "— 项", true])
    assert.ok(waiting.lines >= 8)
    assert.match(waiting.label, /正在读取设置/)
    await loading.evaluate(`(() => { window.__settingsPlan.getMode = "pass"; window.__settingsRelease(); return true })()`)
    await loading.waitFor(`document.querySelectorAll(".setting-row:not(.is-skeleton)").length === 44`)
    assert.deepEqual(await loading.evaluate<any>(`(() => ({ skeletons: __t.qa(".settings-group.is-skeleton").length, skeletonRows: __t.qa(".setting-row.is-skeleton").length, count: __t.q("#settings-count").textContent, errorHidden: __t.q("#settings-error").hidden }))()`), { skeletons: 0, skeletonRows: 0, count: "14 项", errorHidden: true })
  } finally {
    await loading.close()
  }
  const failure = await openSettingsPage({ beforeOpen: (target) => setPlan(target, { getMode: "fail" }) })
  try {
    await failure.waitFor(`!__t.q("#settings-error").hidden`)
    const failed = await failure.evaluate<any>(`(() => { const error = __t.q("#settings-error"), retry = error.querySelector(".ui-retry"); return { text: error.textContent, hidden: error.hidden, retryCount: error.querySelectorAll(".ui-retry").length, retryText: retry ? retry.textContent : "", retryType: retry ? retry.type : "", skeletons: __t.qa(".settings-group.is-skeleton").length, skeletonLines: __t.qa("#settings-body .skeleton-line").length, rows: __t.qa(".setting-row").length, count: __t.q("#settings-count").textContent, calls: window.__settingsCalls.filter((call) => call.method === "GET").length } })()`)
    assert.equal(failed.hidden, false)
    assert.ok(failed.text.includes("设置列表加载失败"))
    assert.deepEqual([failed.retryCount, failed.retryText, failed.retryType, failed.skeletons, failed.skeletonLines, failed.rows, failed.count], [1, "重试", "button", 0, 0, 0, "— 项"])
    assert.ok(failed.calls >= 1)
    await setPlan(failure, { getMode: "hold", payload: fixture.payload })
    await clickSelector(failure, "#settings-error .ui-retry")
    await failure.waitFor(`__t.q("#settings-error").hidden && __t.qa(".settings-group.is-skeleton").length === 6`)
    const retrying = await failure.evaluate<any>(`(() => ({ errorHidden: __t.q("#settings-error").hidden, skeletons: __t.qa(".settings-group.is-skeleton").length, skeletonRows: __t.qa(".setting-row.is-skeleton").length, calls: window.__settingsCalls.filter((call) => call.method === "GET").length }))()`)
    assert.deepEqual([retrying.errorHidden, retrying.skeletons, retrying.skeletonRows], [true, 6, 44])
    assert.ok(retrying.calls > failed.calls)
    await failure.evaluate(`(() => { window.__settingsPlan.getMode = "pass"; window.__settingsRelease(); return true })()`)
    await failure.waitFor(`document.querySelectorAll(".setting-row:not(.is-skeleton)").length === 44 && __t.q("#settings-error").hidden`)
    assert.deepEqual(await failure.evaluate<any>(`(() => ({ rows: __t.qa(".setting-row:not(.is-skeleton)").length, errorHidden: __t.q("#settings-error").hidden, skeletons: __t.qa(".settings-group.is-skeleton").length, count: __t.q("#settings-count").textContent }))()`), { rows: 44, errorHidden: true, skeletons: 0, count: "14 项" })
  } finally {
    await failure.close()
  }
  const emptyPage = await openSettingsPage({ beforeOpen: (target) => setPlan(target, { getMode: "empty" }), waitFor: `__t.q("#settings-body .panel-empty")` })
  try {
    const empty = await emptyPage.evaluate<any>(`(() => ({ count: __t.qa("#settings-body .panel-empty").length, text: __t.q("#settings-body .panel-empty").textContent, rows: __t.qa(".setting-row").length, skeletonLines: __t.qa("#settings-body .skeleton-line").length, errorHidden: __t.q("#settings-error").hidden, total: __t.q("#settings-count").textContent }))()`)
    assert.deepEqual(empty, { count: 1, text: "没有可调的设置。", rows: 0, skeletonLines: 0, errorHidden: true, total: "0 项" })
  } finally {
    await emptyPage.close()
  }
})

test("theme and palette controls draft, save and stay selected after a reload", async () => {
  await resetServer()
  const start = fixture.devtools.events.length
  const page = await openSettingsPage({ waitRows: true })
  try {
    const initial = await page.evaluate<any>(`(() => {
      const row = (key) => __t.row(key), theme = row("theme"), palette = row("palette"), controls = (node) => __t.rowState(node.dataset.key)
      return {
        root: { theme: document.documentElement.getAttribute("data-theme"), mode: document.documentElement.getAttribute("data-theme-mode"), palette: document.documentElement.getAttribute("data-palette"), scheme: getComputedStyle(document.documentElement).colorScheme },
        theme: { segmented: theme.querySelectorAll(".setting-segmented .setting-segment").length, grid: theme.querySelectorAll(".setting-palette-grid").length, select: !!theme.querySelector("select"), labels: Array.from(theme.querySelectorAll(".setting-segment-text")).map((n) => n.textContent), state: controls(theme) },
        palette: { grid: palette.querySelectorAll(".setting-palette-grid .setting-palette-option").length, segmented: palette.querySelectorAll(".setting-segmented").length, select: !!palette.querySelector("select"), swatches: Array.from(palette.querySelectorAll(".setting-palette-swatch")).map((n) => n.className), state: controls(palette) },
      }
    })()`)
    assert.deepEqual(initial.root, { theme: null, mode: "auto", palette: null, scheme: "light" })
    assert.deepEqual([initial.theme.segmented, initial.theme.grid, initial.theme.select, initial.theme.labels], [3, 0, false, ["跟随系统", "浅色", "深色"]])
    assert.deepEqual(initial.theme.state.radios, [{ name: "setting-theme", value: "auto", checked: true }, { name: "setting-theme", value: "light", checked: false }, { name: "setting-theme", value: "dark", checked: false }])
    assert.deepEqual([initial.theme.state.saveHidden, initial.theme.state.resetHidden], [true, true])
    assert.deepEqual([initial.palette.grid, initial.palette.segmented, initial.palette.select, initial.palette.swatches], [4, 0, false, ["setting-palette-swatch is-candy", "setting-palette-swatch is-terracotta", "setting-palette-swatch is-forest", "setting-palette-swatch is-dusk"]])
    assert.deepEqual(initial.palette.state.radios, [{ name: "setting-palette", value: "candy", checked: true }, { name: "setting-palette", value: "terracotta", checked: false }, { name: "setting-palette", value: "forest", checked: false }, { name: "setting-palette", value: "dusk", checked: false }])
    assert.deepEqual([initial.palette.state.saveHidden, initial.palette.state.resetHidden], [true, true])
    await clickSelector(page, '[data-key="theme"] .setting-radio-input[value="dark"]')
    const themeDraft = await page.evaluate<any>(`(() => ({ state: __t.rowState("theme"), changedCount: __t.q("#settings-changed-count").textContent, changedHidden: __t.q("#settings-changed-count").hidden, mode: document.documentElement.getAttribute("data-theme-mode") }))()`)
    assert.deepEqual(themeDraft.state.radios.map((radio: any) => [radio.value, radio.checked]), [["auto", false], ["light", false], ["dark", true]])
    assert.deepEqual([themeDraft.state.saveHidden, themeDraft.state.resetHidden, themeDraft.state.actionsHidden, themeDraft.state.tagHidden, themeDraft.changedCount, themeDraft.changedHidden, themeDraft.mode], [false, false, false, false, "已改 1 项", false, "auto"])
    await clickSelector(page, '[data-key="theme"] .btn-setting-save')
    await page.waitFor(`document.documentElement.getAttribute("data-theme-mode") === "dark" && __t.row("theme").querySelector('.setting-radio-input[value="dark"]').checked && __t.row("theme").querySelector(".btn-setting-save").hidden`)
    const themePosts = (await fetchCalls(page)).filter((call) => call.method === "POST")
    assert.equal(themePosts.length, 1)
    assert.equal(themePosts[0].body, JSON.stringify({ values: { theme: "dark" } }))
    assert.deepEqual(await page.evaluate<any>(`(() => ({ theme: document.documentElement.getAttribute("data-theme"), mode: document.documentElement.getAttribute("data-theme-mode"), storage: localStorage.getItem("ctrl-theme"), tagHidden: __t.rowState("theme").tagHidden, resetHidden: __t.rowState("theme").resetHidden }))()`), { theme: "dark", mode: "dark", storage: "dark", tagHidden: false, resetHidden: false })
    const storedTheme = (await settingsFromServer()).settings.find((setting) => setting.key === "theme")
    assert.ok(storedTheme !== undefined)
    assert.deepEqual([storedTheme.value, storedTheme.overridden], ["dark", true])
    await clickSelector(page, '[data-key="palette"] .setting-radio-input[value="terracotta"]')
    const paletteDraft = await page.evaluate<any>(`(() => ({ state: __t.rowState("palette"), changedCount: __t.q("#settings-changed-count").textContent }))()`)
    assert.deepEqual(paletteDraft.state.radios.map((radio: any) => [radio.value, radio.checked]), [["candy", false], ["terracotta", true], ["forest", false], ["dusk", false]])
    assert.deepEqual([paletteDraft.state.saveHidden, paletteDraft.state.resetHidden, paletteDraft.state.tagHidden, paletteDraft.changedCount], [false, false, false, "已改 2 项"])
    await clickSelector(page, '[data-key="palette"] .btn-setting-save')
    await page.waitFor(`document.documentElement.getAttribute("data-palette") === "terracotta" && __t.row("palette").querySelector('.setting-radio-input[value="terracotta"]').checked && __t.row("palette").querySelector(".btn-setting-save").hidden`)
    const palettePosts = (await fetchCalls(page)).filter((call) => call.method === "POST")
    assert.equal(palettePosts.length, 2)
    assert.equal(palettePosts[1].body, JSON.stringify({ values: { palette: "terracotta" } }))
    assert.deepEqual(await page.evaluate<any>(`(() => ({ storage: localStorage.getItem("ctrl-palette"), attr: document.documentElement.getAttribute("data-palette") }))()`), { storage: "terracotta", attr: "terracotta" })
    const storedPalette = (await settingsFromServer()).settings.find((setting) => setting.key === "palette")
    assert.ok(storedPalette !== undefined)
    assert.deepEqual([storedPalette.value, storedPalette.overridden], ["terracotta", true])
    await openSettings(page, { cleanStorage: false, waitRows: true })
    const reloaded = await page.evaluate<any>(`(() => ({ root: { theme: document.documentElement.getAttribute("data-theme"), mode: document.documentElement.getAttribute("data-theme-mode"), palette: document.documentElement.getAttribute("data-palette") }, storage: { theme: localStorage.getItem("ctrl-theme"), palette: localStorage.getItem("ctrl-palette") }, theme: __t.rowState("theme"), palette: __t.rowState("palette"), changedCount: __t.q("#settings-changed-count").textContent, changedHidden: __t.q("#settings-changed-count").hidden, count: __t.q("#settings-count").textContent }))()`)
    assert.deepEqual(reloaded.root, { theme: "dark", mode: "dark", palette: "terracotta" })
    assert.deepEqual(reloaded.storage, { theme: "dark", palette: "terracotta" })
    assert.deepEqual(reloaded.theme.radios.filter((radio: any) => radio.checked).map((radio: any) => radio.value), ["dark"])
    assert.deepEqual(reloaded.palette.radios.filter((radio: any) => radio.checked).map((radio: any) => radio.value), ["terracotta"])
    assert.deepEqual([reloaded.theme.tagHidden, reloaded.theme.resetHidden, reloaded.palette.tagHidden, reloaded.palette.resetHidden, reloaded.changedCount, reloaded.changedHidden, reloaded.count], [false, false, false, false, "已改 2 项", false, "14 项"])
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
})

async function checkLayout(options: { name: string; width: number; height: number; dpr: number; mobile: boolean; scheme: "light" | "dark" }): Promise<void> {
  const start = fixture.devtools.events.length
  const page = await openSettingsPage({ ...options, waitRows: true })
  try {
    await clickSelector(page, ".settings-advanced")
    const facts = await page.evaluate<any>(`(() => {
      const q = __t.q, qa = __t.qa, overflowOf = (n) => Math.max(0, n.scrollWidth - n.clientWidth)
      const containers = [".work-page[data-work-page='settings']", ".settings-content", ".settings-content .work-body", ".settings-panel", ".settings-body", ".settings-providers", ".settings-system", "#settings-version", ".settings-search", ".settings-meta-row"]
      const containerOverflow = containers.flatMap((selector) => qa(selector).map((n) => [selector, overflowOf(n)]).filter(([, diff]) => diff > 1))
      const rows = qa(".setting-row"), rowOverflow = rows.map((n) => [n.dataset.key, overflowOf(n)]).filter(([, diff]) => diff > 1)
      const rgb = (getComputedStyle(document.body).backgroundColor.match(/\\d+/g) || []).map(Number)
      const panel = q("#settings-panel").getBoundingClientRect(), style = getComputedStyle(rows[0])
      return {
        viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio, hoverNone: matchMedia("(hover: none)").matches, pointerCoarse: matchMedia("(pointer: coarse)").matches, dark: matchMedia("(prefers-color-scheme: dark)").matches, touch: navigator.maxTouchPoints },
        overflow: { doc: document.documentElement.scrollWidth - document.documentElement.clientWidth, body: document.body.scrollWidth - document.body.clientWidth, containers: containerOverflow, rows: rowOverflow },
        panel: { width: panel.width, left: panel.left, right: panel.right, height: panel.height },
        row: { display: style.display, flexDirection: style.flexDirection, childClasses: Array.from(rows[0].children).map((n) => n.className) },
        bgSum: rgb.slice(0, 3).reduce((a, b) => a + b, 0), visibleRows: rows.filter(__t.vis).length, count: q("#settings-count").textContent,
      }
    })()`)
    assert.equal(facts.overflow.doc <= 1, true, `${options.name} document overflows ${facts.overflow.doc}px`)
    assert.equal(facts.overflow.body <= 1, true, `${options.name} body overflows ${facts.overflow.body}px`)
    assert.deepEqual(facts.overflow.containers, [], `${options.name} containers overflow`)
    assert.deepEqual(facts.overflow.rows, [], `${options.name} rows overflow`)
    assert.deepEqual([facts.visibleRows, facts.count, facts.row.display, facts.row.flexDirection, facts.row.childClasses], [44, "44 项", "flex", "column", ["setting-label-line", "setting-meta", "setting-desc", "setting-control"]])
    assert.ok(facts.panel.width >= 300 && facts.panel.height > 0 && facts.panel.left >= -0.5 && facts.panel.right <= options.width + 0.5, `${options.name} panel bounds ${JSON.stringify(facts.panel)}`)
    assert.deepEqual([facts.viewport.w, facts.viewport.h, facts.viewport.dpr, facts.viewport.dark], [options.width, options.height, options.dpr, options.scheme === "dark"])
    if (options.scheme === "dark") assert.ok(facts.bgSum < 300, `${options.name} dark bg ${facts.bgSum}`)
    else assert.ok(facts.bgSum > 500, `${options.name} light bg ${facts.bgSum}`)
    if (options.mobile) {
      assert.deepEqual([facts.viewport.hoverNone, facts.viewport.pointerCoarse, Math.abs(facts.panel.width - options.width) <= 1], [true, true, true])
      assert.ok(facts.viewport.touch > 0)
      const controls = await page.evaluate<any>(`(() => {
        const input = __t.row("focusMaxConcurrent").querySelector(".setting-input")
        input.value = "7"; input.dispatchEvent(new Event("input", { bubbles: true }))
        const measure = (selector) => { const n = __t.q(selector); if (!n) throw new Error("missing " + selector); const r = n.getBoundingClientRect(), a = __t.after(n); return { width: r.width, height: r.height, reachWidth: r.width + Math.abs(a.left) + Math.abs(a.right), reachHeight: r.height + Math.abs(a.top) + Math.abs(a.bottom) } }
        return {
          targets: { advanced: measure(".settings-advanced"), fold: measure(".settings-group-fold"), more: measure(".setting-more"), save: measure('[data-key="focusMaxConcurrent"] .btn-setting-save'), reset: measure('[data-key="focusMaxConcurrent"] .btn-setting-reset') },
          fonts: __t.qa("#settings-panel input, #settings-panel select, #settings-panel textarea").map((n) => ({ className: n.className, type: n.type, size: parseFloat(getComputedStyle(n).fontSize) })),
        }
      })()`)
      for (const font of controls.fonts) assert.ok(font.size >= 16, `${options.name} input ${font.className} type ${font.type} font ${font.size}px`)
      for (const [name, target] of Object.entries(controls.targets) as Array<[string, any]>) {
        assert.ok(target.width > 0 && target.height > 0, `${options.name} ${name} not drawn`)
        assert.ok(target.reachHeight >= 44 || target.height >= 44, `${options.name} ${name} reach height ${target.reachHeight}`)
        if (name !== "save") assert.ok(target.reachWidth >= 44 || target.width >= 44, `${options.name} ${name} reach width ${target.reachWidth}`)
      }
      const searchFacts = await page.evaluate<any>(`(() => {
        const input = __t.q("#settings-search"); input.value = "zzzz-no-match"; input.dispatchEvent(new Event("input", { bubbles: true }))
        const measure = (selector) => { const n = __t.q(selector); const r = n.getBoundingClientRect(), a = __t.after(n); return { width: r.width, height: r.height, reachHeight: r.height + Math.abs(a.top) + Math.abs(a.bottom) } }
        return { clear: measure("#settings-search-clear"), reset: measure("#settings-search-reset"), emptyVisible: __t.vis(__t.q("#settings-search-empty")), emptyText: __t.q("#settings-search-empty").textContent, docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, bodyOverflow: document.body.scrollWidth - document.body.clientWidth }
      })()`)
      assert.equal(searchFacts.emptyVisible, true)
      assert.ok(searchFacts.emptyText.includes("没有匹配的设置项"))
      assert.ok(searchFacts.clear.width >= 44 && searchFacts.clear.height >= 44, `${options.name} clear ${JSON.stringify(searchFacts.clear)}`)
      assert.ok(searchFacts.reset.reachHeight >= 44 || searchFacts.reset.height >= 44)
      assert.ok(searchFacts.docOverflow <= 1 && searchFacts.bodyOverflow <= 1)
    }
    assert.deepEqual(consoleErrors(fixture.devtools.events, start), [])
  } finally {
    await page.close()
  }
}

test("the settings page stays within the viewport at 1280 light, 1600 dark and 390x844 DPR3 touch", async () => {
  await checkLayout({ name: "desktop-light-1280", width: 1280, height: 900, dpr: 1, mobile: false, scheme: "light" })
  await checkLayout({ name: "desktop-dark-1600", width: 1600, height: 1000, dpr: 1, mobile: false, scheme: "dark" })
  await checkLayout({ name: "mobile-light-390", width: 390, height: 844, dpr: 3, mobile: true, scheme: "light" })
  await checkLayout({ name: "mobile-dark-390", width: 390, height: 844, dpr: 3, mobile: true, scheme: "dark" })
})
