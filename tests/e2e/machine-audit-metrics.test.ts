import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-llm.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  openPage,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const SHOTS = "/tmp/ctrl-machine-audit-metrics-shots"

interface Reply {
  status: number
  text: string
  json: any
}

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  sshd: SshdFixture
  llm: FakeLlm
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  url: string
}

interface CaseEntry {
  name: string
  viewport: Viewport
  scheme: "light" | "dark"
  locale: "zh-CN" | "en-US"
  reduce: boolean
  animation: boolean
}

let fixture: Fixture
let machineId = ""
let auditTotal = 0

const CASES: CaseEntry[] = [
  { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light", locale: "zh-CN", reduce: false, animation: true },
  { name: "desktop-dark-en", viewport: DESKTOP, scheme: "dark", locale: "en-US", reduce: false, animation: false },
  { name: "mobile-light-zh", viewport: MOBILE, scheme: "light", locale: "zh-CN", reduce: false, animation: false },
  { name: "mobile-dark-en", viewport: MOBILE, scheme: "dark", locale: "en-US", reduce: true, animation: true },
]

function api(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return fetch(`http://127.0.0.1:${fixture.running.port}${requestPath}`, {
    method,
    headers: payload === undefined ? {} : { "content-type": "application/json" },
    body: payload,
  }).then(async (response) => {
    const text = await response.text()
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: response.status, text, json }
  })
}

async function setLanguage(locale: "zh-CN" | "en-US"): Promise<void> {
  const reply = await api("POST", "/api/v1/settings", { values: { language: locale } })
  assert.equal(reply.status, 200, `set language ${locale}: ${reply.text}`)
}

async function setReducedMotion(page: PageContext, entry: CaseEntry): Promise<void> {
  const features = [
    { name: "prefers-color-scheme", value: entry.scheme },
    { name: "hover", value: entry.viewport.mobile ? "none" : "hover" },
    { name: "pointer", value: entry.viewport.mobile ? "coarse" : "fine" },
    { name: "prefers-reduced-motion", value: entry.reduce ? "reduce" : "no-preference" },
  ]
  await page.devtools.send("Emulation.setEmulatedMedia", { media: "", features }, page.sessionId)
}

async function click(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing selector ' + ${JSON.stringify(selector)})
    node.click()
    return true
  })()`)
}

async function pressEnter(page: PageContext): Promise<void> {
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: "\r", unmodifiedText: "\r" }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, page.sessionId)
}

async function openMachines(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector('[data-work-open="machines"]')
    if (!node) throw new Error('missing machines entry')
    node.click()
    return true
  })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="machines"]').hidden && Boolean(document.getElementById('machines-list'))`, 20_000)
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; panel: number; detail: number; cards: number }>(`(() => {
    const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth
    const panel = document.getElementById('machines-panel')
    const detail = document.getElementById('machines-detail')
    let cards = 0
    for (const card of document.querySelectorAll('.machine-card')) {
      for (const row of card.querySelectorAll('.machine-metrics, .machine-card-top, .machine-desc, .machine-meta')) {
        const rect = row.getBoundingClientRect()
        const host = card.getBoundingClientRect()
        if (rect.left < host.left - 1 || rect.right > host.right + 1) cards += 1
      }
    }
    return {
      doc,
      panel: panel ? panel.scrollWidth - panel.clientWidth : 0,
      detail: detail && !detail.hidden ? detail.scrollWidth - detail.clientWidth : 0,
      cards,
    }
  })()`)
  assert.ok(facts.doc <= 1, `${label}: document overflows by ${facts.doc}px`)
  assert.ok(facts.panel <= 1, `${label}: machines panel overflows by ${facts.panel}px`)
  assert.ok(facts.detail <= 1, `${label}: machines detail overflows by ${facts.detail}px`)
  assert.equal(facts.cards, 0, `${label}: card content overflows its card`)
}

async function waitCardMetrics(page: PageContext, id: string, label: string): Promise<void> {
  const labelPrefix = `document.querySelector('.machine-row[data-machine-id="${id}"]')`
  await page.waitFor(`Boolean(${labelPrefix}) && ${labelPrefix}.querySelector('.machine-metrics').dataset.metricsState === 'ready'`, 20_000)
  await page.waitFor(`(() => {
    const row = ${labelPrefix}
    const values = Array.from(row.querySelectorAll('.machine-metric-value')).map((node) => node.getAttribute('aria-label') || '')
    return values.length === 4 && values.every((text) => text !== '—' && text !== '') && /\\d+%/.test(values[0]) && /\\d+%/.test(values[1]) && /\\d+ (B|KB|MB)\\/s/.test(values[2]) && /\\d+ (B|KB|MB)\\/s/.test(values[3])
  })()`, 20_000)
  const facts = await page.evaluate<{ values: string[]; labels: string[]; state: string }>(`(() => {
    const row = ${labelPrefix}
    return {
      state: row.querySelector('.machine-metrics').dataset.metricsState,
      labels: Array.from(row.querySelectorAll('.machine-metric-label')).map((node) => node.textContent || ''),
      values: Array.from(row.querySelectorAll('.machine-metric-value')).map((node) => node.getAttribute('aria-label') || ''),
    }
  })()`)
  assert.equal(facts.values.length, 4, `${label}: four metric values`)
  assert.match(facts.values[0] ?? "", /^\d+%/, `${label}: cpu percent ${facts.values[0]}`)
  assert.match(facts.values[1] ?? "", /^\d+%/, `${label}: memory percent ${facts.values[1]}`)
  assert.match(facts.values[2] ?? "", /^\d+ (B|KB|MB)\/s/, `${label}: down rate ${facts.values[2]}`)
  assert.match(facts.values[3] ?? "", /^\d+ (B|KB|MB)\/s/, `${label}: up rate ${facts.values[3]}`)
  assert.ok(facts.labels.some((text) => text === "CPU"), `${label}: cpu label`)
  assert.ok(facts.labels.some((text) => text === "内存" || text === "Mem"), `${label}: memory label`)
  assert.ok(facts.labels.some((text) => text === "下行" || text === "Down"), `${label}: down label`)
  assert.ok(facts.labels.some((text) => text === "上行" || text === "Up"), `${label}: up label`)
}

async function installMetricsMock(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    if (window.__metricsMockFetchInstalled === true) {
      window.__metricsMock.active = true
      return true
    }
    window.__metricsMockFetchInstalled = true
    window.__metricsMock = { active: false }
    const original = window.fetch.bind(window)
    const machineId = ${JSON.stringify(machineId)}
    const payloadFor = (url) => {
      const local = url.includes('/machines/local/metrics')
      const remote = url.includes('/machines/' + machineId + '/metrics')
      if (!local && !remote) return null
      return {
        machineId: local ? 'local' : machineId,
        generatedAt: new Date().toISOString(),
        ttlMs: 800,
        available: true,
        sampledAt: new Date().toISOString(),
        cpuPercent: local ? 11.4 : 33.2,
        memUsedBytes: 68 * 1024 * 1024,
        memTotalBytes: 128 * 1024 * 1024,
        memPercent: local ? 22.3 : 44.6,
        netRxBps: local ? 1024 * 1024 * 2 : 1024 * 1024 * 3,
        netTxBps: local ? 1024 * 100 : 1024 * 40,
        error: null,
      }
    }
    window.fetch = async (...args) => {
      const input = args[0]
      const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '')
      if (window.__metricsMock.active && /\\/api\\/v1\\/machines\\/[^/]+\\/metrics(?:\\?|$)/.test(url)) {
        const payload = payloadFor(url)
        if (payload) {
          return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      }
      return original(...args)
    }
    return true
  })()`)
}

async function captureMetricAnimation(page: PageContext, entry: CaseEntry): Promise<void> {
  await installMetricsMock(page)
  const facts = await page.evaluate<any>(`(async () => {
    window.__metricsMock.active = true
    const row = document.querySelector('.machine-row[data-machine-id="local"]')
    const remote = document.querySelector('.machine-row[data-machine-id="${machineId}"]')
    const card = row.querySelector('.machine-card')
    const cpuValue = row.querySelector('.machine-metric[data-metric="cpu"] .machine-metric-value')
    const remoteDown = remote.querySelector('.machine-metric[data-metric="down"] .machine-metric-value')
    const start = card.getBoundingClientRect()
    let maxDrift = 0
    let sawRolling = 0
    let sawWheel = 0
    let sawMask = false
    let settled = false
    const t0 = performance.now()
    while (performance.now() - t0 < 12000) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      const rect = card.getBoundingClientRect()
      maxDrift = Math.max(maxDrift, Math.abs(rect.x - start.x) + Math.abs(rect.y - start.y) + Math.abs(rect.width - start.width) + Math.abs(rect.height - start.height))
      const rolling = Array.from(row.querySelectorAll('.machine-metric-value .num-cell.is-rolling'))
      sawRolling = Math.max(sawRolling, rolling.length)
      sawWheel = Math.max(sawWheel, row.querySelectorAll('.machine-metric-value .num-wheel').length)
      for (const cell of rolling) {
        const style = getComputedStyle(cell)
        if (/linear-gradient/.test(style.maskImage || style.webkitMaskImage || '')) sawMask = true
      }
      const cpuText = cpuValue.getAttribute('aria-label') || ''
      const downText = remoteDown.getAttribute('aria-label') || ''
      if (performance.now() - t0 > 300 && cpuText.includes('11%') && downText.includes('3 MB/s') && rolling.length === 0) {
        settled = true
        break
      }
    }
    return {
      settled,
      sawRolling,
      sawWheel,
      sawMask,
      maxDrift,
      finalRolling: row.querySelectorAll('.machine-metric-value .num-cell.is-rolling').length,
      finalWheels: row.querySelectorAll('.machine-metric-value .num-wheel').length,
      cpuText: cpuValue.getAttribute('aria-label') || '',
      memText: row.querySelector('.machine-metric[data-metric="mem"] .machine-metric-value').getAttribute('aria-label') || '',
      downText: remoteDown.getAttribute('aria-label') || '',
      upText: remote.querySelector('.machine-metric[data-metric="up"] .machine-metric-value').getAttribute('aria-label') || '',
    }
  })()`)
  if (entry.reduce) {
    assert.equal(facts.finalRolling, 0, `${entry.name}: reduced motion leaves no rolling cells`)
    assert.equal(facts.finalWheels, 0, `${entry.name}: reduced motion leaves no wheels`)
    assert.equal(facts.sawMask, false, `${entry.name}: reduced motion paints no fade mask`)
  } else {
    assert.equal(facts.settled, true, `${entry.name}: metrics animation settles on target`)
    assert.ok(facts.sawRolling > 0, `${entry.name}: metric number uses rolling cells`)
    assert.ok(facts.sawWheel > 0, `${entry.name}: metric number uses digit wheels`)
    assert.equal(facts.sawMask, true, `${entry.name}: rolling cells reuse the tok/s fade mask`)
    assert.ok(facts.maxDrift <= 0.05, `${entry.name}: metric card layout drift ${facts.maxDrift}px`)
  }
  assert.equal(facts.cpuText, "11%", `${entry.name}: cpu settled`)
  assert.equal(facts.memText.includes("22%"), true, `${entry.name}: memory settled ${facts.memText}`)
  assert.equal(facts.downText, "3 MB/s", `${entry.name}: down settled`)
  assert.equal(facts.upText, "40 KB/s", `${entry.name}: up settled`)
  await page.evaluate(`window.__metricsMock.active = false`)
}

async function verifyAudit(page: PageContext, entry: CaseEntry): Promise<void> {
  await click(page, `.machine-row[data-machine-id="${machineId}"] .machine-card-main`)
  await page.waitFor(`(() => {
    const detail = document.getElementById('machines-detail')
    return detail && !detail.hidden && Boolean(detail.querySelector('.machine-detail')) && Boolean(detail.querySelector('.machine-audit-toggle'))
  })()`, 15_000)
  const initial = await page.evaluate<any>(`(() => {
    const detail = document.getElementById('machines-detail')
    const toggle = detail.querySelector('.machine-audit-toggle')
    const list = detail.querySelector('#machine-audit-list')
    return {
      rows: detail.querySelectorAll('#machine-audit-list .machine-audit-row').length,
      count: detail.querySelector('.machine-audit-count')?.textContent || '',
      expanded: toggle.getAttribute('aria-expanded'),
      controls: toggle.getAttribute('aria-controls'),
      listId: list ? list.id : '',
      button: toggle.textContent || '',
      heading: detail.querySelector('.machine-detail-section-head .machine-detail-section-title')?.textContent || '',
      total: ${auditTotal},
    }
  })()`)
  assert.equal(initial.rows, 3, `${entry.name}: audit default shows three rows`)
  assert.equal(initial.expanded, "false")
  assert.equal(initial.controls, "machine-audit-list")
  assert.equal(initial.listId, "machine-audit-list")
  assert.equal(initial.heading, entry.locale === "zh-CN" ? "审计" : "Audit")
  assert.equal(initial.count, entry.locale === "zh-CN" ? `共 ${auditTotal} 条` : `${auditTotal} total`)
  assert.equal(initial.button, entry.locale === "zh-CN" ? `查看全部（${auditTotal}）` : `Show all (${auditTotal})`)
  await page.evaluate(`(async () => {
    document.querySelector('.machine-audit-toggle').scrollIntoView({ block: 'center' })
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 80))))
  })()`)
  await page.screenshot(path.join(SHOTS, `machine-audit-collapsed-${entry.name}.png`))
  await page.evaluate(`document.querySelector('.machine-audit-toggle').focus()`)
  await pressEnter(page)
  await page.waitFor(`(() => {
    const detail = document.getElementById('machines-detail')
    const toggle = detail.querySelector('.machine-audit-toggle')
    return toggle.getAttribute('aria-expanded') === 'true' && detail.querySelectorAll('#machine-audit-list .machine-audit-row').length === ${auditTotal}
  })()`, 15_000)
  const expanded = await page.evaluate<any>(`(() => {
    const detail = document.getElementById('machines-detail')
    const toggle = detail.querySelector('.machine-audit-toggle')
    return {
      rows: detail.querySelectorAll('#machine-audit-list .machine-audit-row').length,
      expanded: toggle.getAttribute('aria-expanded'),
      button: toggle.textContent || '',
      focus: Boolean(document.activeElement && document.activeElement.classList.contains('machine-audit-toggle')),
      heads: Array.from(detail.querySelectorAll('#machine-audit-list .machine-audit-row')).every((row) => Boolean(row.querySelector('.machine-audit-head'))),
      text: detail.querySelector('#machine-audit-list')?.innerText || '',
    }
  })()`)
  assert.equal(expanded.rows, auditTotal, `${entry.name}: expanded audit shows every record`)
  assert.equal(expanded.expanded, "true")
  assert.equal(expanded.button, entry.locale === "zh-CN" ? "收起" : "Collapse")
  assert.equal(expanded.focus, true, `${entry.name}: keyboard focus stays on the audit toggle after expanding`)
  assert.equal(expanded.heads, true)
  assert.match(expanded.text, /tool:bash|tool:edit|工具/u)
  await assertNoOverflow(page, `${entry.name} expanded audit`)
  await page.evaluate(`(async () => {
    document.querySelector('#machine-audit-list').closest('.machine-detail-section').scrollIntoView({ block: 'start' })
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 80))))
  })()`)
  await page.screenshot(path.join(SHOTS, `machine-audit-expanded-${entry.name}.png`))
  await pressEnter(page)
  await page.waitFor(`(() => {
    const detail = document.getElementById('machines-detail')
    const toggle = detail.querySelector('.machine-audit-toggle')
    return toggle.getAttribute('aria-expanded') === 'false' && detail.querySelectorAll('#machine-audit-list .machine-audit-row').length === 3
  })()`, 10_000)
  const collapsed = await page.evaluate<any>(`(() => {
    const toggle = document.querySelector('.machine-audit-toggle')
    return {
      focus: Boolean(document.activeElement && document.activeElement.classList.contains('machine-audit-toggle')),
      button: toggle.textContent || '',
    }
  })()`)
  assert.equal(collapsed.focus, true, `${entry.name}: keyboard focus stays after collapsing`)
  assert.equal(collapsed.button, entry.locale === "zh-CN" ? `查看全部（${auditTotal}）` : `Show all (${auditTotal})`)
}

async function verifyCase(entry: CaseEntry): Promise<void> {
  await setLanguage(entry.locale)
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, entry.viewport, entry.scheme)
  try {
    await setReducedMotion(page, entry)
    if (entry.viewport.mobile) {
      await page.devtools.send(
        "Emulation.setDeviceMetricsOverride",
        { width: entry.viewport.width, height: entry.viewport.height, deviceScaleFactor: entry.viewport.dpr ?? 1, mobile: true },
        page.sessionId,
      )
    }
    await openMachines(page)
    await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="local"]')) && Boolean(document.querySelector('.machine-row[data-machine-id="${machineId}"]'))`, 20_000)
    await waitCardMetrics(page, "local", `${entry.name} local`)
    await waitCardMetrics(page, machineId, `${entry.name} remote`)
    await assertNoOverflow(page, `${entry.name} machines list`)
    await page.screenshot(path.join(SHOTS, `machines-metrics-${entry.name}.png`))
    if (entry.animation) await captureMetricAnimation(page, entry)
    await verifyAudit(page, entry)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], `${entry.name}: no console errors`)
  } finally {
    await page.close()
  }
}

before(async () => {
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-machine-metrics-e2e-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-machine-metrics-e2e-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-machine-metrics-e2e-chrome-"))
  mkdirSync(SHOTS, { recursive: true })
  seedFakePiAuth(root, llm.url)
  const running = await startServer({
    root,
    agent: "machine-metrics-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: {
      ...process.env,
      PI_DURABLE_BASE_URL: llm.url,
      PI_DURABLE_API_KEY: "test-key",
    },
  })
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  fixture = { running, root, workspace, profile, sshd, llm, chrome, devtools, url: `http://127.0.0.1:${running.port}/` }
  const created = await api("POST", "/api/v1/machines", {
    name: "gpu-audit-box",
    host: "127.0.0.1",
    port: sshd.port,
    username: "root",
    auth: { type: "key", privateKey: sshd.clientKey },
    tags: ["gpu"],
  })
  assert.equal(created.status, 201, created.text)
  machineId = String(created.json.id)
  const scanned = await api("POST", `/api/v1/machines/${machineId}/test`)
  assert.equal(scanned.status, 200, scanned.text)
  const trusted = await api("POST", `/api/v1/machines/${machineId}/trust`, { fingerprint: scanned.json.fingerprint })
  assert.equal(trusted.status, 200, trusted.text)
  const tested = await api("POST", `/api/v1/machines/${machineId}/test`)
  assert.equal(tested.status, 200, tested.text)
  assert.equal(tested.json.state, "online")
  const db = fixture.running.ctx.memory.handle()
  if (db === undefined) throw new Error("memory database is unavailable")
  const insert = db.prepare("INSERT INTO machine_audit(ts, machine_id, actor, action, detail_json, ok) VALUES (?, ?, ?, ?, ?, ?)")
  for (let index = 0; index < 31; index += 1) {
    insert.run(
      new Date(Date.now() - index * 1000).toISOString(),
      machineId,
      `focus:foc-metrics-${index % 3}`,
      index % 2 === 0 ? "tool:bash" : "tool:edit",
      JSON.stringify({ roleId: `role-metrics-${index % 2}`, index }),
      index % 7 === 0 ? 0 : 1,
    )
  }
  const audit = await api("GET", `/api/v1/machines/${machineId}/audit?limit=500`)
  assert.equal(audit.status, 200, audit.text)
  auditTotal = Number(audit.json.total)
  assert.ok(auditTotal >= 35, `seeded audit total ${auditTotal}`)
  assert.equal(audit.json.items.length, auditTotal)
})

after(async () => {
  await setLanguage("zh-CN").catch(() => {})
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  fixture.sshd.dispose()
  await fixture.llm.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
})

test("machine cards show rolling cpu/memory/network metrics and machine detail keeps audit compact yet complete", { timeout: 180_000 }, async () => {
  for (const entry of CASES) await verifyCase(entry)
})

test("expanded long audit lists virtualize rows while keeping the newest and oldest records reachable", { timeout: 60_000 }, async () => {
  const db = fixture.running.ctx.memory.handle()
  if (db === undefined) throw new Error("memory database is unavailable")
  const insert = db.prepare("INSERT INTO machine_audit(ts, machine_id, actor, action, detail_json, ok) VALUES (?, ?, ?, ?, ?, ?)")
  for (let index = 0; index < 21; index += 1) {
    insert.run(
      new Date(Date.now() - (100 + index) * 1000).toISOString(),
      machineId,
      `focus:foc-virtual-${index}`,
      "tool:read",
      JSON.stringify({ index }),
      1,
    )
  }
  const all = await api("GET", `/api/v1/machines/${machineId}/audit?limit=500`)
  assert.equal(all.status, 200, all.text)
  const total = Number(all.json.total)
  assert.ok(total > 40, `long audit total ${total}`)
  const firstId = String(all.json.items[0].id)
  const lastId = String(all.json.items[total - 1].id)
  await setLanguage("zh-CN")
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await setReducedMotion(page, CASES[0])
    await openMachines(page)
    await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="${machineId}"]'))`, 20_000)
    await click(page, `.machine-row[data-machine-id="${machineId}"] .machine-card-main`)
    await page.waitFor(`Boolean(document.querySelector('#machines-detail .machine-audit-toggle'))`, 15_000)
    await click(page, ".machine-audit-toggle")
    await page.waitFor(`(() => {
      const detail = document.getElementById('machines-detail')
      const list = detail.querySelector('#machine-audit-list')
      const toggle = detail.querySelector('.machine-audit-toggle')
      return toggle.getAttribute('aria-expanded') === 'true' && list.classList.contains('is-virtualized') && detail.querySelector('.machine-audit-row[data-audit-id="${firstId}"]') !== null
    })()`, 15_000)
    const mounted = await page.evaluate<any>(`(() => {
      const list = document.querySelector('#machine-audit-list')
      return {
        rows: list.querySelectorAll('.machine-audit-row').length,
        spacer: list.querySelectorAll('.virtual-list-spacer').length,
        count: document.querySelector('.machine-audit-count')?.textContent || '',
        total: ${total},
      }
    })()`)
    assert.ok(mounted.rows > 0 && mounted.rows < total, `virtualized rows ${mounted.rows} of ${total}`)
    assert.ok(mounted.spacer > 0, "virtual list renders spacers")
    assert.equal(mounted.count, `共 ${total} 条`)
    await page.evaluate(`(() => {
      const list = document.querySelector('#machine-audit-list')
      let node = list.parentElement
      while (node && !/auto|scroll|overlay/.test(getComputedStyle(node).overflowY)) node = node.parentElement
      const scroller = node || document.getElementById('machines-detail')
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event('scroll'))
      return true
    })()`)
    await page.waitFor(`Boolean(document.querySelector('#machine-audit-list .machine-audit-row[data-audit-id="${lastId}"]'))`, 10_000)
    const atBottom = await page.evaluate<any>(`(() => {
      const list = document.querySelector('#machine-audit-list')
      return { rows: list.querySelectorAll('.machine-audit-row').length, first: Boolean(list.querySelector('.machine-audit-row[data-audit-id="${firstId}"]')), last: Boolean(list.querySelector('.machine-audit-row[data-audit-id="${lastId}"]')) }
    })()`)
    assert.ok(atBottom.rows > 0 && atBottom.rows < total)
    assert.equal(atBottom.last, true)
    await page.evaluate(`document.querySelector('.machine-audit-toggle').click()`)
    await page.waitFor(`(() => {
      const detail = document.getElementById('machines-detail')
      const list = detail.querySelector('#machine-audit-list')
      return !list.classList.contains('is-virtualized') && list.querySelectorAll('.machine-audit-row').length === 3
    })()`, 10_000)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  } finally {
    await page.close()
  }
})

async function installPollProbe(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    window.__pollProbe = { localMode: 'ok', log: [], active: {}, maxActive: {}, seq: 0 }
    const original = window.fetch.bind(window)
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const handle = (url) => {
      const local = url.includes('/machines/local/metrics')
      const remote = url.includes('/machines/${machineId}/metrics')
      if (!local && !remote) return null
      const key = local ? 'local' : 'remote'
      const probe = window.__pollProbe
      const entry = { key, started: performance.now(), ended: 0, outcome: 'pending' }
      probe.log.push(entry)
      probe.active[key] = (probe.active[key] || 0) + 1
      probe.maxActive[key] = Math.max(probe.maxActive[key] || 0, probe.active[key])
      return (async () => {
        await wait(remote ? 1400 : 20)
        probe.active[key] -= 1
        entry.ended = performance.now()
        if (local && probe.localMode === 'fail') {
          entry.outcome = 'fail'
          return new Response(JSON.stringify({ machineId: 'local', generatedAt: new Date().toISOString(), ttlMs: 800, available: false, sampledAt: null, cpuPercent: null, memUsedBytes: null, memTotalBytes: null, memPercent: null, netRxBps: null, netTxBps: null, error: 'OFFLINE' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        entry.outcome = 'ok'
        probe.seq += 1
        return new Response(JSON.stringify({ machineId: local ? 'local' : '${machineId}', generatedAt: new Date().toISOString(), ttlMs: 800, available: true, sampledAt: new Date().toISOString(), cpuPercent: local ? 20 + (probe.seq % 30) : 55, memUsedBytes: 1024, memTotalBytes: 2048, memPercent: 50, netRxBps: 1024, netTxBps: 2048, error: null }), { status: 200, headers: { 'content-type': 'application/json' } })
      })()
    }
    window.fetch = async (...args) => {
      const input = args[0]
      const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '')
      if (url.includes('/api/v1/machines/') && url.includes('/metrics')) {
        const reply = handle(url)
        if (reply) return reply
      }
      return original(...args)
    }
    return true
  })()`)
}

async function pollProbe(page: PageContext): Promise<any> {
  return await page.evaluate<any>(`JSON.parse(JSON.stringify(window.__pollProbe))`)
}

async function verifyMetricCadence(page: PageContext): Promise<void> {
  await page.waitFor(`(() => { const p = window.__pollProbe; return p && p.log.filter((e) => e.key === 'local' && e.outcome === 'ok').length >= 4 })()`, 7000)
  await page.waitFor(`(() => { const p = window.__pollProbe; return p && p.log.filter((e) => e.key === 'remote').length >= 2 })()`, 7000)
  const probe = await pollProbe(page)
  const local = probe.log.filter((entry: any) => entry.key === "local").slice(0, 4)
  const gaps = local.slice(1).map((entry: any, index: number) => entry.started - local[index].started)
  const average = gaps.reduce((total: number, gap: number) => total + gap, 0) / gaps.length
  assert.ok(average >= 800 && average <= 1500, `local metrics average gap ${average}ms stays near one second`)
  assert.equal(probe.maxActive.local, 1, "local requests never overlap")
  assert.equal(probe.maxActive.remote, 1, "remote requests never stack while ssh is sampling")
  const remote = probe.log.filter((entry: any) => entry.key === "remote")
  assert.ok(remote.length >= 2)
  assert.ok(remote[1].started >= remote[0].ended - 20, "a slow remote sample is never overlapped by the next one")
}

async function verifyFailureBackoff(page: PageContext): Promise<void> {
  const before = await page.evaluate<any>(`(() => {
    const row = document.querySelector('.machine-row[data-machine-id="local"]')
    return {
      value: row.querySelector('.machine-metric[data-metric="cpu"] .machine-metric-value').getAttribute('aria-label') || '',
      count: window.__pollProbe.log.filter((e) => e.key === 'local').length,
    }
  })()`)
  await page.evaluate(`(() => { window.__pollProbe.localMode = 'fail'; return true })()`)
  await page.waitFor(`(() => {
    const probe = window.__pollProbe
    const entries = probe.log.filter((e) => e.key === 'local')
    const row = document.querySelector('.machine-row[data-machine-id="local"]')
    return entries.length > ${before.count} && entries[entries.length - 1].outcome === 'fail' && row.querySelector('.machine-metrics').dataset.metricsStale === 'true'
  })()`, 4000)
  const failed = await page.evaluate<any>(`(() => {
    const entries = window.__pollProbe.log.filter((e) => e.key === 'local')
    const row = document.querySelector('.machine-row[data-machine-id="local"]')
    return {
      value: row.querySelector('.machine-metric[data-metric="cpu"] .machine-metric-value').getAttribute('aria-label') || '',
      started: entries[entries.length - 1].started,
      count: entries.length,
      state: row.querySelector('.machine-metrics').dataset.metricsState || '',
    }
  })()`)
  assert.equal(failed.value, before.value, "a failed refresh keeps the last good metric value")
  assert.equal(failed.state, "ready")
  await new Promise((resolve) => setTimeout(resolve, 1300))
  const held = await page.evaluate<any>(`window.__pollProbe.log.filter((e) => e.key === 'local').length`)
  assert.equal(held, failed.count, "failure backoff skips the next one-second poll")
  await page.evaluate(`(() => { window.__pollProbe.localMode = 'ok'; return true })()`)
  await page.waitFor(`!document.querySelector('.machine-row[data-machine-id="local"] .machine-metrics').dataset.metricsStale`, 5000)
  const recovered = await page.evaluate<any>(`(() => {
    const entries = window.__pollProbe.log.filter((e) => e.key === 'local')
    const last = entries[entries.length - 1]
    return { started: last.started, outcome: last.outcome, count: entries.length }
  })()`)
  assert.equal(recovered.outcome, "ok")
  assert.ok(recovered.count > failed.count, "the backed-off item retries after the window")
  const gap = recovered.started - failed.started
  assert.ok(gap >= 1700 && gap <= 5000, `retry gap ${gap}ms follows the two-second backoff`)
}

async function verifyVisibilityPause(page: PageContext): Promise<void> {
  const before = await page.evaluate<any>(`(() => {
    window.__visibilityProbe = 'hidden'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__visibilityProbe })
    document.dispatchEvent(new Event('visibilitychange'))
    return window.__pollProbe.log.length
  })()`)
  await new Promise((resolve) => setTimeout(resolve, 2200))
  const hidden = await page.evaluate<any>(`({ count: window.__pollProbe.log.length, visibility: document.visibilityState })`)
  assert.equal(hidden.visibility, "hidden")
  assert.equal(hidden.count, before, "a hidden tab stops issuing metric requests")
  const resumed = await page.evaluate<any>(`(() => {
    window.__visibilityProbe = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    return window.__pollProbe.log.length
  })()`)
  await page.waitFor(`window.__pollProbe.log.length > ${resumed}`, 3000)
  const after = await pollProbe(page)
  assert.equal(after.maxActive.local, 1)
  assert.equal(after.maxActive.remote, 1)
}

test("machine metrics poll near one second without request stacking, pause hidden and preserve old values through backoff", { timeout: 45_000 }, async () => {
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await page.waitFor(`Boolean(document.querySelector('[data-work-open="machines"]'))`, 15_000)
    await installPollProbe(page)
    await openMachines(page)
    await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="local"]')) && Boolean(document.querySelector('.machine-row[data-machine-id="${machineId}"]'))`, 20_000)
    await verifyMetricCadence(page)
    await verifyFailureBackoff(page)
    await verifyVisibilityPause(page)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  } finally {
    await page.close()
  }
})
