import assert from "node:assert/strict"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { resolveMachineFromDb } from "../../src/machines/service.ts"
import { validateRemoteDirectory } from "../../src/machines/remote-env.ts"
import { execSsh } from "../../src/machines/ssh.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-llm.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { startSocks5Proxy, type Socks5ProxyHandle } from "../support/socks5.ts"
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
const SHOTS = "/tmp/ctrl-ssh-proxy-shots"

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

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  tempHome: string
  sshd: SshdFixture
  jumpSshd: SshdFixture
  socks: Socks5ProxyHandle
  llm: FakeLlm
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  url: string
  origin: string
}

interface Variant {
  name: string
  viewport: Viewport
  scheme: "light" | "dark"
  locale: "zh-CN" | "en-US"
}

const COPY = {
  "zh-CN": {
    proxyAria: "SSH 代理（可选）",
    options: [
      { value: "none", text: "不使用代理" },
      { value: "jump", text: "ProxyJump（跳板机）" },
      { value: "command", text: "ProxyCommand" },
      { value: "socks5", text: "SOCKS5 代理" },
    ],
    hostAria: "SOCKS5 主机",
    portAria: "端口",
    usernameAria: "用户名（可选）",
    secretAria: "密码（可选，只写）",
    proxyLabel: "SSH 代理",
    proxySummary: "SSH 代理连接失败，请检查代理配置以及本地代理是否可用",
    proxyDetail: "SSH 代理连接失败：请检查 ProxyJump/ProxyCommand/SOCKS5 配置、本机代理地址与端口，以及跳板机认证/已知主机。",
    pending: "主机密钥待确认",
    passed: "测试通过",
    trustHint: "仅用于本次测试，不会保存信任",
  },
  "en-US": {
    proxyAria: "SSH proxy (optional)",
    options: [
      { value: "none", text: "No proxy" },
      { value: "jump", text: "ProxyJump (jump host)" },
      { value: "command", text: "ProxyCommand" },
      { value: "socks5", text: "SOCKS5 proxy" },
    ],
    hostAria: "SOCKS5 host",
    portAria: "Port",
    usernameAria: "Username (optional)",
    secretAria: "Password (optional, write-only)",
    proxyLabel: "SSH proxy",
    proxySummary: "SSH proxy connection failed; check the proxy configuration and that the local proxy is reachable",
    proxyDetail: "SSH proxy connection failed: check ProxyJump/ProxyCommand/SOCKS5 settings, the local proxy address and port, and jump-host credentials/known hosts.",
    pending: "Host key pending confirmation",
    passed: "Test passed",
    trustHint: "Used for this test only and not saved",
  },
} as const

const VARIANTS: Variant[] = [
  { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light", locale: "zh-CN" },
  { name: "desktop-dark-en", viewport: DESKTOP, scheme: "dark", locale: "en-US" },
  { name: "mobile-light-en", viewport: MOBILE, scheme: "light", locale: "en-US" },
  { name: "mobile-dark-zh", viewport: MOBILE, scheme: "dark", locale: "zh-CN" },
]

let fixture: Fixture
let savedMachineId = ""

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
  assert.equal(reply.status, 200, `set language ${locale}: ${reply.text}`)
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

async function textOf(page: PageContext, selector: string): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    return node ? (node.innerText || node.textContent || '').trim() : ''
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

async function openWork(page: PageContext, name: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector('[data-work-open="${name}"]')
    if (!node) throw new Error('missing work entry ${name}')
    node.click()
    return true
  })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="${name}"]').hidden`, 15_000)
}

async function installFetchProbe(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    if (window.__proxyE2eFetchInstalled === true) return true
    window.__proxyE2eFetchInstalled = true
    window.__proxyE2eFetchLog = []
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
      if (url.includes('/api/v1/machines')) window.__proxyE2eFetchLog.push(entry)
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
  await page.evaluate(`(() => { window.__proxyE2eFetchLog = []; return true })()`)
}

async function fetchLogOf(page: PageContext): Promise<FetchEntry[]> {
  return await page.evaluate<FetchEntry[]>(`window.__proxyE2eFetchLog || []`)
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

async function openDetailForMachine(page: PageContext, id: string): Promise<void> {
  await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="${id}"]'))`, 15_000)
  await click(page, `.machine-row[data-machine-id="${id}"] .machine-card-main`)
  await page.waitFor(`Boolean(document.querySelector('#machines-detail .machine-detail'))`, 15_000)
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
  assert.equal(facts.steps.length, 4, `${label}: shows four connection steps`)
}

async function readProxyRow(page: PageContext, label: string): Promise<{ key: string; value: string } | null> {
  return await page.evaluate<{ key: string; value: string } | null>(`(() => {
    const rows = Array.from(document.querySelectorAll('#machines-detail .machine-detail-row'))
    for (const row of rows) {
      const key = (row.querySelector('.machine-detail-key')?.textContent || '').trim()
      const value = (row.querySelector('.machine-detail-value')?.textContent || '').trim()
      if (key.includes(${JSON.stringify(label)})) return { key, value }
    }
    return null
  })()`)
}

async function proxyFacts(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const select = document.querySelector('.machine-proxy-type')
    const options = select ? Array.from(select.options).map((option) => ({ value: option.value, text: (option.textContent || '').trim() })) : []
    const info = (selector) => {
      const node = document.querySelector(selector)
      if (!node) return null
      return {
        hidden: node.hidden,
        visible: node.getClientRects().length > 0,
        type: node.type || '',
        aria: node.getAttribute('aria-label') || '',
        value: node.value || '',
      }
    }
    const wrapper = document.querySelector('.machine-proxy-fields')
    return {
      selectAria: select ? select.getAttribute('aria-label') || '' : '',
      value: select ? select.value : '',
      options,
      proxyType: wrapper ? wrapper.dataset.proxyType || '' : '',
      jump: info('.machine-proxy-jump'),
      command: info('.machine-proxy-command'),
      host: info('.machine-proxy-socks-host'),
      port: info('.machine-proxy-socks-port'),
      username: info('.machine-proxy-socks-username'),
      secret: info('.machine-proxy-socks-password'),
    }
  })()`)
}

async function assertProxyFormA11y(page: PageContext, variant: Variant, copy: (typeof COPY)[Variant["locale"]]): Promise<void> {
  const facts = await proxyFacts(page)
  assert.equal(facts.selectAria, copy.proxyAria, `${variant.name}: proxy select aria-label`)
  assert.equal(facts.value, "socks5", `${variant.name}: socks5 selected`)
  assert.deepEqual(facts.options, copy.options, `${variant.name}: proxy select options`)
  assert.equal(facts.proxyType, "socks5", `${variant.name}: proxy fields dataset type`)
  assert.ok(facts.host && facts.host.hidden === false && facts.host.visible === true, `${variant.name}: socks host visible`)
  assert.ok(facts.port && facts.port.hidden === false && facts.port.visible === true, `${variant.name}: socks port visible`)
  assert.ok(facts.username && facts.username.hidden === false && facts.username.visible === true, `${variant.name}: socks username visible`)
  assert.ok(facts.secret && facts.secret.hidden === false && facts.secret.visible === true, `${variant.name}: socks secret visible`)
  assert.ok(facts.jump && facts.jump.hidden === true && facts.jump.visible === false, `${variant.name}: jump hidden`)
  assert.ok(facts.command && facts.command.hidden === true && facts.command.visible === false, `${variant.name}: command hidden`)
  assert.equal(facts.host.aria, copy.hostAria, `${variant.name}: socks host aria-label`)
  assert.equal(facts.port.aria, copy.portAria, `${variant.name}: socks port aria-label`)
  assert.equal(facts.username.aria, copy.usernameAria, `${variant.name}: socks username aria-label`)
  assert.equal(facts.secret.aria, copy.secretAria, `${variant.name}: socks secret aria-label`)
  assert.equal(facts.secret.type, "password", `${variant.name}: socks secret input type`)
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; wizard: number }>(`(() => {
    const doc = document.documentElement
    const wizard = document.getElementById('machines-wizard')
    return {
      doc: doc.scrollWidth - doc.clientWidth,
      wizard: wizard ? wizard.scrollWidth - wizard.clientWidth : 0,
    }
  })()`)
  assert.equal(facts.doc <= 1, true, `${label}: document overflows horizontally by ${facts.doc}px`)
  assert.equal(facts.wizard <= 1, true, `${label}: wizard overflows horizontally by ${facts.wizard}px`)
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

before(async () => {
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const jumpSshd = await startSshdFixture()
  if (jumpSshd === undefined) throw new Error("jump sshd fixture is unavailable")
  const socks = await startSocks5Proxy({ targetHost: "127.0.0.1", targetPort: sshd.port })
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-proxy-e2e-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-proxy-e2e-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-proxy-e2e-chrome-"))
  const tempHome = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-proxy-e2e-home-"))
  chmodSync(tempHome, 0o700)
  const sshDir = path.join(tempHome, ".ssh")
  mkdirSync(sshDir, { recursive: true, mode: 0o700 })
  chmodSync(sshDir, 0o700)
  const defaultKeyPath = path.join(sshDir, "id_ed25519")
  writeFileSync(defaultKeyPath, sshd.clientKey, { mode: 0o600 })
  chmodSync(defaultKeyPath, 0o600)
  copyFileSync(`${sshd.clientKeyPath}.pub`, path.join(jumpSshd.dir, "authorized_keys"))
  chmodSync(path.join(jumpSshd.dir, "authorized_keys"), 0o600)
  const jumpPub = readFileSync(`${jumpSshd.hostKeyPath}.pub`, "utf8").trim().split(/\s+/u)
  const jumpKnownHosts = path.join(sshDir, "jump_known_hosts")
  writeFileSync(jumpKnownHosts, `[127.0.0.1]:${jumpSshd.port} ${jumpPub[0]} ${jumpPub[1]}\n`, { mode: 0o600 })
  chmodSync(jumpKnownHosts, 0o600)
  const configPath = path.join(sshDir, "config")
  writeFileSync(
    configPath,
    `Host bastion\n  HostName 127.0.0.1\n  User root\n  Port ${jumpSshd.port}\n  IdentityFile ${defaultKeyPath}\n  IdentitiesOnly yes\n  UserKnownHostsFile ${jumpKnownHosts}\n  StrictHostKeyChecking yes\n`,
    { mode: 0o600 },
  )
  chmodSync(configPath, 0o600)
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
    agent: "machines-ssh-proxy-e2e",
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
    sshd,
    jumpSshd,
    socks,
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
  await fixture.socks.close()
  fixture.sshd.dispose()
  fixture.jumpSshd.dispose()
  await fixture.llm.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
  await rmTree(fixture.tempHome)
  if (process.env.CTRL_KEEP_SHOTS === "0") rmSync(SHOTS, { recursive: true, force: true })
})

async function fillKeySocksWizard(page: PageContext, name: string, port: string, key: string): Promise<void> {
  await openMachinesList(page)
  await openWizard(page)
  await setField(page, "#machine-name", name)
  await setField(page, "#machine-host", "127.0.0.1")
  await setField(page, "#machine-port", String(fixture.sshd.port))
  await setField(page, "#machine-username", "root")
  await click(page, 'input.machine-auth-radio[value="key"]')
  await page.waitFor(`Boolean(document.getElementById('machine-private-key')) && !document.getElementById('machine-private-key').hidden`, 5_000)
  await setField(page, "#machine-private-key", key)
  await selectValue(page, ".machine-proxy-type", "socks5")
  await page.waitFor(`!document.querySelector('.machine-proxy-socks')?.hidden && !document.querySelector('.machine-proxy-socks-host')?.hidden`, 5_000)
  await setField(page, ".machine-proxy-socks-host", "127.0.0.1")
  await setField(page, ".machine-proxy-socks-port", port)
}

async function trustAndFinishWizard(page: PageContext): Promise<void> {
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('#machines-wizard .machine-wizard-trust'))`, 30_000)
  const fingerprint = await textOf(page, "#machines-wizard .machine-fingerprint")
  assert.match(fingerprint, /^SHA256:/u)
  await click(page, "#machines-wizard .machine-wizard-trust")
  await page.waitFor(`Boolean(document.querySelector('#machines-wizard .machine-wizard-finish')) && document.querySelector('#machines-wizard .machine-wizard-finish')?.disabled === false`, 30_000)
  await page.waitFor(`Boolean(document.querySelector('#machines-wizard .machine-wizard-facts'))`, 30_000)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#machines-wizard .machine-probe-error').length`), 0)
  await click(page, "#machines-wizard .machine-wizard-finish")
  await page.waitFor(`document.getElementById('machines-wizard').hidden && Boolean(document.querySelector('#machines-list .machine-row[data-machine-id^="mach-"]'))`, 20_000)
}

async function assertSavedSocksMachineFlow(page: PageContext, key: string): Promise<void> {
  const list = await api("GET", "/api/v1/machines")
  const detail = await api("GET", `/api/v1/machines/${encodeURIComponent(savedMachineId)}`)
  assert.equal(list.status, 200, list.text)
  assert.equal(detail.status, 200, detail.text)
  for (const reply of [list, detail]) {
    assert.equal(reply.text.includes(key.trim()), false, "API reply hides private key")
    assert.equal(reply.text.includes("BEGIN OPENSSH PRIVATE KEY"), false, "API reply hides key marker")
    assert.equal(reply.text.includes('"password"'), false, "API reply hides proxy secret field")
  }
  assert.deepEqual(detail.json.proxy, { type: "socks5", host: "127.0.0.1", port: fixture.socks.port, hasPassword: false })
  assert.equal(detail.json.authType, "key")
  const listMachine = (list.json.machines || []).find((machine: any) => machine.id === savedMachineId)
  assert.ok(listMachine, "list includes created machine")
  assert.deepEqual(listMachine.proxy, { type: "socks5", host: "127.0.0.1", port: fixture.socks.port, hasPassword: false })
  await openDetailForMachine(page, savedMachineId)
  await page.waitFor(`Boolean(document.querySelector('#machines-detail .machine-detail-row'))`, 10_000)
  const proxyRow = await readProxyRow(page, "SSH 代理")
  assert.ok(proxyRow, "detail shows SSH proxy row")
  assert.ok(proxyRow.value.includes(`SOCKS5 127.0.0.1:${fixture.socks.port}`), `detail proxy row value: ${proxyRow.value}`)
  await page.screenshot(path.join(SHOTS, "desktop-light-zh-detail-proxy.png"))
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "memory db is available")
  const machine = resolveMachineFromDb(db, savedMachineId)
  assert.ok(machine, "saved machine resolves from db")
  assert.deepEqual(machine.proxy, { type: "socks5", host: "127.0.0.1", port: fixture.socks.port })
  const resolved = await validateRemoteDirectory(machine, fixture.root, "/tmp")
  assert.equal(resolved, "/tmp")
  const exec = await execSsh(machine, fixture.root, "cd /tmp && echo proxy-e2e-ok", { homeDir: fixture.tempHome })
  assert.equal(exec.exitCode, 0, exec.stderr.toString("utf8"))
  assert.ok(exec.stdout.toString("utf8").includes("proxy-e2e-ok"), exec.stdout.toString("utf8"))
  const audit = await api("GET", `/api/v1/machines/${encodeURIComponent(savedMachineId)}/audit`)
  assert.equal(audit.status, 200, audit.text)
  assert.ok(Array.isArray(audit.json.items) && audit.json.items.length > 0, "audit has rows")
}

async function assertDeadProxyWizardFailure(page: PageContext, key: string, copy: (typeof COPY)[Variant["locale"]]): Promise<void> {
  await resetFetchLog(page)
  await click(page, "#machine-wizard-draft-test")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="fail"]'))`, 30_000)
  const fail = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
  assert.equal(fail.live, "polite")
  assert.equal(fail.summary, copy.proxySummary)
  assert.equal(fail.summaryRole, "alert")
  assert.equal(fail.summaryFail, true)
  assert.equal(fail.detail, copy.proxyDetail)
  assert.equal(fail.confirm, false)
  const failLog = await fetchLogOf(page)
  const failReq = failLog.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/test")).pop()
  assert.ok(failReq, "dead proxy draft request captured")
  assert.deepEqual(failReq.body.proxy, { type: "socks5", host: "127.0.0.1", port: 1 })
  assert.equal(failReq.body.auth?.privateKey, "[redacted]")
  assert.equal(failLog.some((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines")), false, "failed draft creates no machine")
  const kept = await page.evaluate<Record<string, any>>(`(() => ({
    name: document.getElementById('machine-name')?.value || '',
    host: document.getElementById('machine-host')?.value || '',
    port: document.getElementById('machine-port')?.value || '',
    username: document.getElementById('machine-username')?.value || '',
    keyMatches: document.getElementById('machine-private-key')?.value === ${JSON.stringify(key)},
    authKey: Boolean(document.querySelector('input.machine-auth-radio[value="key"]')?.checked),
    proxyType: document.querySelector('.machine-proxy-type')?.value || '',
    socksHost: document.querySelector('.machine-proxy-socks-host')?.value || '',
    socksPort: document.querySelector('.machine-proxy-socks-port')?.value || '',
  }))()`)
  assert.equal(kept.name, "proxy-retry")
  assert.equal(kept.host, "127.0.0.1")
  assert.equal(kept.port, String(fixture.sshd.port))
  assert.equal(kept.username, "root")
  assert.equal(kept.keyMatches, true)
  assert.equal(kept.authKey, true)
  assert.equal(kept.proxyType, "socks5")
  assert.equal(kept.socksHost, "127.0.0.1")
  assert.equal(kept.socksPort, "1")
}

async function assertDeadProxyEditState(page: PageContext, copy: (typeof COPY)[Variant["locale"]]): Promise<void> {
  const prefill = await page.evaluate<Record<string, string>>(`(() => ({
    type: document.querySelector('.machine-edit-form .machine-proxy-type')?.value || '',
    host: document.querySelector('.machine-edit-form .machine-proxy-socks-host')?.value || '',
    port: document.querySelector('.machine-edit-form .machine-proxy-socks-port')?.value || '',
  }))()`)
  assert.equal(prefill.type, "socks5")
  assert.equal(prefill.host, "127.0.0.1")
  assert.equal(prefill.port, String(fixture.socks.port))
  await setField(page, ".machine-edit-form .machine-proxy-socks-port", "1")
  await resetFetchLog(page)
  await click(page, ".machine-edit-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="fail"]'))`, 30_000)
  const editFail = await draftFacts(page, ".machine-edit-form .machine-draft-result")
  assert.equal(editFail.live, "polite")
  assert.equal(editFail.summary, copy.proxySummary)
  assert.equal(editFail.summaryRole, "alert")
  assert.equal(editFail.summaryFail, true)
  assert.equal(editFail.detail, copy.proxyDetail)
  const editFailLog = await fetchLogOf(page)
  const editFailReq = editFailLog.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/test")).pop()
  assert.ok(editFailReq, "edit dead proxy draft request captured")
  assert.equal(editFailReq.body.machineId, savedMachineId)
  assert.deepEqual(editFailReq.body.proxy, { type: "socks5", host: "127.0.0.1", port: 1 })
  assert.equal(editFailLog.some((entry) => entry.method === "PATCH"), false, "failed edit draft does not save")
  const editKept = await page.evaluate<Record<string, string>>(`(() => ({
    host: document.querySelector('.machine-edit-form .machine-edit-host')?.value || '',
    port: document.querySelector('.machine-edit-form .machine-edit-port')?.value || '',
    username: document.querySelector('.machine-edit-form .machine-edit-username')?.value || '',
    proxyHost: document.querySelector('.machine-edit-form .machine-proxy-socks-host')?.value || '',
    proxyPort: document.querySelector('.machine-edit-form .machine-proxy-socks-port')?.value || '',
  }))()`)
  assert.equal(editKept.host, "127.0.0.1")
  assert.equal(editKept.port, String(fixture.sshd.port))
  assert.equal(editKept.username, "root")
  assert.equal(editKept.proxyHost, "127.0.0.1")
  assert.equal(editKept.proxyPort, "1")
  const unchanged = await api("GET", `/api/v1/machines/${encodeURIComponent(savedMachineId)}`)
  assert.equal(unchanged.status, 200, unchanged.text)
  assert.equal(unchanged.json.proxy.port, fixture.socks.port)
}

async function assertJumpEditFields(page: PageContext): Promise<void> {
  const jumpFields = await page.evaluate<Record<string, any>>(`(() => {
    const jump = document.querySelector('.machine-edit-form .machine-proxy-jump')
    const host = document.querySelector('.machine-edit-form .machine-proxy-socks-host')
    const wrapper = document.querySelector('.machine-edit-form .machine-proxy-fields')
    return {
      proxyType: wrapper ? wrapper.dataset.proxyType || '' : '',
      jumpHidden: jump ? jump.hidden : true,
      jumpVisible: jump ? jump.getClientRects().length > 0 : false,
      jumpAria: jump ? jump.getAttribute('aria-label') || '' : '',
      socksHidden: host ? host.hidden : false,
      value: jump ? jump.value : '',
    }
  })()`)
  assert.equal(jumpFields.proxyType, "jump")
  assert.equal(jumpFields.jumpHidden, false)
  assert.equal(jumpFields.jumpVisible, true)
  assert.equal(jumpFields.socksHidden, true)
  assert.equal(jumpFields.value, "root@bastion")
  assert.ok(String(jumpFields.jumpAria).length > 0, "jump input has aria-label")
}

async function assertJumpRuntimeFlow(jumpId: string): Promise<void> {
  const tested = await api("POST", `/api/v1/machines/${encodeURIComponent(jumpId)}/test`)
  assert.equal(tested.status, 200, tested.text)
  assert.equal(tested.json.needsTrust, true, tested.text)
  const jumpFingerprint = tested.json.fingerprint || tested.json.steps?.hostKey?.fingerprint || ""
  assert.match(jumpFingerprint, /^SHA256:/u)
  const trusted = await api("POST", `/api/v1/machines/${encodeURIComponent(jumpId)}/trust`, { fingerprint: jumpFingerprint })
  assert.equal(trusted.status, 200, trusted.text)
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "memory db is available")
  const machine = resolveMachineFromDb(db, jumpId)
  assert.ok(machine, "jump machine resolves from db")
  assert.deepEqual(machine.proxy, { type: "jump", jump: "root@bastion" })
  const savedHome = process.env.HOME
  process.env.HOME = fixture.tempHome
  let resolved = ""
  try {
    resolved = await validateRemoteDirectory(machine, fixture.root, "/tmp")
  } finally {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
  }
  assert.equal(resolved, "/tmp")
  const exec = await execSsh(machine, fixture.root, "cd /tmp && echo jump-e2e-ok", { homeDir: fixture.tempHome })
  assert.equal(exec.exitCode, 0, exec.stderr.toString("utf8"))
  assert.ok(exec.stdout.toString("utf8").includes("jump-e2e-ok"), exec.stdout.toString("utf8"))
}

async function assertVariantDetail(page: PageContext, variant: Variant, copy: (typeof COPY)[Variant["locale"]]): Promise<void> {
  const expectedRow = `SOCKS5 127.0.0.1:${fixture.socks.port}`
  await openDetailForMachine(page, savedMachineId)
  await page.waitFor(`(() => {
    const rows = Array.from(document.querySelectorAll('#machines-detail .machine-detail-row'))
    return rows.some((row) => {
      const key = (row.querySelector('.machine-detail-key')?.textContent || '').trim()
      const value = (row.querySelector('.machine-detail-value')?.textContent || '').trim()
      return key.includes(${JSON.stringify(copy.proxyLabel)}) && value.includes(${JSON.stringify(expectedRow)})
    })
  })()`, 15_000)
  const detailRow = await readProxyRow(page, copy.proxyLabel)
  assert.ok(detailRow, `${variant.name}: detail proxy row present`)
  assert.ok(detailRow.value.includes(expectedRow), `${variant.name}: detail proxy row value ${detailRow.value}`)
  await sleep(60)
  await page.screenshot(path.join(SHOTS, `${variant.name}-detail-proxy.png`))
}

async function runProxyVariant(variant: Variant): Promise<void> {
  const copy = COPY[variant.locale]
  await setLanguage(variant.locale)
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme)
  try {
    await page.waitFor(`document.documentElement.lang === ${JSON.stringify(variant.locale)}`, 15_000)
    await openMachinesList(page)
    const beforeCount = (await api("GET", "/api/v1/machines")).json.machines.length
    await openWizard(page)
    await selectValue(page, ".machine-proxy-type", "socks5")
    await page.waitFor(`!document.querySelector('.machine-proxy-socks-host')?.hidden && document.querySelector('.machine-proxy-fields')?.dataset.proxyType === 'socks5'`, 5_000)
    await assertProxyFormA11y(page, variant, copy)
    await setField(page, "#machine-name", `proxy-${variant.name}`)
    await setField(page, "#machine-host", "127.0.0.1")
    await setField(page, "#machine-port", String(fixture.sshd.port))
    await setField(page, "#machine-username", "root")
    await setField(page, ".machine-proxy-socks-host", "127.0.0.1")
    await setField(page, ".machine-proxy-socks-port", String(fixture.socks.port))
    await assertNoOverflow(page, `${variant.name} proxy form`)
    if (variant.viewport.mobile) {
      await assertTouchHeights(page, ["#machine-wizard-form button", "#machine-wizard-form .machine-auth-option"], `${variant.name} proxy form`)
    }
    await page.evaluate(`(() => { document.querySelector('.machine-proxy-section')?.scrollIntoView({ block: 'center' }); return true })()`)
    await sleep(60)
    await page.screenshot(path.join(SHOTS, `${variant.name}-proxy-form.png`))
    await setField(page, ".machine-proxy-socks-port", "1")
    await click(page, "#machine-wizard-draft-test")
    await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="fail"]'))`, 30_000)
    const fail = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
    assert.equal(fail.live, "polite", `${variant.name}: error result aria-live`)
    assert.equal(fail.summary, copy.proxySummary, `${variant.name}: localized proxy summary`)
    assert.equal(fail.detail, copy.proxyDetail, `${variant.name}: localized proxy detail`)
    assert.equal(fail.summaryRole, "alert", `${variant.name}: error summary role alert`)
    assert.equal(fail.summaryFail, true, `${variant.name}: error summary style`)
    assert.equal(fail.confirm, false, `${variant.name}: dead proxy needs no trust confirmation`)
    const retained = await page.evaluate<Record<string, string>>(`(() => ({
      name: document.getElementById('machine-name')?.value || '',
      host: document.getElementById('machine-host')?.value || '',
      port: document.getElementById('machine-port')?.value || '',
      username: document.getElementById('machine-username')?.value || '',
      proxyType: document.querySelector('.machine-proxy-type')?.value || '',
      proxyHost: document.querySelector('.machine-proxy-socks-host')?.value || '',
      proxyPort: document.querySelector('.machine-proxy-socks-port')?.value || '',
    }))()`)
    assert.equal(retained.name, `proxy-${variant.name}`, `${variant.name}: name retained`)
    assert.equal(retained.host, "127.0.0.1", `${variant.name}: host retained`)
    assert.equal(retained.port, String(fixture.sshd.port), `${variant.name}: port retained`)
    assert.equal(retained.username, "root", `${variant.name}: username retained`)
    assert.equal(retained.proxyType, "socks5", `${variant.name}: proxy type retained`)
    assert.equal(retained.proxyHost, "127.0.0.1", `${variant.name}: proxy host retained`)
    assert.equal(retained.proxyPort, "1", `${variant.name}: proxy port retained`)
    await assertNoOverflow(page, `${variant.name} proxy error`)
    if (variant.viewport.mobile) {
      await assertTouchHeights(page, ["#machine-wizard-form button"], `${variant.name} proxy error`)
    }
    await page.evaluate(`(() => { document.querySelector('#machine-wizard-form .machine-draft-result')?.scrollIntoView({ block: 'center' }); return true })()`)
    await sleep(60)
    await page.screenshot(path.join(SHOTS, `${variant.name}-proxy-error.png`))
    await click(page, "#machine-wizard-form .machine-wizard-actions > .machine-btn")
    await page.waitFor(`document.getElementById('machines-wizard').hidden`, 10_000)
    const afterCount = (await api("GET", "/api/v1/machines")).json.machines.length
    assert.equal(afterCount, beforeCount, `${variant.name}: failed draft and cancel create no machine`)
    await assertVariantDetail(page, variant, copy)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `${variant.name} console errors: ${errors.join("\n")}`)
}

test("SSH proxy SOCKS5 full wizard flow, detail row, API redaction and stored runtime exec work", async () => {
  await setLanguage("zh-CN")
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    const key = fixture.sshd.clientKey
    await fillKeySocksWizard(page, "proxy-box", String(fixture.socks.port), key)
    const targetsBefore = fixture.socks.targets.length
    await resetFetchLog(page)
    await click(page, "#machine-wizard-draft-test")
    await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-confirm'))`, 30_000)
    const pending = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
    assert.equal(pending.live, "polite")
    assert.equal(pending.confirm, true)
    assert.match(pending.fingerprint, /^SHA256:/u)
    assert.equal(pending.summaryRole, "alert")
    assert.ok(pending.summary.includes("主机密钥待确认"), `pending summary: ${pending.summary}`)
    assert.ok(pending.hint.includes("仅用于本次测试，不会保存信任"), `trust hint: ${pending.hint}`)
    const draftLog = await fetchLogOf(page)
    const draftReq = draftLog.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/test")).pop()
    assert.ok(draftReq, "draft test request captured")
    assert.deepEqual(draftReq.body.proxy, { type: "socks5", host: "127.0.0.1", port: fixture.socks.port })
    assert.equal(draftReq.body.host, "127.0.0.1")
    assert.equal(draftReq.body.port, fixture.sshd.port)
    assert.equal(draftReq.body.username, "root")
    assert.equal(draftReq.body.auth?.type, "key")
    assert.equal(draftReq.body.auth?.privateKey, "[redacted]")
    await resetFetchLog(page)
    await click(page, "#machine-wizard-form .machine-draft-confirm")
    await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="ok"]'))`, 30_000)
    const ok = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
    assert.equal(ok.result, "ok")
    assert.equal(ok.summary, "测试通过")
    assert.equal(ok.summaryRole, "status")
    assert.equal(ok.confirm, false)
    assertAllStepsOk(ok, "socks5 draft")
    assert.ok(fixture.socks.targets.length > targetsBefore, "SOCKS5 proxy was used")
    assert.ok(fixture.socks.targets.some((target) => target.host === "127.0.0.1" && target.port === fixture.sshd.port), "SOCKS5 target endpoint recorded")
    await trustAndFinishWizard(page)
    const row = await page.evaluate<{ id: string; text: string }>(`(() => {
      const node = document.querySelector('#machines-list .machine-row[data-machine-id^="mach-"]')
      return { id: node?.dataset.machineId || '', text: node?.innerText || '' }
    })()`)
    assert.ok(row.id !== "", "created machine row id")
    savedMachineId = row.id
    assert.match(row.text, /proxy-box/u)
    assert.equal(await pageHasText(page, key.trim()), false, "page hides private key")
    assert.equal(await pageHasText(page, "BEGIN OPENSSH PRIVATE KEY"), false, "page hides key marker")
    await assertSavedSocksMachineFlow(page, key)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `full socks5 flow console errors: ${errors.join("\n")}`)
})

test("dead SOCKS5 proxy shows localized error, keeps values, retries, and edit PATCH carries proxy", async () => {
  await setLanguage("zh-CN")
  const copy = COPY["zh-CN"]
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    const key = fixture.sshd.clientKey
    await fillKeySocksWizard(page, "proxy-retry", "1", key)
    await assertDeadProxyWizardFailure(page, key, copy)
    await setField(page, ".machine-proxy-socks-port", String(fixture.socks.port))
    await resetFetchLog(page)
    await click(page, "#machine-wizard-draft-test")
    await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-confirm'))`, 30_000)
    const retryPending = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
    assert.equal(retryPending.confirm, true)
    assert.match(retryPending.fingerprint, /^SHA256:/u)
    await click(page, "#machine-wizard-form .machine-draft-confirm")
    await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="ok"]'))`, 30_000)
    const retryOk = await draftFacts(page, "#machine-wizard-form .machine-draft-result")
    assert.equal(retryOk.result, "ok")
    assert.equal(retryOk.summary, copy.passed)
    assertAllStepsOk(retryOk, "wizard retry")
    await click(page, "#machine-wizard-form .machine-wizard-actions > .machine-btn")
    await page.waitFor(`document.getElementById('machines-wizard').hidden`, 10_000)
    await openDetailForMachine(page, savedMachineId)
    await click(page, ".machine-detail-edit")
    await page.waitFor(`Boolean(document.querySelector('.machine-edit-form'))`, 10_000)
    await assertDeadProxyEditState(page, copy)
    await setField(page, ".machine-edit-form .machine-proxy-socks-port", String(fixture.socks.port))
    await click(page, ".machine-edit-test")
    await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="ok"]'))`, 30_000)
    const editOk = await draftFacts(page, ".machine-edit-form .machine-draft-result")
    assert.equal(editOk.result, "ok")
    assert.equal(editOk.summary, copy.passed)
    assert.equal(editOk.confirm, false)
    assertAllStepsOk(editOk, "edit retry")
    await setField(page, ".machine-edit-form .machine-edit-tags", "proxy-e2e")
    await resetFetchLog(page)
    await click(page, '.machine-edit-form button[type="submit"]')
    await page.waitFor(`!document.querySelector('.machine-edit-form') && Boolean(document.querySelector('#machines-detail .machine-detail'))`, 15_000)
    await page.waitFor(`Array.from(document.querySelectorAll('#machines-detail .machine-detail-value')).some((node) => (node.textContent || '').includes('SOCKS5 127.0.0.1:${fixture.socks.port}'))`, 10_000)
    const saveLog = await fetchLogOf(page)
    const patch = saveLog.find((entry) => entry.method === "PATCH" && entry.url.endsWith(`/api/v1/machines/${savedMachineId}`))
    assert.ok(patch, "edit save sends PATCH")
    assert.deepEqual(patch.body.proxy, { type: "socks5", host: "127.0.0.1", port: fixture.socks.port })
    assert.deepEqual(patch.body.tags, ["proxy-e2e"])
    const afterSave = await api("GET", `/api/v1/machines/${encodeURIComponent(savedMachineId)}`)
    assert.equal(afterSave.status, 200, afterSave.text)
    assert.equal(afterSave.json.proxy.port, fixture.socks.port)
    assert.deepEqual(afterSave.json.tags, ["proxy-e2e"])
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `dead proxy wizard/edit console errors: ${errors.join("\n")}`)
})

test("ProxyJump local auth edit draft, PATCH save, detail row and runtime exec work", async () => {
  await setLanguage("zh-CN")
  const created = await api("POST", "/api/v1/machines", {
    name: "jump-box",
    host: "127.0.0.1",
    port: fixture.sshd.port,
    username: "root",
    auth: { type: "local" },
  })
  assert.equal(created.status, 201, created.text)
  const jumpId = String(created.json.id)
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await openMachinesList(page)
    await openDetailForMachine(page, jumpId)
    await click(page, ".machine-detail-edit")
    await page.waitFor(`Boolean(document.querySelector('.machine-edit-form'))`, 10_000)
    await selectValue(page, ".machine-edit-form .machine-proxy-type", "jump")
    await page.waitFor(`!document.querySelector('.machine-edit-form .machine-proxy-jump').hidden`, 5_000)
    await setField(page, ".machine-edit-form .machine-proxy-jump", "root@bastion")
    await assertJumpEditFields(page)
    await resetFetchLog(page)
    await click(page, ".machine-edit-test")
    await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-confirm'))`, 30_000)
    const pending = await draftFacts(page, ".machine-edit-form .machine-draft-result")
    assert.equal(pending.confirm, true)
    assert.match(pending.fingerprint, /^SHA256:/u)
    assert.equal(pending.summaryRole, "alert")
    const draftLog = await fetchLogOf(page)
    const draftReq = draftLog.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/test")).pop()
    assert.ok(draftReq, "jump draft test request captured")
    assert.equal(draftReq.body.machineId, jumpId)
    assert.deepEqual(draftReq.body.proxy, { type: "jump", jump: "root@bastion" })
    await click(page, ".machine-edit-form .machine-draft-confirm")
    await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="ok"]'))`, 30_000)
    const ok = await draftFacts(page, ".machine-edit-form .machine-draft-result")
    assert.equal(ok.result, "ok")
    assert.equal(ok.summary, COPY["zh-CN"].passed)
    assert.equal(ok.confirm, false)
    assertAllStepsOk(ok, "jump draft")
    await resetFetchLog(page)
    await click(page, '.machine-edit-form button[type="submit"]')
    await page.waitFor(`!document.querySelector('.machine-edit-form') && Boolean(document.querySelector('#machines-detail .machine-detail'))`, 15_000)
    await page.waitFor(`Array.from(document.querySelectorAll('#machines-detail .machine-detail-value')).some((node) => (node.textContent || '').includes('ProxyJump root@bastion'))`, 10_000)
    const patchLog = await fetchLogOf(page)
    const patch = patchLog.find((entry) => entry.method === "PATCH" && entry.url.endsWith(`/api/v1/machines/${jumpId}`))
    assert.ok(patch, "jump edit save sends PATCH")
    assert.deepEqual(patch.body.proxy, { type: "jump", jump: "root@bastion" })
    const detailRow = await readProxyRow(page, "SSH 代理")
    assert.ok(detailRow, "detail shows proxy row")
    assert.ok(detailRow.value.includes("ProxyJump root@bastion"), `jump detail row: ${detailRow.value}`)
    await assertJumpRuntimeFlow(jumpId)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `proxy jump console errors: ${errors.join("\n")}`)
  const deleted = await api("DELETE", `/api/v1/machines/${encodeURIComponent(jumpId)}`)
  assert.equal(deleted.status, 200, deleted.text)
})

test("proxy UI matrix covers desktop/mobile, light/dark, zh/en with a11y, overflow and screenshots", async () => {
  for (const variant of VARIANTS) {
    await runProxyVariant(variant)
  }
  await setLanguage("zh-CN")
})
