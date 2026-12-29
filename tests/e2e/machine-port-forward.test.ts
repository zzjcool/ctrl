import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { createServer as createHttpServer, type Server as HttpServer } from "node:http"
import net from "node:net"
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
const SHOTS = "/tmp/ctrl-port-forward-shots"
const TARGET_TEXT = "hello-port-forward"
const RESERVED_PORT = 7333

interface CaseEntry {
  name: string
  viewport: Viewport
  scheme: "light" | "dark"
  locale: "zh-CN" | "en-US"
}

interface ForwardRow {
  id: string
  name: string
  local: string
  localPort: number
  target: string
  state: string
  stateText: string
  auto: boolean | null
  autoDisabled: boolean | null
  errorHidden: boolean | null
  errorText: string
  errorVisible: boolean
  errorRole: string
  hasStart: boolean
  hasStop: boolean
  startHidden: boolean | null
  stopHidden: boolean | null
  hasCopy: boolean
  hasEdit: boolean
  hasDelete: boolean
}

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  tempHome: string
  sshd: SshdFixture
  llm: FakeLlm
  targetServer: HttpServer
  targetPort: number
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  url: string
}

const CASES: CaseEntry[] = [
  { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light", locale: "zh-CN" },
  { name: "desktop-dark-en", viewport: DESKTOP, scheme: "dark", locale: "en-US" },
  { name: "mobile-light-zh", viewport: MOBILE, scheme: "light", locale: "zh-CN" },
  { name: "mobile-dark-en", viewport: MOBILE, scheme: "dark", locale: "en-US" },
]

const COPY = {
  "zh-CN": {
    title: "端口转发",
    add: "新增转发",
    empty: "还没有端口转发。",
    note: "仅 ctrl 本机 127.0.0.1 可访问，目标地址按目标机器视角解析。",
    fields: ["名称", "本地端口", "目标地址", "目标端口"],
    autoStart: "自动启动",
    autoPort: "自动",
    save: "保存",
    cancel: "取消",
    copy: "复制",
    start: "启动",
    stop: "停止",
    edit: "编辑",
    del: "删除",
    stateStopped: "已停止",
    stateRunning: "运行中",
    stateError: "错误",
  },
  "en-US": {
    title: "Port forwards",
    add: "Add forward",
    empty: "No port forwards yet.",
    note: "Reachable only on ctrl's 127.0.0.1; targets resolve from the remote machine.",
    fields: ["Label", "Local port", "Target host", "Target port"],
    autoStart: "Auto-start",
    autoPort: "Auto",
    save: "Save",
    cancel: "Cancel",
    copy: "Copy",
    start: "Start",
    stop: "Stop",
    edit: "Edit",
    del: "Delete",
    stateStopped: "Stopped",
    stateRunning: "Running",
    stateError: "Error",
  },
} as const

let fixture: Fixture
let machineId = ""
const testMachineIds = new Set<string>()

function api(method: string, requestPath: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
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

async function click(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing selector ' + ${JSON.stringify(selector)})
    node.click()
    return true
  })()`)
}

async function setField(page: PageContext, selector: string, value: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing field ' + ${JSON.stringify(selector)})
    node.value = ${JSON.stringify(value)}
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
}

async function readValue(page: PageContext, selector: string): Promise<string> {
  return await page.evaluate<string>(`document.querySelector(${JSON.stringify(selector)})?.value || ''`)
}

async function waitRowState(page: PageContext, wanted: string, timeoutMs = 15_000): Promise<void> {
  await page.waitFor(`(() => {
    const row = document.querySelector('#machine-forwards .machine-forward-row[data-forward-id]')
    return Boolean(row) && row.querySelector('.machine-forward-state')?.dataset.state === ${JSON.stringify(wanted)}
  })()`, timeoutMs)
}

async function readRow(page: PageContext): Promise<ForwardRow | null> {
  return await page.evaluate<ForwardRow | null>(`(() => {
    const row = document.querySelector('#machine-forwards .machine-forward-row[data-forward-id]')
    if (!row) return null
    const local = row.querySelector('.machine-forward-local')?.textContent || ''
    const portText = local.slice(local.lastIndexOf(':') + 1)
    const state = row.querySelector('.machine-forward-state')
    const auto = row.querySelector('.machine-forward-autostart')
    const errorNode = row.querySelector('.machine-forward-error')
    const start = row.querySelector('.machine-forward-start')
    const stop = row.querySelector('.machine-forward-stop')
    return {
      id: row.dataset.forwardId || '',
      name: row.querySelector('.machine-forward-name')?.textContent || '',
      local,
      localPort: Number(portText),
      target: row.querySelector('.machine-forward-target')?.textContent || '',
      state: state?.dataset.state || '',
      stateText: (state?.textContent || '').trim(),
      auto: auto ? auto.checked : null,
      autoDisabled: auto ? auto.disabled : null,
      errorHidden: errorNode ? errorNode.hidden : null,
      errorText: (errorNode?.textContent || '').trim(),
      errorVisible: errorNode ? errorNode.getClientRects().length > 0 : false,
      errorRole: errorNode?.getAttribute('role') || '',
      hasStart: Boolean(start),
      hasStop: Boolean(stop),
      startHidden: start ? start.hidden : null,
      stopHidden: stop ? stop.hidden : null,
      hasCopy: Boolean(row.querySelector('.machine-forward-copy')),
      hasEdit: Boolean(row.querySelector('.machine-forward-edit')),
      hasDelete: Boolean(row.querySelector('.machine-forward-delete')),
    }
  })()`)
}

async function formFacts(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const form = document.querySelector('#machine-forwards .machine-forward-form')
    if (!form) return null
    const auto = form.querySelector('.machine-forward-auto-start')
    return {
      ariaLabel: form.getAttribute('aria-label') || '',
      label: form.querySelector('.machine-forward-label')?.value || '',
      localPort: form.querySelector('.machine-forward-local-port')?.value || '',
      targetHost: form.querySelector('.machine-forward-target-host')?.value || '',
      targetPort: form.querySelector('.machine-forward-target-port')?.value || '',
      autoStart: auto ? auto.checked : null,
      fieldLabels: Array.from(form.querySelectorAll('.machine-forward-field-label')).map((node) => (node.textContent || '').trim()),
      autoPortText: (form.querySelector('.machine-forward-auto-port')?.textContent || '').trim(),
      saveText: (form.querySelector('.machine-forward-save')?.textContent || '').trim(),
      cancelText: (form.querySelector('.machine-forward-cancel')?.textContent || '').trim(),
      hasAutoPort: Boolean(form.querySelector('.machine-forward-auto-port')),
      hasSave: Boolean(form.querySelector('.machine-forward-save')),
      hasCancel: Boolean(form.querySelector('.machine-forward-cancel')),
    }
  })()`)
}

async function waitForValue<T>(probe: () => Promise<T | null>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown = null
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value !== null) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${label} timed out: ${String(last)}`)
}

async function fetchForward(port: number, label: string): Promise<string> {
  const deadline = Date.now() + 10_000
  let lastError = ""
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) })
      const text = await response.text()
      if (response.ok && text === TARGET_TEXT) return text
      lastError = `status ${response.status}: ${text}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${label}: forward on ${port} did not return ${TARGET_TEXT}: ${lastError}`)
}

function startTargetServer(): Promise<{ server: HttpServer; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createHttpServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
      response.end(TARGET_TEXT)
    })
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      if (port > 0) resolve({ server, port })
      else reject(new Error("target server did not bind a port"))
    })
  })
}

async function closeServer(server: HttpServer | net.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
}

function listenPort(port = 0): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      const address = server.address()
      const bound = typeof address === "object" && address !== null ? address.port : 0
      if (bound > 0) resolve({ server, port: bound })
      else reject(new Error("net server did not bind a port"))
    })
  })
}

async function probeFreePort(exclude: number[]): Promise<number> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const held = await listenPort()
    await closeServer(held.server)
    if (held.port !== RESERVED_PORT && !exclude.includes(held.port)) return held.port
  }
  throw new Error("could not probe a distinct free port")
}

async function holdOccupiedPort(exclude: number[]): Promise<{ server: net.Server; port: number; close: () => Promise<void> }> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const held = await listenPort()
    if (held.port !== RESERVED_PORT && !exclude.includes(held.port)) {
      return { server: held.server, port: held.port, close: () => closeServer(held.server) }
    }
    await closeServer(held.server)
  }
  throw new Error("could not hold a distinct occupied port")
}

function tryListen(port: number): Promise<{ ok: true; server: net.Server } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", (error: Error) => resolve({ ok: false, error: error.message }))
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve({ ok: true, server }))
  })
}

async function waitPortReleased(port: number, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let last = ""
  while (Date.now() < deadline) {
    const result = await tryListen(port)
    if (result.ok) {
      await closeServer(result.server)
      return
    }
    last = result.error
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`port ${port} was not released: ${last}`)
}

async function createFixtureMachine(): Promise<string> {
  const created = await api("POST", "/api/v1/machines", {
    name: "forward-box",
    host: "127.0.0.1",
    port: fixture.sshd.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.sshd.clientKey },
  })
  assert.equal(created.status, 201, created.text)
  const id = String(created.json.id)
  testMachineIds.add(id)
  const scanned = await api("POST", `/api/v1/machines/${id}/test`)
  assert.equal(scanned.status, 200, scanned.text)
  assert.equal(typeof scanned.json.fingerprint, "string")
  const trusted = await api("POST", `/api/v1/machines/${id}/trust`, { fingerprint: scanned.json.fingerprint })
  assert.equal(trusted.status, 200, trusted.text)
  const tested = await api("POST", `/api/v1/machines/${id}/test`)
  assert.equal(tested.status, 200, tested.text)
  assert.equal(tested.json.state, "online", tested.text)
  return id
}

function leftoverTestSshPids(): number[] {
  const found: number[] = []
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue
    try {
      const env = readFileSync(`/proc/${entry}/environ`, "utf8")
      if ([...testMachineIds].some((id) => env.includes(`CTRL_PORT_FORWARD_MACHINE=${id}`))) found.push(Number(entry))
    } catch {}
  }
  return found
}

async function cleanupForwards(): Promise<void> {
  const listed = await api("GET", `/api/v1/machines/${machineId}/forwards`)
  if (listed.status !== 200) return
  for (const forward of listed.json.forwards || []) {
    await api("DELETE", `/api/v1/machines/${machineId}/forwards/${encodeURIComponent(String(forward.id))}`)
  }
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

async function openForwardDetail(page: PageContext): Promise<void> {
  await openMachines(page)
  await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="${machineId}"]'))`, 15_000)
  await click(page, `.machine-row[data-machine-id="${machineId}"] .machine-card-main`)
  await page.waitFor(`(() => {
    const detail = document.getElementById('machines-detail')
    return Boolean(detail) && !detail.hidden && Boolean(detail.querySelector('.machine-detail')) && Boolean(detail.querySelector('#machine-forwards'))
  })()`, 20_000)
  await page.waitFor(`Boolean(document.querySelector('#machine-forwards .machine-forwards-empty')) || Boolean(document.querySelector('#machine-forwards .machine-forward-row'))`, 15_000)
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; detail: number; forwards: number }>(`(() => {
    const detail = document.getElementById('machines-detail')
    const forwards = document.getElementById('machine-forwards')
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      detail: detail && !detail.hidden ? detail.scrollWidth - detail.clientWidth : 0,
      forwards: forwards ? forwards.scrollWidth - forwards.clientWidth : 0,
    }
  })()`)
  assert.ok(facts.doc <= 1, `${label}: document overflows by ${facts.doc}px`)
  assert.ok(facts.detail <= 1, `${label}: machine detail overflows by ${facts.detail}px`)
  assert.ok(facts.forwards <= 1, `${label}: forwards section overflows by ${facts.forwards}px`)
}

async function takeShot(page: PageContext, fileName: string, selector: string): Promise<void> {
  await page.evaluate(`(async () => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node) node.scrollIntoView({ block: 'center' })
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 80))))
    return true
  })()`)
  await page.screenshot(path.join(SHOTS, fileName))
}

async function installClipboard(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    window.__copied = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.__copied.push(String(text)) } },
    })
    return true
  })()`)
}

async function copyRowAddress(page: PageContext, expected: string, label: string): Promise<void> {
  await page.evaluate(`window.__copied = []`)
  await click(page, "#machine-forwards .machine-forward-copy")
  await page.waitFor(`Array.isArray(window.__copied) && window.__copied.length > 0 && window.__copied[window.__copied.length - 1] === ${JSON.stringify(expected)}`, 5_000)
  const copied = await page.evaluate<string[]>(`window.__copied.slice()`)
  assert.equal(copied[copied.length - 1], expected, `${label}: copy writes local address`)
  const errorHidden = await page.evaluate<boolean>(`document.querySelector('#machine-forwards .machine-forwards-error')?.hidden === true`)
  assert.equal(errorHidden, true, `${label}: copy shows no section error`)
}

async function assertSectionBasics(page: PageContext, entry: CaseEntry, copy: (typeof COPY)["zh-CN"] | (typeof COPY)["en-US"]): Promise<void> {
  const facts = await page.evaluate<Record<string, any>>(`(() => {
    const section = document.getElementById('machine-forwards')
    const empty = section?.querySelector('.machine-forwards-empty')
    const add = section?.querySelector('.machine-forward-add')
    const error = section?.querySelector('.machine-forwards-error')
    return {
      exists: Boolean(section),
      title: (section?.querySelector('.machine-detail-section-title')?.textContent || '').trim(),
      addText: (add?.textContent || '').trim(),
      emptyText: (empty?.textContent || '').trim(),
      noteText: (section?.querySelector('.machine-detail-note')?.textContent || '').trim(),
      text: section?.innerText || '',
      buttons: Array.from(section ? section.querySelectorAll('button') : []).map((node) => (node.textContent || '').trim()),
      errorHidden: error ? error.hidden : null,
      errorRole: error?.getAttribute('role') || '',
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      width: window.innerWidth,
      height: window.innerHeight,
      dpr: window.devicePixelRatio,
      touchPoints: navigator.maxTouchPoints,
      rows: section ? section.querySelectorAll('.machine-forward-row').length : 0,
    }
  })()`)
  assert.equal(facts.exists, true)
  assert.equal(facts.title, copy.title)
  assert.equal(facts.addText, copy.add)
  assert.equal(facts.emptyText, copy.empty)
  assert.equal(facts.noteText, copy.note)
  assert.equal(facts.errorHidden, true)
  assert.equal(facts.errorRole, "alert")
  assert.equal(facts.dark, entry.scheme === "dark", `${entry.name}: color scheme applied`)
  assert.equal(facts.width, entry.viewport.width, `${entry.name}: viewport width`)
  assert.equal(facts.height, entry.viewport.height, `${entry.name}: viewport height`)
  assert.equal(facts.dpr, entry.viewport.dpr ?? 1, `${entry.name}: device pixel ratio`)
  if (entry.viewport.mobile) assert.ok(facts.touchPoints > 0, `${entry.name}: touch emulation enabled`)
  assert.equal(facts.rows, 0, `${entry.name}: starts with no forwards`)
  const cjk = /[\u4e00-\u9fff]/u
  if (entry.locale === "en-US") {
    assert.equal(cjk.test(facts.title), false, `${entry.name}: English title has no CJK`)
    assert.equal(cjk.test(facts.text), false, `${entry.name}: English forwards section has no CJK`)
    assert.ok(facts.buttons.every((text: string) => !cjk.test(text)), `${entry.name}: English buttons have no CJK`)
  } else {
    assert.match(facts.text, /端口转发|新增转发|还没有端口转发/u)
  }
  await assertNoOverflow(page, `${entry.name} empty state`)
}

async function assertFormMatches(page: PageContext, copy: (typeof COPY)["zh-CN"] | (typeof COPY)["en-US"], expected: { label: string; localPort: string; targetHost: string; targetPort: string; autoStart: boolean; ariaLabel: string }): Promise<void> {
  const facts = await formFacts(page)
  assert.ok(facts, "forward form is open")
  assert.equal(facts.ariaLabel, expected.ariaLabel)
  assert.equal(facts.label, expected.label)
  assert.equal(facts.localPort, expected.localPort)
  assert.equal(facts.targetHost, expected.targetHost)
  assert.equal(facts.targetPort, expected.targetPort)
  assert.equal(facts.autoStart, expected.autoStart)
  assert.deepEqual(facts.fieldLabels, copy.fields)
  assert.equal(facts.autoPortText, copy.autoPort)
  assert.equal(facts.saveText, copy.save)
  assert.equal(facts.cancelText, copy.cancel)
  assert.equal(facts.hasAutoPort, true)
  assert.equal(facts.hasSave, true)
  assert.equal(facts.hasCancel, true)
}

async function addForwardThroughUi(page: PageContext, entry: CaseEntry, copy: (typeof COPY)["zh-CN"] | (typeof COPY)["en-US"]): Promise<ForwardRow> {
  await click(page, "#machine-forwards .machine-forward-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-forwards .machine-forward-form'))`, 10_000)
  await assertFormMatches(page, copy, {
    label: "",
    localPort: "",
    targetHost: "127.0.0.1",
    targetPort: "",
    autoStart: false,
    ariaLabel: copy.add,
  })
  await setField(page, "#machine-forwards .machine-forward-label", "web-ui")
  await setField(page, "#machine-forwards .machine-forward-target-port", String(fixture.targetPort))
  const localBefore = await readValue(page, "#machine-forwards .machine-forward-local-port")
  assert.equal(localBefore, "", `${entry.name}: local port left blank for auto allocation`)
  await click(page, "#machine-forwards .machine-forward-save")
  await page.waitFor(`!document.querySelector('#machine-forwards .machine-forward-form') && Boolean(document.querySelector('#machine-forwards .machine-forward-row[data-forward-id]'))`, 15_000)
  const row = await readRow(page)
  assert.ok(row, `${entry.name}: row created`)
  assert.ok(row.id.length > 0)
  assert.equal(row.name, "web-ui")
  assert.match(row.local, /^127\.0\.0\.1:\d+$/u)
  assert.ok(row.localPort >= 1 && row.localPort <= 65535, `${entry.name}: auto port in range ${row.localPort}`)
  assert.notEqual(row.localPort, RESERVED_PORT, `${entry.name}: auto port skips reserved 7333`)
  assert.equal(row.target, `127.0.0.1:${fixture.targetPort}`)
  assert.equal(row.state, "stopped")
  assert.equal(row.stateText, copy.stateStopped)
  assert.equal(row.auto, false)
  assert.equal(row.errorHidden, true)
  assert.equal(row.hasStart, true)
  assert.equal(row.hasStop, true)
  assert.equal(row.hasCopy, true)
  assert.equal(row.hasEdit, true)
  assert.equal(row.hasDelete, true)
  assert.equal(row.startHidden, false)
  assert.equal(row.stopHidden, true)
  const detail = await api("GET", `/api/v1/machines/${machineId}`)
  assert.equal(detail.status, 200, detail.text)
  const saved = (detail.json.forwards || [])[0]
  assert.ok(saved, `${entry.name}: backend stored forward`)
  assert.equal(saved.label, "web-ui")
  assert.equal(saved.localPort, row.localPort)
  assert.equal(saved.targetHost, "127.0.0.1")
  assert.equal(saved.targetPort, fixture.targetPort)
  assert.equal(saved.autoStart, false)
  await assertNoOverflow(page, `${entry.name} forward list`)
  return row
}

async function startAndVerify(page: PageContext, port: number, label: string): Promise<void> {
  await click(page, "#machine-forwards .machine-forward-start")
  await waitRowState(page, "running")
  const row = await readRow(page)
  assert.ok(row, `${label}: running row remains visible`)
  assert.equal(row.local, `127.0.0.1:${port}`)
  assert.equal(row.startHidden, true)
  assert.equal(row.stopHidden, false)
  assert.equal(await fetchForward(port, label), TARGET_TEXT)
}

async function editToAutoPort(page: PageContext, entry: CaseEntry, copy: (typeof COPY)["zh-CN"] | (typeof COPY)["en-US"], oldPort: number): Promise<number> {
  await click(page, "#machine-forwards .machine-forward-edit")
  await page.waitFor(`Boolean(document.querySelector('#machine-forwards .machine-forward-form'))`, 10_000)
  await assertFormMatches(page, copy, {
    label: "web-ui",
    localPort: String(oldPort),
    targetHost: "127.0.0.1",
    targetPort: String(fixture.targetPort),
    autoStart: false,
    ariaLabel: copy.edit,
  })
  await assertNoOverflow(page, `${entry.name} edit form`)
  await takeShot(page, `port-forward-${entry.name}-form.png`, "#machine-forwards .machine-forward-form")
  await click(page, "#machine-forwards .machine-forward-auto-port")
  await page.waitFor(`document.querySelector('#machine-forwards .machine-forward-local-port')?.value === ''`, 5_000)
  assert.equal(await readValue(page, "#machine-forwards .machine-forward-local-port"), "")
  await click(page, "#machine-forwards .machine-forward-save")
  await page.waitFor(`(() => {
    const row = document.querySelector('#machine-forwards .machine-forward-row[data-forward-id]')
    if (!row) return false
    const local = row.querySelector('.machine-forward-local')?.textContent || ''
    const parts = local.split(':')
    const port = Number(parts[1])
    return parts[0] === '127.0.0.1' && Number.isInteger(port) && port > 0 && port <= 65535 && port !== ${oldPort}
  })()`, 15_000)
  await page.waitFor(`!document.querySelector('#machine-forwards .machine-forward-form')`, 5_000)
  const row = await readRow(page)
  assert.ok(row, `${entry.name}: auto port row exists`)
  assert.notEqual(row.localPort, oldPort, `${entry.name}: auto edit changes local port`)
  assert.notEqual(row.localPort, RESERVED_PORT)
  assert.ok(row.localPort >= 1 && row.localPort <= 65535)
  await waitRowState(page, "running")
  assert.equal(await fetchForward(row.localPort, `${entry.name} auto edit`), TARGET_TEXT)
  const detail = await api("GET", `/api/v1/machines/${machineId}`)
  assert.equal(detail.status, 200, detail.text)
  assert.equal((detail.json.forwards || [])[0]?.localPort, row.localPort)
  return row.localPort
}

async function editToManualPort(page: PageContext, entry: CaseEntry, copy: (typeof COPY)["zh-CN"] | (typeof COPY)["en-US"], autoPort: number): Promise<number> {
  const manualPort = await probeFreePort([autoPort, fixture.targetPort, fixture.sshd.port])
  await click(page, "#machine-forwards .machine-forward-edit")
  await page.waitFor(`Boolean(document.querySelector('#machine-forwards .machine-forward-form'))`, 10_000)
  await assertFormMatches(page, copy, {
    label: "web-ui",
    localPort: String(autoPort),
    targetHost: "127.0.0.1",
    targetPort: String(fixture.targetPort),
    autoStart: false,
    ariaLabel: copy.edit,
  })
  await setField(page, "#machine-forwards .machine-forward-local-port", String(manualPort))
  await click(page, "#machine-forwards .machine-forward-save")
  await page.waitFor(`(() => {
    const row = document.querySelector('#machine-forwards .machine-forward-row[data-forward-id]')
    if (!row) return false
    return (row.querySelector('.machine-forward-local')?.textContent || '') === ${JSON.stringify(`127.0.0.1:${manualPort}`)}
  })()`, 15_000)
  await page.waitFor(`!document.querySelector('#machine-forwards .machine-forward-form')`, 5_000)
  await waitRowState(page, "running")
  const row = await readRow(page)
  assert.ok(row, `${entry.name}: manual port row exists`)
  assert.equal(row.localPort, manualPort)
  assert.equal(await fetchForward(manualPort, `${entry.name} manual edit`), TARGET_TEXT)
  const detail = await api("GET", `/api/v1/machines/${machineId}`)
  assert.equal(detail.status, 200, detail.text)
  assert.equal((detail.json.forwards || [])[0]?.localPort, manualPort)
  await assertNoOverflow(page, `${entry.name} running manual port`)
  return manualPort
}

async function toggleAutoStartFlow(page: PageContext, entry: CaseEntry, port: number): Promise<void> {
  await click(page, "#machine-forwards .machine-forward-stop")
  await waitRowState(page, "stopped")
  const stopped = await readRow(page)
  assert.ok(stopped)
  assert.equal(stopped.auto, false, `${entry.name}: autoStart starts off`)
  await page.evaluate(`(() => {
    const box = document.querySelector('#machine-forwards .machine-forward-row .machine-forward-autostart')
    if (!box) throw new Error('missing autostart checkbox')
    box.checked = true
    box.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  const persisted = await waitForValue(async () => {
    const detail = await api("GET", `/api/v1/machines/${machineId}`)
    const forward = (detail.json?.forwards || [])[0]
    return detail.status === 200 && forward && forward.autoStart === true ? forward : null
  }, 10_000, `${entry.name} autoStart persisted`)
  assert.equal(persisted.autoStart, true)
  await page.waitFor(`(() => {
    const box = document.querySelector('#machine-forwards .machine-forward-row .machine-forward-autostart')
    return Boolean(box) && box.checked === true
  })()`, 10_000)
  const toggled = await readRow(page)
  assert.ok(toggled)
  assert.equal(toggled.auto, true)
  assert.equal(toggled.local, `127.0.0.1:${port}`)
  await waitRowState(page, "running")
  const running = await waitForValue(async () => {
    const detail = await api("GET", `/api/v1/machines/${machineId}`)
    const forward = (detail.json?.forwards || [])[0]
    return detail.status === 200 && forward?.runtime?.state === "running" ? forward : null
  }, 10_000, `${entry.name} autoStart runtime running`)
  assert.equal(running.autoStart, true)
  await click(page, "#machine-forwards .machine-forward-stop")
  await waitRowState(page, "stopped")
  const afterStop = await readRow(page)
  assert.ok(afterStop)
  assert.equal(afterStop.auto, true, `${entry.name}: autoStart stays true after stop`)
  const detail = await api("GET", `/api/v1/machines/${machineId}`)
  assert.equal(detail.status, 200, detail.text)
  const forward = (detail.json.forwards || [])[0]
  assert.equal(forward?.autoStart, true)
  assert.equal(forward?.runtime?.state, "stopped")
}

async function verifyOccupiedError(page: PageContext, entry: CaseEntry, copy: (typeof COPY)["zh-CN"] | (typeof COPY)["en-US"], currentPort: number): Promise<void> {
  const held = await holdOccupiedPort([currentPort, fixture.targetPort, fixture.sshd.port])
  try {
    await click(page, "#machine-forwards .machine-forward-edit")
    await page.waitFor(`Boolean(document.querySelector('#machine-forwards .machine-forward-form'))`, 10_000)
    await setField(page, "#machine-forwards .machine-forward-local-port", String(held.port))
    await click(page, "#machine-forwards .machine-forward-save")
    await page.waitFor(`(() => {
      const node = document.querySelector('#machine-forwards .machine-forwards-error')
      return Boolean(node) && !node.hidden && node.getAttribute('role') === 'alert' && (node.textContent || '').trim().length > 0
    })()`, 10_000)
    const facts = await page.evaluate<Record<string, any>>(`(() => {
      const node = document.querySelector('#machine-forwards .machine-forwards-error')
      const row = document.querySelector('#machine-forwards .machine-forward-row[data-forward-id]')
      return {
        text: (node?.textContent || '').trim(),
        hidden: node ? node.hidden : null,
        role: node?.getAttribute('role') || '',
        visible: node ? node.getClientRects().length > 0 : false,
        formOpen: Boolean(document.querySelector('#machine-forwards .machine-forward-form')),
        rowLocal: row?.querySelector('.machine-forward-local')?.textContent || '',
        saveDisabled: Boolean(document.querySelector('#machine-forwards .machine-forward-save')?.disabled),
      }
    })()`)
    assert.equal(facts.role, "alert")
    assert.equal(facts.hidden, false)
    assert.equal(facts.visible, true, `${entry.name}: section error is visible`)
    assert.match(facts.text, /in use|occupied|占用|使用|409|already/iu, `${entry.name}: error explains port in use: ${facts.text}`)
    assert.equal(facts.formOpen, true, `${entry.name}: failed save keeps the form`)
    assert.equal(facts.rowLocal, `127.0.0.1:${currentPort}`)
    assert.equal(facts.saveDisabled, false)
    await assertNoOverflow(page, `${entry.name} occupied error`)
    await takeShot(page, `port-forward-${entry.name}-error.png`, "#machine-forwards .machine-forward-form")
    await click(page, "#machine-forwards .machine-forward-cancel")
    await page.waitFor(`!document.querySelector('#machine-forwards .machine-forward-form')`, 5_000)
    const cleared = await page.evaluate<Record<string, any>>(`(() => {
      const node = document.querySelector('#machine-forwards .machine-forwards-error')
      return { hidden: node ? node.hidden : null, text: (node?.textContent || '').trim() }
    })()`)
    assert.equal(cleared.hidden, true, `${entry.name}: cancel clears the section error`)
    assert.equal(cleared.text, "")
  } finally {
    await held.close()
  }
}

async function deleteAndVerifyRelease(page: PageContext, entry: CaseEntry, port: number): Promise<void> {
  await click(page, "#machine-forwards .machine-forward-start")
  await waitRowState(page, "running")
  assert.equal(await fetchForward(port, `${entry.name} before delete`), TARGET_TEXT)
  await click(page, "#machine-forwards .machine-forward-delete")
  await page.waitFor(`(() => {
    const rows = document.querySelectorAll('#machine-forwards .machine-forward-row[data-forward-id]')
    const empty = document.querySelector('#machine-forwards .machine-forwards-empty')
    return rows.length === 0 && Boolean(empty) && empty.getClientRects().length > 0
  })()`, 15_000)
  const detail = await api("GET", `/api/v1/machines/${machineId}`)
  assert.equal(detail.status, 200, detail.text)
  assert.deepEqual(detail.json.forwards || [], [])
  await waitPortReleased(port)
  const rowCount = await page.evaluate<number>(`document.querySelectorAll('#machine-forwards .machine-forward-row[data-forward-id]').length`)
  assert.equal(rowCount, 0)
  await assertNoOverflow(page, `${entry.name} after delete`)
}

async function runForwardFlow(page: PageContext, entry: CaseEntry): Promise<void> {
  const copy = COPY[entry.locale]
  await assertSectionBasics(page, entry, copy)
  const first = await addForwardThroughUi(page, entry, copy)
  await takeShot(page, `port-forward-${entry.name}-list.png`, "#machine-forwards .machine-forwards-list-host")
  await copyRowAddress(page, first.local, `${entry.name} stopped`)
  await startAndVerify(page, first.localPort, `${entry.name} first start`)
  await copyRowAddress(page, first.local, `${entry.name} running`)
  await assertNoOverflow(page, `${entry.name} running state`)
  const autoPort = await editToAutoPort(page, entry, copy, first.localPort)
  const manualPort = await editToManualPort(page, entry, copy, autoPort)
  await toggleAutoStartFlow(page, entry, manualPort)
  await verifyOccupiedError(page, entry, copy, manualPort)
  await deleteAndVerifyRelease(page, entry, manualPort)
}

function unexpectedConsoleErrors(from: number): string[] {
  return consoleErrors(fixture.devtools.events, from).filter(
    (entry) => !entry.includes("Failed to load resource: the server responded with a status of 409 (Conflict)"),
  )
}

async function verifyCase(entry: CaseEntry): Promise<void> {
  await setLanguage(entry.locale)
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, entry.viewport, entry.scheme)
  try {
    await installClipboard(page)
    await openForwardDetail(page)
    await runForwardFlow(page, entry)
    assert.deepEqual(unexpectedConsoleErrors(from), [], `${entry.name}: no unexpected console errors`)
  } finally {
    await page.close()
    await cleanupForwards()
  }
}

test("machine SSH port forwards work through the UI across locales, themes and viewports", { timeout: 240_000 }, async () => {
  for (const entry of CASES) await verifyCase(entry)
})

test("forward start failure shows a row runtime error and delete clears it", { timeout: 60_000 }, async () => {
  await setLanguage("zh-CN")
  await cleanupForwards()
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await installClipboard(page)
    await openForwardDetail(page)
    fixture.sshd.stop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    const row = await addForwardThroughUi(page, CASES[0] as CaseEntry, COPY["zh-CN"])
    await assertNoOverflow(page, "runtime error stopped row")
    await click(page, "#machine-forwards .machine-forward-start")
    await waitRowState(page, "error", 15_000)
    const failed = await readRow(page)
    assert.ok(failed, "runtime error row exists")
    assert.equal(failed.id, row.id)
    assert.equal(failed.state, "error")
    assert.equal(failed.errorHidden, false)
    assert.equal(failed.errorVisible, true)
    assert.equal(failed.errorRole, "alert")
    assert.ok(failed.errorText.length > 0, "row error has message")
    assert.match(failed.errorText, /MACHINE_OFFLINE|unreachable|refused|HOST_KEY|SSH|failed|错误/iu)
    await assertNoOverflow(page, "runtime error row")
    await takeShot(page, "port-forward-runtime-error.png", "#machine-forwards .machine-forward-row")
    await click(page, "#machine-forwards .machine-forward-delete")
    await page.waitFor(`Boolean(document.querySelector('#machine-forwards .machine-forwards-empty')) && document.querySelectorAll('#machine-forwards .machine-forward-row[data-forward-id]').length === 0`, 15_000)
    await waitPortReleased(row.localPort)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], "runtime error: no console errors")
  } finally {
    await page.close()
    await cleanupForwards()
    await fixture.sshd.restart()
  }
})

before(async () => {
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const target = await startTargetServer()
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-port-forward-e2e-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-port-forward-e2e-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-port-forward-e2e-chrome-"))
  const tempHome = mkdtempSync(path.join(tmpdir(), "ctrl-port-forward-e2e-home-"))
  mkdirSync(SHOTS, { recursive: true })
  seedFakePiAuth(root, llm.url)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: tempHome,
    CTRL_ONBOARDING: "0",
    PI_DURABLE_BASE_URL: llm.url,
    PI_DURABLE_API_KEY: "test-key",
  }
  delete env.CTRL_CONTAINER
  delete env.SSH_AUTH_SOCK
  const running = await startServer({
    root,
    agent: "machine-port-forward-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env,
  })
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  fixture = {
    running,
    root,
    workspace,
    profile,
    tempHome,
    sshd,
    llm,
    targetServer: target.server,
    targetPort: target.port,
    chrome,
    devtools,
    url: `http://127.0.0.1:${running.port}/`,
  }
  machineId = await createFixtureMachine()
})

after(async () => {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  fixture.sshd.dispose()
  await closeServer(fixture.targetServer)
  await fixture.llm.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
  await rmTree(fixture.tempHome)
  assert.deepEqual(leftoverTestSshPids(), [], "no test ssh processes remain")
})
