import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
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
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const MOBILE_NARROW: Viewport = { width: 388, height: 844, mobile: true, dpr: 3 }
const SHOTS = "/tmp/ctrl-machine-draft-test-shots"

interface Reply {
  status: number
  text: string
  json: any
}
interface FetchEntry {
  method: string
  url: string
  body: any
  status: number
  text: string
}
interface TcpProxy {
  port: number
  close(): Promise<void>
}
interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  tempHome: string
  workDir: string
  workDirAlt: string
  missingDir: string
  proxy: TcpProxy
  sshd: SshdFixture
  llm: FakeLlm
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  url: string
  origin: string
}
interface DraftFacts {
  result: string
  live: string
  summary: string
  summaryRole: string
  summaryFail: boolean
  confirm: boolean
  fingerprint: string
  steps: Array<{ step: string; tone: string; text: string }>
  detail: string
  hint: string
  testing: boolean
}
interface Variant {
  name: string
  viewport: Viewport
  scheme: "light" | "dark"
  locale: "zh-CN" | "en-US"
}
const COPY = {
  "zh-CN": {
    cancel: "取消",
    testConnection: "测试连接",
    testing: "测试中…",
    createAndTest: "创建并测试",
    pending: "主机密钥待确认",
    passed: "测试通过",
    offline: "主机不可达或连接被拒绝",
    authFailed: "SSH 认证失败",
    trustHint: "仅用于本次测试，不会保存信任",
  },
  "en-US": {
    cancel: "Cancel",
    testConnection: "Test connection",
    testing: "Testing…",
    createAndTest: "Create and test",
    pending: "Host key pending confirmation",
    passed: "Test passed",
    offline: "Host is unreachable or refused the connection",
    authFailed: "SSH authentication failed",
    trustHint: "Used for this test only and not saved",
  },
} as const

let fixture: Fixture
let machineId = ""

function api(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return fetch(`${fixture.origin}${requestPath}`, {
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
  assert.equal(reply.status, 200, `set language ${locale}`)
}
async function click(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing selector ' + ${JSON.stringify(selector)})
    node.click()
    return true
  })()`)
  await sleep(30)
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
  await sleep(20)
}
async function selectValue(page: PageContext, selector: string, value: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing select ' + ${JSON.stringify(selector)})
    node.value = ${JSON.stringify(value)}
    node.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await sleep(20)
}
async function pressEnter(page: PageContext): Promise<void> {
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: "\r", unmodifiedText: "\r" }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, page.sessionId)
  await sleep(40)
}
async function textOf(page: PageContext, selector: string): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    return node ? node.innerText : ''
  })()`)
}
async function pageHasText(page: PageContext, secret: string): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const secret = ${JSON.stringify(secret)}
    const body = document.body
    if (!body) return false
    if ((body.innerText || '').includes(secret)) return true
    if ((body.textContent || '').includes(secret)) return true
    if ((document.documentElement?.outerHTML || '').includes(secret)) return true
    for (const node of document.querySelectorAll('input, textarea')) {
      if (typeof node.value === 'string' && node.value.includes(secret)) return true
    }
    return false
  })()`)
}
async function resultHasSecret(page: PageContext, selector: string, secret: string): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return false
    const secret = ${JSON.stringify(secret)}
    const text = (node.innerText || '') + '\\n' + (node.textContent || '') + '\\n' + (node.outerHTML || '')
    return text.includes(secret)
  })()`)
}
async function openWork(page: PageContext, name: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector('[data-work-open="${name}"]')
    if (!node) throw new Error('missing work entry ${name}')
    node.click()
    return true
  })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="${name}"]').hidden`, 15_000)
}
async function listMachines(): Promise<any[]> {
  const reply = await api("GET", "/api/v1/machines")
  assert.equal(reply.status, 200, "GET /api/v1/machines")
  return Array.isArray(reply.json?.machines) ? reply.json.machines : []
}
async function remoteMachineCount(): Promise<number> {
  return (await listMachines()).filter((machine) => machine && machine.kind !== "local" && machine.id !== "local").length
}
async function assertOnlyLocalMachines(label: string): Promise<void> {
  const machines = await listMachines()
  assert.equal(machines.length, 1, `${label}: only local machine exists`)
  assert.equal(machines[0]?.id, "local", `${label}: local machine remains`)
  assert.equal(machines[0]?.kind, "local", `${label}: local machine kind`)
}
function startTcpProxy(targetPort: number): Promise<TcpProxy> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>()
    const track = (socket: net.Socket): void => {
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
    }
    const server = net.createServer((client) => {
      const upstream = net.connect({ host: "127.0.0.1", port: targetPort })
      track(client)
      track(upstream)
      client.pipe(upstream)
      upstream.pipe(client)
      client.on("error", () => upstream.destroy())
      upstream.on("error", () => client.destroy())
      client.on("close", () => upstream.destroy())
      upstream.on("close", () => client.destroy())
    })
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      if (port <= 0) {
        reject(new Error("proxy port is unavailable"))
        return
      }
      resolve({
        port,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy()
          server.close(() => done())
        }),
      })
    })
  })
}
function auditRowCount(machineIdFilter?: string): number {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "memory db is available")
  const row = machineIdFilter === undefined
    ? (db.prepare("SELECT COUNT(*) AS n FROM machine_audit").get() as { n?: number } | undefined)
    : (db.prepare("SELECT COUNT(*) AS n FROM machine_audit WHERE machine_id = ?").get(machineIdFilter) as { n?: number } | undefined)
  return Number(row?.n ?? 0)
}
async function installFetchProbe(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    if (window.__ctrlDraftFetchInstalled === true) return true
    window.__ctrlDraftFetchInstalled = true
    window.__ctrlDraftFetchLog = []
    window.__ctrlDraftDelay = null
    const scrub = (value) => {
      if (Array.isArray(value)) return value.map(scrub)
      if (value && typeof value === 'object') {
        const out = {}
        for (const key of Object.keys(value)) out[key] = key === 'privateKey' ? '[redacted]' : scrub(value[key])
        return out
      }
      return value
    }
    const original = window.fetch.bind(window)
    window.fetch = async (...args) => {
      const input = args[0]
      const init = args[1] || {}
      const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '')
      const method = String(init.method || (input && input.method) || 'GET').toUpperCase()
      let body = null
      if (typeof init.body === 'string' && init.body !== '') {
        try { body = scrub(JSON.parse(init.body)) } catch { body = '[unparsed]' }
      }
      const entry = { method, url, body, status: 0, text: '' }
      if (url.includes('/api/v1/machines')) window.__ctrlDraftFetchLog.push(entry)
      const delay = window.__ctrlDraftDelay
      if (delay && method === 'POST' && url.includes(delay.match)) {
        if (delay.remaining === undefined || delay.remaining > 0) {
          if (delay.remaining !== undefined) delay.remaining -= 1
          await new Promise((resolve) => setTimeout(resolve, delay.ms))
        }
      }
      try {
        const response = await original(...args)
        entry.status = response.status
        try { entry.text = await response.clone().text() } catch {}
        return response
      } catch (error) {
        entry.status = -1
        entry.text = String(error && error.message ? error.message : error)
        throw error
      }
    }
    return true
  })()`)
}
async function resetFetchLog(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { window.__ctrlDraftFetchLog = []; return true })()`)
}
async function setFetchDelay(page: PageContext, match: string, ms: number, remaining: number): Promise<void> {
  await page.evaluate(`(() => { window.__ctrlDraftDelay = { match: ${JSON.stringify(match)}, ms: ${ms}, remaining: ${remaining} }; return true })()`)
}
async function clearFetchDelay(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { window.__ctrlDraftDelay = null; return true })()`)
}
async function fetchLogOf(page: PageContext): Promise<FetchEntry[]> {
  return await page.evaluate<FetchEntry[]>(`window.__ctrlDraftFetchLog || []`)
}
function testRequests(entries: FetchEntry[]): FetchEntry[] {
  return entries.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/test"))
}
function lastTestRequest(entries: FetchEntry[], label: string): FetchEntry {
  const tests = testRequests(entries)
  assert.ok(tests.length > 0, `${label}: draft test request exists`)
  return tests[tests.length - 1] as FetchEntry
}
function assertLogNoSecret(entries: FetchEntry[], secret: string, label: string): void {
  const serialized = JSON.stringify(entries)
  assert.equal(serialized.includes(secret), false, `${label}: fetch log leaked the private key`)
  assert.equal(serialized.includes("BEGIN OPENSSH PRIVATE KEY"), false, `${label}: fetch log leaked a private key marker`)
}
function assertResponsesClean(entries: FetchEntry[], secret: string, label: string): void {
  for (const entry of entries) {
    if (typeof entry.text !== "string" || entry.text === "") continue
    assert.equal(entry.text.includes(secret), false, `${label}: response leaked private key for ${entry.method} ${entry.url}`)
    assert.equal(entry.text.includes("BEGIN OPENSSH PRIVATE KEY"), false, `${label}: response leaked key marker for ${entry.method} ${entry.url}`)
  }
}
async function draftFacts(page: PageContext, resultSelector: string): Promise<DraftFacts> {
  return await page.evaluate<DraftFacts>(`(() => {
    const root = document.querySelector(${JSON.stringify(resultSelector)})
    if (!root) return { result: '', live: '', summary: '', summaryRole: '', summaryFail: false, confirm: false, fingerprint: '', steps: [], detail: '', hint: '', testing: false }
    const summary = root.querySelector('.machine-draft-summary')
    const fingerprint = root.querySelector('.machine-fingerprint')
    const hint = root.querySelector('.machine-trust-box .machine-wizard-hint')
    return {
      result: root.getAttribute('data-draft-result') || '',
      live: root.getAttribute('aria-live') || '',
      summary: summary ? (summary.textContent || '').trim() : '',
      summaryRole: summary ? summary.getAttribute('role') || '' : '',
      summaryFail: summary ? summary.classList.contains('panel-note') && summary.classList.contains('is-fail') : false,
      confirm: Boolean(root.querySelector('.machine-draft-confirm')),
      fingerprint: fingerprint ? (fingerprint.textContent || '').trim() : '',
      steps: Array.from(root.querySelectorAll('.machine-test-steps .machine-step')).map((node) => ({
        step: node.dataset.step || '',
        tone: node.dataset.tone || '',
        text: (node.textContent || '').trim(),
      })),
      detail: (root.querySelector('.machine-draft-detail')?.textContent || '').trim(),
      hint: hint ? (hint.textContent || '').trim() : '',
      testing: Boolean(root.querySelector('.machine-draft-testing')),
    }
  })()`)
}
function assertAllStepsOk(facts: DraftFacts, label: string): void {
  const tones: Record<string, string> = {}
  for (const step of facts.steps) tones[step.step] = step.tone
  for (const step of ["reach", "hostKey", "auth", "probe"]) {
    assert.equal(tones[step], "ok", `${label}: step ${step} is ok`)
  }
  assert.equal(facts.steps.length, 4, `${label}: connection draft shows four steps`)
  assert.equal(facts.steps.some((step) => step.step === "roots"), false, `${label}: no roots step`)
}
async function fillWizard(page: PageContext, name: string, host: string, port: string, username: string, key: string): Promise<void> {
  await setField(page, "#machine-name", name)
  await setField(page, "#machine-host", host)
  await setField(page, "#machine-port", port)
  await setField(page, "#machine-username", username)
  await click(page, 'input.machine-auth-radio[value="key"]')
  await page.waitFor(`Boolean(document.getElementById('machine-private-key')) && !document.getElementById('machine-private-key').hidden`, 5_000)
  await setField(page, "#machine-private-key", key)
}
async function openMachinesList(page: PageContext): Promise<void> {
  await installFetchProbe(page)
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('#machines-list .machine-row[data-machine-id="local"]'))`, 15_000)
}
async function openWizard(page: PageContext): Promise<void> {
  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`, 15_000)
}
async function openMachineDetail(page: PageContext): Promise<void> {
  await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="${machineId}"]'))`, 15_000)
  await click(page, `.machine-row[data-machine-id="${machineId}"] .machine-card-main`)
  await page.waitFor(`(() => {
    const host = document.getElementById('machines-detail')
    return Boolean(host && !host.hidden && host.querySelector('.machine-detail-name') && host.querySelector('.machine-audit-row'))
  })()`, 15_000)
}
async function readDetailSnapshot(page: PageContext): Promise<{ detail: Reply; audit: Reply }> {
  const detail = await api("GET", `/api/v1/machines/${encodeURIComponent(machineId)}`)
  const audit = await api("GET", `/api/v1/machines/${encodeURIComponent(machineId)}/audit`)
  assert.equal(detail.status, 200, "GET machine detail")
  assert.equal(audit.status, 200, "GET machine audit")
  return { detail, audit }
}
before(async () => {
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const proxy = await startTcpProxy(sshd.port)
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-machine-draft-e2e-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-machine-draft-e2e-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-machine-draft-e2e-chrome-"))
  const tempHome = mkdtempSync(path.join(tmpdir(), "ctrl-machine-draft-e2e-home-"))
  const workDir = path.join(root, "draft-project")
  const workDirAlt = path.join(root, "draft-project-alt")
  mkdirSync(workDir, { recursive: true })
  mkdirSync(workDirAlt, { recursive: true })
  mkdirSync(SHOTS, { recursive: true })
  seedFakePiAuth(root, llm.url)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CTRL_ONBOARDING: "0",
    HOME: tempHome,
    PI_DURABLE_BASE_URL: llm.url,
    PI_DURABLE_API_KEY: "test-key",
  }
  delete env.CTRL_CONTAINER
  const running = await startServer({
    root,
    agent: "machine-draft-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env,
  })
  await running.ctx.focusActors?.reattachActive()
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  fixture = {
    running,
    root,
    workspace,
    profile,
    tempHome,
    workDir,
    workDirAlt,
    missingDir: `${workDir}-missing`,
    proxy,
    sshd,
    llm,
    chrome,
    devtools,
    url: `http://127.0.0.1:${running.port}/`,
    origin: `http://127.0.0.1:${running.port}`,
  }
})

after(async () => {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  await fixture.proxy.close()
  fixture.sshd.dispose()
  await fixture.llm.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
  await rmTree(fixture.tempHome)
  if (process.env.CTRL_KEEP_SHOTS !== "1") rmSync(SHOTS, { recursive: true, force: true })
})

async function verifyWizardFailure(page: PageContext): Promise<void> {
  const key = fixture.sshd.clientKey
  await setField(page, "#machine-port", "1")
  await resetFetchLog(page)
  await click(page, "#machine-wizard-draft-test")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="fail"]'))`, 15_000)
  const facts = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
  assert.equal(facts.live, "polite")
  assert.match(facts.summary, /主机不可达|拒绝/u)
  assert.equal(facts.summaryRole, "alert")
  assert.equal(facts.summaryFail, true)
  const log = await fetchLogOf(page)
  const request = lastTestRequest(log, "wizard failure")
  assert.ok(facts.detail !== "", "failure result shows technical detail")
  assert.equal(request.body?.port, 1)
  assert.equal(request.body?.host, "127.0.0.1")
  assert.equal(request.body?.username, "root")
  assert.equal(request.body?.roots, undefined, "draft test never sends roots")
  assert.equal(request.body?.defaultRoot, undefined, "draft test never sends defaultRoot")
  assert.equal(request.body?.name, undefined)
  assert.equal(request.body?.auth?.privateKey, "[redacted]")
  assert.equal(log.some((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines")), false, "no machine create request")
  assertLogNoSecret(log, key, "wizard failure")
  assertResponsesClean(log, key, "wizard failure")
  assert.equal(await resultHasSecret(page, "#machine-wizard-form .machine-draft-result", key), false, "failure result hides key")
  await assertOnlyLocalMachines("wizard failure")
  assert.equal(existsSync(path.join(fixture.root, "machines", "known_hosts")), false, "known_hosts not written")
  assert.equal(auditRowCount(), 0, "no audit rows after draft test")
  const kept = await page.evaluate<Record<string, any>>(`(() => ({
    host: document.getElementById('machine-host')?.value || '',
    port: document.getElementById('machine-port')?.value || '',
    username: document.getElementById('machine-username')?.value || '',
    keyMatches: document.getElementById('machine-private-key')?.value === ${JSON.stringify(key)},
    rootFields: document.querySelectorAll('#machine-wizard-form .machine-root-path, #machine-wizard-form .machine-root-editor, #machine-wizard-form #machine-default-root').length,
    stepTabs: document.querySelectorAll('#machine-wizard-form .machine-steps .machine-step-tab').length,
  }))()`)
  assert.equal(kept.host, "127.0.0.1")
  assert.equal(kept.port, "1")
  assert.equal(kept.username, "root")
  assert.equal(kept.keyMatches, true)
  assert.equal(kept.rootFields, 0, "wizard has no directory fields")
  assert.equal(kept.stepTabs, 3, "wizard has three steps")
}
async function verifyWizardNeedsTrust(page: PageContext): Promise<string> {
  const key = fixture.sshd.clientKey
  await setField(page, "#machine-port", String(fixture.sshd.port))
  await resetFetchLog(page)
  await click(page, "#machine-wizard-draft-test")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-confirm'))`, 25_000)
  const facts = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
  assert.equal(facts.live, "polite")
  assert.equal(facts.confirm, true)
  assert.match(facts.fingerprint, /^SHA256:/u)
  assert.ok(facts.summary.includes("主机密钥待确认"), `needs trust summary: ${facts.summary}`)
  assert.equal(facts.summaryRole, "alert")
  assert.ok(facts.hint.includes("仅用于本次测试，不会保存信任"), `trust hint: ${facts.hint}`)
  const log = await fetchLogOf(page)
  const request = lastTestRequest(log, "wizard needs trust")
  assert.equal(request.body?.port, fixture.sshd.port)
  assert.equal(request.body?.hostKeyFingerprint, undefined)
  assert.equal(request.body?.roots, undefined)
  assert.equal(request.body?.defaultRoot, undefined)
  assert.equal(request.body?.auth?.privateKey, "[redacted]")
  assert.equal(log.some((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines")), false, "no create on needs trust")
  assertLogNoSecret(log, key, "wizard needs trust")
  assertResponsesClean(log, key, "wizard needs trust")
  assert.equal(await resultHasSecret(page, "#machine-wizard-form .machine-draft-result", key), false, "needs trust result hides key")
  await assertOnlyLocalMachines("wizard needs trust")
  assert.equal(existsSync(path.join(fixture.root, "machines", "known_hosts")), false, "known_hosts still absent")
  assert.equal(auditRowCount(), 0, "audit still empty")
  return facts.fingerprint
}
async function verifyWizardConfirm(page: PageContext, fingerprint: string): Promise<void> {
  const key = fixture.sshd.clientKey
  await resetFetchLog(page)
  await click(page, "#machine-wizard-form .machine-draft-confirm")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="ok"]'))`, 25_000)
  const facts = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
  assert.equal(facts.live, "polite")
  assert.equal(facts.result, "ok")
  assert.equal(facts.summary, "测试通过")
  assert.equal(facts.summaryRole, "status")
  assert.equal(facts.summaryFail, false)
  assert.equal(facts.confirm, false)
  assertAllStepsOk(facts, "wizard confirm")
  const log = await fetchLogOf(page)
  const request = lastTestRequest(log, "wizard confirm")
  assert.equal(request.body?.hostKeyFingerprint, fingerprint)
  assert.equal(request.body?.roots, undefined)
  assert.equal(request.body?.defaultRoot, undefined)
  assert.equal(request.body?.auth?.privateKey, "[redacted]")
  assert.equal(log.some((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines")), false, "no create on confirm")
  assertLogNoSecret(log, key, "wizard confirm")
  assertResponsesClean(log, key, "wizard confirm")
  assert.equal(await resultHasSecret(page, "#machine-wizard-form .machine-draft-result", key), false, "ok result hides key")
  await assertOnlyLocalMachines("wizard confirm")
  assert.equal(existsSync(path.join(fixture.root, "machines", "known_hosts")), false, "known_hosts not written after confirm")
  assert.equal(auditRowCount(), 0, "audit not written after confirm")
  const kept = await page.evaluate<boolean>(`document.getElementById('machine-private-key')?.value === ${JSON.stringify(key)}`)
  assert.equal(kept, true, "private key textarea still retains the key after testing")
}
async function verifyWizardBusyAndKeyboard(page: PageContext): Promise<void> {
  await setFetchDelay(page, "/api/v1/machines/test", 500, 1)
  const before = testRequests(await fetchLogOf(page)).length
  await click(page, "#machine-wizard-draft-test")
  const busy = await page.evaluate<Record<string, any>>(`(() => {
    const button = document.getElementById('machine-wizard-draft-test')
    const root = document.querySelector('#machine-wizard-form .machine-draft-result')
    return {
      disabled: Boolean(button && button.disabled),
      text: button ? (button.textContent || '').trim() : '',
      testing: Boolean(root && root.querySelector('.machine-draft-testing')),
      live: root ? root.getAttribute('aria-live') || '' : '',
    }
  })()`)
  assert.equal(busy.disabled, true, "test button disabled while busy")
  assert.equal(busy.text, "测试中…")
  assert.equal(busy.testing, true)
  assert.equal(busy.live, "polite")
  await click(page, "#machine-wizard-draft-test")
  await click(page, "#machine-wizard-draft-test")
  await page.waitFor(`(() => {
    const button = document.getElementById('machine-wizard-draft-test')
    return Boolean(button && !button.disabled && document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="ok"]'))
  })()`, 20_000)
  const afterBusy = testRequests(await fetchLogOf(page))
  assert.equal(afterBusy.length - before, 1, "double click sends one draft test request")
  await clearFetchDelay(page)
  await page.evaluate(`(() => { const button = document.getElementById('machine-wizard-draft-test'); button.focus(); return true })()`)
  assert.equal(await page.evaluate<boolean>(`document.activeElement?.id === 'machine-wizard-draft-test'`), true)
  const beforeKey = afterBusy.length
  await pressEnter(page)
  await page.waitFor(`(window.__ctrlDraftFetchLog || []).filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/v1/machines/test')).length > ${beforeKey}`, 8_000)
  await page.waitFor(`(() => {
    const button = document.getElementById('machine-wizard-draft-test')
    return Boolean(button && !button.disabled && document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="ok"]'))
  })()`, 20_000)
}
async function verifyWizardCancelAndCreate(page: PageContext): Promise<void> {
  const key = fixture.sshd.clientKey
  await click(page, "#machine-wizard-form .machine-wizard-actions > .machine-btn")
  await page.waitFor(`document.getElementById('machines-wizard').hidden`, 10_000)
  assert.equal(await pageHasText(page, key), false, "wizard cancel clears the hidden private key")
  await assertOnlyLocalMachines("wizard cancel")
  await openWizard(page)
  await fillWizard(page, "draft-created", "127.0.0.1", String(fixture.sshd.port), "root", key)
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-trust')) && Boolean(document.querySelector('.machine-fingerprint'))`, 25_000)
  assert.match(await textOf(page, ".machine-fingerprint"), /^SHA256:/u)
  await page.evaluate(`(() => { const button = document.querySelector('.machine-wizard-trust'); button.focus(); return true })()`)
  await pressEnter(page)
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-facts')) && Boolean(document.querySelector('.machine-wizard-finish'))`, 25_000)
  await page.waitFor(`document.querySelector('.machine-wizard-finish')?.disabled === false`, 10_000)
  assert.equal(await page.evaluate<string>(`document.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || ''`), "3")
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('.machine-root-path, .machine-root-editor, #machine-default-root').length`), 0, "wizard finish step has no directory blocks")
  await click(page, ".machine-wizard-finish")
  await page.waitFor(`document.getElementById('machines-wizard').hidden && Boolean(document.querySelector('#machines-list .machine-row[data-machine-id^="mach-"]'))`, 20_000)
  const row = await page.evaluate<{ id: string; text: string }>(`(() => {
    const node = document.querySelector('#machines-list .machine-row[data-machine-id^="mach-"]')
    return { id: node.dataset.machineId || '', text: node.innerText || '' }
  })()`)
  assert.ok(row.id !== "", "created machine row id")
  machineId = row.id
  await page.waitFor(`document.querySelector('.machine-row[data-machine-id="${machineId}"] .machine-state')?.textContent.includes('在线')`, 10_000)
  assert.match(row.text, /draft-created/u)
  assert.equal(await remoteMachineCount(), 1)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#machines-list .machine-row[data-machine-kind="ssh"]').length`), 1, "only one remote machine row")
  assert.equal(await pageHasText(page, key), false, "created page does not contain private key")
  assert.equal(await pageHasText(page, "BEGIN OPENSSH PRIVATE KEY"), false, "created page has no key marker")
  const log = await fetchLogOf(page)
  const createEntry = log.find((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines") && entry.status === 201)
  assert.ok(createEntry, "machine create response captured")
  assert.equal(createEntry.body?.roots, undefined, "machine create sends no roots")
  assert.equal(createEntry.body?.defaultRoot, undefined, "machine create sends no defaultRoot")
  assert.equal(log.some((entry) => entry.method === "PATCH" && entry.url.includes(`/api/v1/machines/${machineId}`)), false, "finishing wizard does not patch directory fields")
  assertLogNoSecret(log, key, "wizard create flow")
  assertResponsesClean(log, key, "wizard create flow")
}
test("machine draft wizard tests failures, trusts host key, guards busy state and creates the machine", async () => {
  await setLanguage("zh-CN")
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await openMachinesList(page)
    await openWizard(page)
    await fillWizard(page, "draft-flow", "127.0.0.1", String(fixture.sshd.port), "root", fixture.sshd.clientKey)
    await verifyWizardFailure(page)
    const fingerprint = await verifyWizardNeedsTrust(page)
    await verifyWizardConfirm(page, fingerprint)
    await verifyWizardBusyAndKeyboard(page)
    await verifyWizardCancelAndCreate(page)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `main draft flow console errors: ${errors.join('\n')}`)
})

async function verifyEditPrefillAndOffline(page: PageContext, before: { detail: Reply; audit: Reply }): Promise<void> {
  await click(page, ".machine-detail-edit")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form'))`, 10_000)
  const prefill = await page.evaluate<Record<string, any>>(`(() => ({
    host: document.querySelector('.machine-edit-host')?.value || '',
    port: document.querySelector('.machine-edit-port')?.value || '',
    username: document.querySelector('.machine-edit-username')?.value || '',
    name: document.querySelector('.machine-edit-name')?.value || '',
    tagsExists: Boolean(document.querySelector('.machine-edit-tags')),
    rootFields: document.querySelectorAll('.machine-edit-form .machine-root-path, .machine-edit-form .machine-root-editor, .machine-edit-form .machine-edit-default-root, .machine-edit-form #machine-default-root').length,
  }))()`)
  assert.equal(prefill.host, "127.0.0.1")
  assert.equal(prefill.port, String(fixture.sshd.port))
  assert.equal(prefill.username, "root")
  assert.equal(prefill.name, "draft-created")
  assert.equal(prefill.tagsExists, true)
  assert.equal(prefill.rootFields, 0, "edit form has no directory fields")
  await setField(page, ".machine-edit-port", "1")
  await resetFetchLog(page)
  await click(page, ".machine-edit-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="fail"]'))`, 20_000)
  const facts = await draftFacts(page, ".machine-edit-form .machine-draft-result")
  assert.equal(facts.live, "polite")
  assert.match(facts.summary, /主机不可达|拒绝/u)
  assert.equal(facts.summaryRole, "alert")
  const log = await fetchLogOf(page)
  const request = lastTestRequest(log, "edit offline")
  assert.equal(request.body?.machineId, machineId)
  assert.equal(request.body?.port, 1)
  assert.equal(log.some((entry) => entry.method === "PATCH" && entry.url.includes(`/api/v1/machines/${machineId}`)), false, "edit draft test does not save")
  assert.equal(log.some((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines")), false, "edit draft test does not create")
  const after = await readDetailSnapshot(page)
  assert.equal(JSON.stringify(after.detail.json), JSON.stringify(before.detail.json), "machine detail unchanged after failed draft test")
  assert.equal(after.audit.json.items.length, before.audit.json.items.length, "audit unchanged after failed draft test")
  assert.equal(JSON.stringify(after.audit.json.items), JSON.stringify(before.audit.json.items), "audit items unchanged after failed draft test")
}
async function verifyEditPortChangeNeedsTrust(page: PageContext): Promise<void> {
  await setField(page, ".machine-edit-port", String(fixture.proxy.port))
  await resetFetchLog(page)
  await click(page, ".machine-edit-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-confirm'))`, 25_000)
  const facts = await draftFacts(page, ".machine-edit-form .machine-draft-result")
  assert.equal(facts.live, "polite")
  assert.equal(facts.confirm, true, "changed port requires fingerprint confirmation")
  assert.match(facts.fingerprint, /^SHA256:/u)
  assert.ok(facts.summary.includes("主机密钥待确认"), `port change pending summary: ${facts.summary}`)
  assert.equal(facts.summaryRole, "alert")
  const log = await fetchLogOf(page)
  const request = lastTestRequest(log, "edit port needs trust")
  assert.equal(request.body?.machineId, machineId)
  assert.equal(request.body?.port, fixture.proxy.port)
  assert.equal(request.body?.hostKeyFingerprint, undefined)
  await resetFetchLog(page)
  await click(page, ".machine-edit-form .machine-draft-confirm")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="ok"]'))`, 25_000)
  const okFacts = await draftFacts(page, ".machine-edit-form .machine-draft-result")
  assert.equal(okFacts.result, "ok")
  assert.equal(okFacts.confirm, false)
  assertAllStepsOk(okFacts, "edit confirmed port")
  const okLog = await fetchLogOf(page)
  const okRequest = lastTestRequest(okLog, "edit confirmed port")
  assert.equal(okRequest.body?.hostKeyFingerprint, facts.fingerprint)
  assert.equal(okRequest.body?.port, fixture.proxy.port)
  assert.equal(okLog.some((entry) => entry.method === "PATCH"), false, "confirming draft port does not save")
}
async function verifyEditDraftNoRoots(page: PageContext): Promise<void> {
  await setField(page, ".machine-edit-port", String(fixture.sshd.port))
  const editText = await textOf(page, ".machine-edit-form")
  assert.equal(editText.includes("目录与权限"), false, "edit form has no directory section")
  assert.equal(editText.includes("默认目录"), false, "edit form has no default directory field")
  await resetFetchLog(page)
  await click(page, ".machine-edit-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="ok"]'))`, 25_000)
  const facts = await draftFacts(page, ".machine-edit-form .machine-draft-result")
  assert.equal(facts.result, "ok")
  assert.equal(facts.summary, "测试通过")
  assert.equal(facts.summaryRole, "status")
  assert.equal(facts.confirm, false, "saved pinned host key needs no draft confirmation")
  assertAllStepsOk(facts, "edit connection draft")
  const log = await fetchLogOf(page)
  const request = lastTestRequest(log, "edit connection draft")
  assert.equal(request.body?.machineId, machineId)
  assert.equal(request.body?.roots, undefined, "edit draft never sends roots")
  assert.equal(request.body?.defaultRoot, undefined, "edit draft never sends defaultRoot")
  assert.equal(request.body?.hostKeyFingerprint, undefined, "saved pin is reused without fingerprint")
  assert.equal(log.some((entry) => entry.method === "PATCH"), false, "draft test does not save edits")
}
async function verifyEditSave(page: PageContext, beforeAuditLength: number): Promise<void> {
  await setField(page, ".machine-edit-tags", "dev, edited")
  await resetFetchLog(page)
  await click(page, '.machine-edit-form button[type="submit"]')
  await page.waitFor(`!document.querySelector('.machine-edit-form') && Boolean(document.querySelector('#machines-detail .machine-detail-name'))`, 15_000)
  await page.waitFor(`document.querySelector('#machines-detail .machine-detail-name')?.textContent === 'draft-created'`, 10_000)
  await page.waitFor(`document.querySelector('#machines-detail .machine-state')?.textContent.includes('在线')`, 15_000)
  const patchLog = await fetchLogOf(page)
  const patch = patchLog.find((entry) => entry.method === "PATCH" && entry.url.endsWith(`/api/v1/machines/${machineId}`))
  assert.ok(patch, "edit save sends PATCH")
  assert.equal(patch.body?.roots, undefined, "edit save never sends roots")
  assert.equal(patch.body?.defaultRoot, undefined, "edit save never sends defaultRoot")
  assert.deepEqual(patch.body?.tags, ["dev", "edited"])
  const detail = await api("GET", `/api/v1/machines/${encodeURIComponent(machineId)}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.json.name, "draft-created")
  assert.equal(detail.json.host, "127.0.0.1")
  assert.equal(detail.json.port, fixture.sshd.port)
  assert.equal(detail.json.username, "root")
  assert.equal(detail.json.state, "online")
  assert.equal(Object.hasOwn(detail.json, "roots"), false, "machine detail omits roots")
  assert.equal(Object.hasOwn(detail.json, "defaultRoot"), false, "machine detail omits defaultRoot")
  assert.deepEqual(detail.json.tags, ["dev", "edited"])
  assert.ok(detail.json.hostKey && detail.json.hostKey.fingerprint, "pinned host key remains")
  const audit = await api("GET", `/api/v1/machines/${encodeURIComponent(machineId)}/audit`)
  assert.equal(audit.status, 200)
  assert.ok(audit.json.items.length > beforeAuditLength, "save edit adds an audit entry")
}
test("machine edit draft test uses current connection values and saves without changing saved state on failures", async () => {
  await setLanguage("zh-CN")
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await openMachinesList(page)
    await openMachineDetail(page)
    const before = await readDetailSnapshot(page)
    assert.equal(before.detail.json.state, "online")
    assert.ok(before.audit.json.items.length > 0, "audit has entries before edit")
    await verifyEditPrefillAndOffline(page, before)
    await verifyEditPortChangeNeedsTrust(page)
    await verifyEditDraftNoRoots(page)
    await verifyEditSave(page, before.audit.json.items.length)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `edit draft console errors: ${errors.join('\n')}`)
})

function credentialCount(reply: Reply): number {
  const items = Array.isArray(reply.json?.items) ? reply.json.items : []
  return items.filter((item: any) => item && item.action === "credential").length
}
async function verifyCredentialBadKey(page: PageContext, badKey: string, beforeAudit: Reply): Promise<void> {
  await selectValue(page, "#machine-credential-type", "key")
  await page.waitFor(`(() => {
    const key = document.getElementById('machine-credential-key')
    return Boolean(key && key.tagName === 'TEXTAREA' && !key.hidden)
  })()`, 10_000)
  await setField(page, "#machine-credential-key", badKey)
  await resetFetchLog(page)
  await click(page, ".machine-credential-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-credential-form .machine-draft-result[data-draft-result="fail"]'))`, 35_000)
  const facts = await draftFacts(page, ".machine-credential-form .machine-draft-result")
  assert.equal(facts.live, "polite")
  assert.ok(facts.summary.includes("SSH 认证失败"), `credential auth failure summary: ${facts.summary}`)
  assert.equal(facts.summaryRole, "alert")
  const preserved = await page.evaluate<boolean>(`document.getElementById('machine-credential-key')?.value === ${JSON.stringify(badKey)}`)
  assert.equal(preserved, true, "credential textarea keeps bad key for editing")
  assert.equal(await resultHasSecret(page, ".machine-credential-form .machine-draft-result", badKey), false, "credential result hides bad key")
  const log = await fetchLogOf(page)
  const request = lastTestRequest(log, "credential bad key")
  assert.equal(request.body?.machineId, machineId)
  assert.equal(request.body?.auth?.type, "key")
  assert.equal(request.body?.auth?.privateKey, "[redacted]")
  assertLogNoSecret(log, badKey, "credential bad key")
  assertResponsesClean(log, badKey, "credential bad key")
  assert.equal(log.some((entry) => entry.method === "POST" && entry.url.endsWith(`/api/v1/machines/${machineId}/credential`)), false, "credential draft failure does not save")
  const audit = await api("GET", `/api/v1/machines/${encodeURIComponent(machineId)}/audit`)
  assert.equal(audit.status, 200)
  assert.equal(audit.json.items.length, beforeAudit.json.items.length, "credential draft test writes no audit")
  assert.equal(credentialCount(audit), credentialCount(beforeAudit), "credential draft test writes no credential audit")
}
async function verifyCredentialGoodKey(page: PageContext, beforeAudit: Reply): Promise<void> {
  const key = fixture.sshd.clientKey
  await setField(page, "#machine-credential-key", key)
  await resetFetchLog(page)
  await click(page, ".machine-credential-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-credential-form .machine-draft-result[data-draft-result="ok"]'))`, 25_000)
  const facts = await draftFacts(page, ".machine-credential-form .machine-draft-result")
  assert.equal(facts.result, "ok")
  assert.equal(facts.summary, "测试通过")
  assert.equal(facts.summaryRole, "status")
  assert.equal(facts.live, "polite")
  const preserved = await page.evaluate<boolean>(`document.getElementById('machine-credential-key')?.value === ${JSON.stringify(key)}`)
  assert.equal(preserved, true, "credential textarea keeps working key for editing")
  assert.equal(await resultHasSecret(page, ".machine-credential-form .machine-draft-result", key), false, "credential result hides good key")
  const log = await fetchLogOf(page)
  const request = lastTestRequest(log, "credential good key")
  assert.equal(request.body?.machineId, machineId)
  assert.equal(request.body?.auth?.type, "key")
  assert.equal(request.body?.auth?.privateKey, "[redacted]")
  assert.equal(log.some((entry) => entry.method === "POST" && entry.url.endsWith(`/api/v1/machines/${machineId}/credential`)), false, "credential draft test does not save credential")
  assert.equal(log.some((entry) => entry.method === "PATCH"), false, "credential draft test does not patch machine")
  assertLogNoSecret(log, key, "credential good key")
  assertResponsesClean(log, key, "credential good key")
  const audit = await api("GET", `/api/v1/machines/${encodeURIComponent(machineId)}/audit`)
  assert.equal(audit.status, 200)
  assert.equal(audit.json.items.length, beforeAudit.json.items.length, "credential save audit count stays unchanged")
  assert.equal(credentialCount(audit), credentialCount(beforeAudit), "no credential audit row added")
}
test("credential draft test authenticates without saving credentials or leaking keys", async () => {
  await setLanguage("zh-CN")
  const badKey = readFileSync(fixture.sshd.hostKeyPath, "utf8")
  const goodKey = fixture.sshd.clientKey
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await openMachinesList(page)
    await openMachineDetail(page)
    await click(page, ".machine-credential-open")
    await page.waitFor(`Boolean(document.querySelector('.machine-credential-form'))`, 10_000)
    const formFacts = await page.evaluate<Record<string, any>>(`(() => {
      const select = document.getElementById('machine-credential-type')
      const actions = document.querySelector('.machine-credential-form .machine-detail-actions')
      const buttons = actions ? Array.from(actions.querySelectorAll(':scope > .machine-btn')) : []
      const save = document.querySelector('.machine-credential-form .machine-btn-primary')
      const key = document.getElementById('machine-credential-key')
      return {
        options: select ? Array.from(select.options).map((option) => option.value) : [],
        keyTag: key ? key.tagName : '',
        saveText: save ? (save.textContent || '').trim() : '',
        firstButtonText: buttons[0] ? (buttons[0].textContent || '').trim() : '',
      }
    })()`)
    assert.deepEqual(formFacts.options, ["local", "key", "agent"])
    assert.equal(formFacts.keyTag, "TEXTAREA")
    assert.equal(formFacts.saveText, "保存凭据")
    assert.equal(formFacts.firstButtonText, "取消")
    const beforeAudit = await api("GET", `/api/v1/machines/${encodeURIComponent(machineId)}/audit`)
    assert.equal(beforeAudit.status, 200)
    await verifyCredentialBadKey(page, badKey, beforeAudit)
    await verifyCredentialGoodKey(page, beforeAudit)
    await click(page, ".machine-credential-form .machine-detail-actions > .machine-btn")
    await page.waitFor(`!document.querySelector('.machine-credential-form')`, 10_000)
    assert.equal(await pageHasText(page, badKey), false, "credential cancel removes bad key from DOM and values")
    assert.equal(await pageHasText(page, goodKey), false, "credential cancel removes good key from DOM and values")
    assert.equal(await pageHasText(page, "BEGIN OPENSSH PRIVATE KEY"), false, "credential cancel leaves no key marker")
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `credential draft console errors: ${errors.join('\n')}`)
})

async function verifyEditLatestResult(page: PageContext): Promise<void> {
  await openMachinesList(page)
  await openMachineDetail(page)
  await click(page, ".machine-detail-edit")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form'))`, 10_000)
  await setFetchDelay(page, "/api/v1/machines/test", 600, 1)
  await resetFetchLog(page)
  await click(page, ".machine-edit-test")
  const busy = await page.evaluate<Record<string, any>>(`(() => {
    const button = document.querySelector('.machine-edit-test')
    const root = document.querySelector('.machine-edit-form .machine-draft-result')
    return {
      disabled: Boolean(button && button.disabled),
      text: button ? (button.textContent || '').trim() : '',
      testing: Boolean(root && root.querySelector('.machine-draft-testing')),
      live: root ? root.getAttribute('aria-live') || '' : '',
    }
  })()`)
  assert.equal(busy.disabled, true)
  assert.equal(busy.text, "测试中…")
  assert.equal(busy.testing, true)
  assert.equal(busy.live, "polite")
  await click(page, ".machine-edit-test")
  await click(page, ".machine-edit-test")
  await page.waitFor(`(() => {
    const button = document.querySelector('.machine-edit-test')
    return Boolean(button && !button.disabled && document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="ok"]'))
  })()`, 25_000)
  const firstLog = testRequests(await fetchLogOf(page))
  assert.equal(firstLog.length, 1, "busy edit test sends one request")
  const firstBody = firstLog[0].body
  assert.equal(firstBody?.machineId, machineId)
  assert.equal(firstBody?.port, fixture.sshd.port)
  assert.equal(firstBody?.roots, undefined)
  await clearFetchDelay(page)
  await setField(page, ".machine-edit-port", String(fixture.proxy.port))
  await resetFetchLog(page)
  await click(page, ".machine-edit-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-confirm'))`, 25_000)
  await click(page, ".machine-edit-form .machine-draft-confirm")
  await page.waitFor(`(() => {
    const button = document.querySelector('.machine-edit-test')
    return Boolean(button && !button.disabled && document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="ok"]'))
  })()`, 25_000)
  const secondLog = testRequests(await fetchLogOf(page))
  const secondBody = secondLog[secondLog.length - 1]?.body
  assert.equal(secondBody?.machineId, machineId)
  assert.equal(secondBody?.port, fixture.proxy.port)
  assert.notEqual(secondBody?.port, firstBody?.port, "payload port changes between tests")
  assert.equal(secondBody?.roots, undefined)
  const resultCount = await page.evaluate<number>(`document.querySelectorAll('.machine-edit-form .machine-draft-result').length`)
  assert.equal(resultCount, 1, "only one draft result panel is shown")
  const facts = await draftFacts(page, ".machine-edit-form .machine-draft-result")
  assert.equal(facts.result, "ok")
  assert.equal(facts.summary, "测试通过")
  assertAllStepsOk(facts, "edit second port")
  const log = await fetchLogOf(page)
  assert.equal(log.some((entry) => entry.method === "PATCH"), false, "edit draft tests do not save")
  await click(page, ".machine-edit-form .machine-detail-actions > .machine-btn")
  await page.waitFor(`!document.querySelector('.machine-edit-form')`, 10_000)
}
test("edit draft test disables the button while busy and shows only the latest draft result", async () => {
  await setLanguage("zh-CN")
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await verifyEditLatestResult(page)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `edit latest-result console errors: ${errors.join('\n')}`)
})

async function assertWizardLabels(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ total: number; missing: string[]; buttons: string[]; radios: number; selects: number; rootFields: number }>(`(() => {
    const form = document.querySelector('#machine-wizard-form')
    if (!form) return { total: 0, missing: ['#machine-wizard-form'], buttons: ['#machine-wizard-form'], radios: 0, selects: 0, rootFields: 0 }
    const controls = Array.from(form.querySelectorAll('input, select, textarea'))
    const missing = []
    for (const node of controls) {
      const aria = node.getAttribute('aria-label')
      const wrapped = node.closest('label')
      const explicit = node.id ? form.querySelector('label[for="' + node.id + '"]') : null
      if (!(aria && aria.trim() !== '') && !wrapped && !explicit) {
        missing.push(node.tagName.toLowerCase() + (node.id ? '#' + node.id : '') + (node.name ? '[name=' + node.name + ']' : ''))
      }
    }
    const buttons = []
    for (const node of Array.from(form.querySelectorAll('button'))) {
      if (node.hidden || node.getClientRects().length === 0) continue
      const text = (node.innerText || '').trim()
      const aria = (node.getAttribute('aria-label') || '').trim()
      if (text === '' && aria === '') buttons.push(String(node.className || node.id || 'button'))
    }
    return {
      total: controls.length,
      missing,
      buttons,
      radios: form.querySelectorAll('input[type="radio"]').length,
      selects: form.querySelectorAll('select').length,
      rootFields: form.querySelectorAll('.machine-root-path, .machine-root-editor, #machine-default-root').length,
    }
  })()`)
  assert.ok(facts.total > 0, `${label}: wizard form has controls`)
  assert.deepEqual(facts.missing, [], `${label}: controls without a label: ${facts.missing.join(', ')}`)
  assert.deepEqual(facts.buttons, [], `${label}: buttons without accessible text: ${facts.buttons.join(', ')}`)
  assert.ok(facts.radios >= 2, `${label}: key and agent radios exist`)
  assert.equal(facts.rootFields, 0, `${label}: wizard has no directory fields`)
}
async function assertWizardActions(page: PageContext, copy: (typeof COPY)[Variant["locale"]]): Promise<void> {
  const facts = await page.evaluate<Record<string, any>>(`(() => {
    const actions = document.querySelector('#machine-wizard-form .machine-wizard-actions')
    const buttons = actions ? Array.from(actions.querySelectorAll('button')) : []
    const test = document.getElementById('machine-wizard-draft-test')
    const next = document.getElementById('machine-wizard-next')
    return {
      count: buttons.length,
      ids: buttons.map((node) => node.id || ''),
      texts: buttons.map((node) => (node.innerText || '').trim()),
      testText: test ? (test.innerText || '').trim() : '',
      testDisabled: Boolean(test && test.disabled),
      nextText: next ? (next.innerText || '').trim() : '',
      nextType: next ? next.getAttribute('type') || '' : '',
    }
  })()`)
  assert.equal(facts.count, 3, "wizard has cancel, test connection and create buttons")
  assert.equal(facts.ids[1], "machine-wizard-draft-test")
  assert.equal(facts.ids[2], "machine-wizard-next")
  assert.equal(facts.texts[0], copy.cancel)
  assert.equal(facts.testText, copy.testConnection)
  assert.equal(facts.testDisabled, false)
  assert.equal(facts.nextText, copy.createAndTest)
  assert.equal(facts.nextType, "submit")
}
async function assertTouchHeights(page: PageContext, selectors: string[], label: string): Promise<void> {
  const small = await page.evaluate<Array<{ selector: string; text: string; height: number }>>(`(() => {
    const out = []
    for (const selector of ${JSON.stringify(selectors)}) {
      for (const node of document.querySelectorAll(selector)) {
        if (node.hidden || node.getClientRects().length === 0) continue
        const style = getComputedStyle(node)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        const rect = node.getBoundingClientRect()
        if (rect.height <= 0 || rect.width <= 0) continue
        if (rect.height < 43.5) out.push({ selector, text: String(node.textContent || node.value || '').trim().slice(0, 30), height: Math.round(rect.height * 10) / 10 })
      }
    }
    return out
  })()`)
  assert.deepEqual(small, [], `${label}: touch targets smaller than 44px: ${JSON.stringify(small)}`)
}
async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; wizard: number }>(`(() => {
    const overflow = (node) => node ? node.scrollWidth - node.clientWidth : 0
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      wizard: overflow(document.getElementById('machines-wizard')),
    }
  })()`)
  assert.equal(facts.doc <= 1, true, `${label}: document overflows horizontally by ${facts.doc}px`)
  assert.equal(facts.wizard <= 1, true, `${label}: #machines-wizard overflows horizontally by ${facts.wizard}px`)
}
async function setReducedMotion(page: PageContext, variant: Variant): Promise<void> {
  const features = [
    { name: "prefers-color-scheme", value: variant.scheme },
    { name: "hover", value: variant.viewport.mobile ? "none" : "hover" },
    { name: "pointer", value: variant.viewport.mobile ? "coarse" : "fine" },
    { name: "prefers-reduced-motion", value: "reduce" },
  ]
  await page.devtools.send("Emulation.setEmulatedMedia", { media: "", features }, page.sessionId)
}
async function buttonTransitions(page: PageContext): Promise<string[]> {
  return await page.evaluate<string[]>(`Array.from(document.querySelectorAll('#machine-wizard-form .machine-btn')).map((node) => getComputedStyle(node).transitionDuration)`)
}
async function verifyVariantStepOne(page: PageContext, variant: Variant, copy: (typeof COPY)[Variant["locale"]]): Promise<void> {
  await setReducedMotion(page, variant)
  await page.waitFor(`document.documentElement.lang === ${JSON.stringify(variant.locale)}`, 15_000)
  await installFetchProbe(page)
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('#machines-list .machine-row[data-machine-id="local"]'))`, 15_000)
  await openWizard(page)
  await assertWizardLabels(page, variant.name)
  await assertWizardActions(page, copy)
  assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-reduced-motion: reduce)').matches`), true, `${variant.name}: reduced motion emulated`)
  const transitions = await buttonTransitions(page)
  assert.ok(transitions.length > 0, `${variant.name}: wizard buttons have computed transitions`)
  assert.deepEqual(transitions.filter((value) => value !== "0s"), [], `${variant.name}: reduced motion makes button transitions 0s: ${JSON.stringify(transitions)}`)
  await assertNoOverflow(page, `${variant.name} step1`)
  if (variant.viewport.mobile) {
    await assertTouchHeights(page, ["#machine-wizard-form button", "#machine-wizard-form .machine-auth-option"], `${variant.name} step1`)
  }
  await page.screenshot(path.join(SHOTS, `machine-draft-step1-${variant.name}.png`))
}
async function verifyVariantNeedsTrust(page: PageContext, variant: Variant, copy: (typeof COPY)[Variant["locale"]]): Promise<void> {
  const key = fixture.sshd.clientKey
  await fillWizard(page, `variant-${variant.name}`, "127.0.0.1", String(fixture.sshd.port), "root", key)
  await click(page, "#machine-wizard-draft-test")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-confirm'))`, 30_000)
  const facts = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
  assert.equal(facts.live, "polite", `${variant.name}: result aria-live`)
  assert.equal(facts.confirm, true, `${variant.name}: fingerprint confirmation shown`)
  assert.match(facts.fingerprint, /^SHA256:/u, `${variant.name}: SHA256 fingerprint`)
  assert.ok(facts.summary.includes(copy.pending), `${variant.name}: pending summary: ${facts.summary}`)
  assert.equal(facts.summaryRole, "alert", `${variant.name}: pending summary role alert`)
  assert.equal(facts.summaryFail, true, `${variant.name}: pending summary failure style`)
  assert.ok(facts.hint.includes(copy.trustHint), `${variant.name}: trust hint: ${facts.hint}`)
  assert.equal(await resultHasSecret(page, "#machine-wizard-form .machine-draft-result", key), false, `${variant.name}: result hides key`)
  assert.equal(await remoteMachineCount(), 1, `${variant.name}: draft test creates no machine`)
  await assertNoOverflow(page, `${variant.name} needs trust`)
  if (variant.viewport.mobile) {
    await assertTouchHeights(page, ["#machine-wizard-form button"], `${variant.name} needs trust`)
  }
  await page.screenshot(path.join(SHOTS, `machine-draft-${variant.name}.png`))
  if (variant.viewport.mobile) {
    await page.devtools.send("Emulation.setDeviceMetricsOverride", { width: MOBILE_NARROW.width, height: MOBILE_NARROW.height, deviceScaleFactor: MOBILE_NARROW.dpr, mobile: true }, page.sessionId)
    await sleep(80)
    await assertNoOverflow(page, `${variant.name} 388 narrow`)
    await assertTouchHeights(page, ["#machine-wizard-form button"], `${variant.name} 388 narrow`)
    await page.devtools.send("Emulation.setDeviceMetricsOverride", { width: variant.viewport.width, height: variant.viewport.height, deviceScaleFactor: variant.viewport.dpr, mobile: true }, page.sessionId)
    await sleep(80)
  }
}
async function cancelVariantWizard(page: PageContext, variant: Variant): Promise<void> {
  await click(page, "#machine-wizard-form .machine-wizard-actions > .machine-btn")
  await page.waitFor(`document.getElementById('machines-wizard').hidden`, 10_000)
  assert.equal(await pageHasText(page, fixture.sshd.clientKey), false, `${variant.name}: cancel clears the hidden key`)
  assert.equal(await remoteMachineCount(), 1, `${variant.name}: cancel creates no extra machine`)
}
async function verifyVariant(variant: Variant): Promise<void> {
  const copy = COPY[variant.locale]
  await setLanguage(variant.locale)
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme)
  try {
    await verifyVariantStepOne(page, variant, copy)
    await verifyVariantNeedsTrust(page, variant, copy)
    await cancelVariantWizard(page, variant)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `${variant.name} console errors: ${errors.join('\n')}`)
}
test("machine draft wizard works across desktop/mobile, light/dark, zh/en and reduced motion", async () => {
  const variants: Variant[] = [
    { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light", locale: "zh-CN" },
    { name: "desktop-light-en", viewport: DESKTOP, scheme: "light", locale: "en-US" },
    { name: "desktop-dark-zh", viewport: DESKTOP, scheme: "dark", locale: "zh-CN" },
    { name: "desktop-dark-en", viewport: DESKTOP, scheme: "dark", locale: "en-US" },
    { name: "mobile-light-zh", viewport: MOBILE, scheme: "light", locale: "zh-CN" },
    { name: "mobile-light-en", viewport: MOBILE, scheme: "light", locale: "en-US" },
    { name: "mobile-dark-zh", viewport: MOBILE, scheme: "dark", locale: "zh-CN" },
    { name: "mobile-dark-en", viewport: MOBILE, scheme: "dark", locale: "en-US" },
  ]
  assert.equal(variants.length, 8)
  for (const variant of variants) await verifyVariant(variant)
  await setLanguage("zh-CN")
})
