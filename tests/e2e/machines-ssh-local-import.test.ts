import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-llm.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import {
  connect,
  consoleErrors,
  freePort,
  launchChrome,
  openPage,
  setInputFiles,
  sleep,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/browser-e2e.ts"
import { rmTree } from "../support/scratch.ts"
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const SHOTS = "/tmp/ctrl-ssh-import-local-shots"
interface Reply {
  status: number
  text: string
  json: any
}
interface FetchEntry {
  method: string
  url: string
  status: number
  responseTextLength: number
  parseOrigin?: string
  parseTextLength?: number
  parseHasText?: boolean
  createName?: string
  createHost?: string
  createPort?: number
  createUsername?: string
  createAuthType?: string
  createAuthSource?: string
  createHasCandidateId?: boolean
  createHasPrivateKey?: boolean
  createPrivateKeyLength?: number
  createAuthKeys?: string[]
  createKeys?: string[]
}
interface Fixture {
  base: string
  running: RunningServer
  root: string
  workspace: string
  profile: string
  tempHome: string
  sshDir: string
  configPath: string
  serverIncludePath: string
  filesDir: string
  clientKeyFile: string
  workDir: string
  sshd: SshdFixture
  llm: FakeLlm
  chrome: ReturnType<typeof launchChrome>
  devtools: Devtools
  url: string
  origin: string
}
interface Variant {
  name: string
  viewport: Viewport
  scheme: "light" | "dark"
  reduce: boolean
  locale: "zh-CN" | "en-US"
}
const LOCAL_TEXT = {
  "zh-CN": {
    toggle: "导入 SSH 配置",
    sourceServer: "ctrl 服务所在机器",
    sourceLocal: "从我的电脑导入",
    sourceSwitch: "SSH 配置来源",
    loading: "正在读取 ctrl 服务所在机器的 SSH 配置…",
    notFound: "ctrl 服务所在机器未找到 ~/.ssh/config",
    notComputer: "不是您电脑上的 ~/.ssh/config",
    containerHome: "容器内则是容器内路径",
    cta: "改从我的电脑导入 SSH 配置",
    serverSourcePrefix: "来源：ctrl 服务所在机器：",
    intro: "浏览器无法自动读取您电脑上的 ~/.ssh/config",
    localFileLabel: "选择您电脑上的 SSH 配置文件",
    pasteLabel: "或粘贴 SSH 配置文本",
    parse: "解析配置",
    manual: "手动填写",
    localLoading: "正在解析您电脑上的 SSH 配置…",
    keyFileLabel: "或选择本地私钥文件",
    localSourcePaste: "来源：从我的电脑粘贴的文本（仅本次解析，不保存）",
    localSourceFilePrefix: "来源：从我的电脑选择的文件：",
    localSourceFileSuffix: "（仅本次解析，不保存）",
    localFileSelectedPrefix: "已选择文件：",
    wildcard: "已跳过通配 Host 模式：*",
    match: "已忽略 Match 条件块",
    includeUnavailable: "本地配置中的 Include 无法在您的电脑上读取，已跳过：~/.ssh/whatever",
    unsupported: "已忽略不支持的指令：LocalCommand",
    candidateUnsupported: "不支持：LocalCommand",
    identityClient: "密钥在您的电脑，服务器不可读取；请选择本地私钥文件或改用 ssh-agent/手动凭据",
    prefilled: "已填入 import-local",
    localKeyReminder: "本地密钥不会被自动读取",
    duplicateFlag: "已有机器 import-local-ui 使用相同连接",
    duplicateNotice: "已有机器 import-local-ui 使用相同连接",
    duplicateBlocked: "已有机器 import-local-ui 使用相同的 host / port / user",
    keyFileSelectedPrefix: "已选择私钥文件：",
    emptyTextError: "SSH 配置内容为空，请选择文件或粘贴配置文本",
    tooLargeError: "SSH 配置内容超过 128 KiB 上限",
    noHosts: "没有从这段配置中解析出可用的主机",
    parseFailedPrefix: "解析 SSH 配置失败：",
    stubError: "stub parse failed",
    keyTooLarge: "密钥文件过大（上限 128 KiB）",
    keyEmpty: "私钥文件内容为空",
    notKeyError: "所选文件不是私钥",
    encryptedError: "不支持加密私钥，请先解密或改用 ssh-agent",
    online: "在线",
    countOneRemote: "1 台远端 + 1 台本机",
  },
  "en-US": {
    toggle: "Import SSH config",
    sourceServer: "ctrl server machine",
    sourceLocal: "Import from my computer",
    sourceSwitch: "SSH config source",
    loading: "Reading SSH config on the ctrl server machine…",
    notFound: "The ctrl server machine has no ~/.ssh/config",
    notComputer: "not ~/.ssh/config on your computer",
    containerHome: "the container path when containerized",
    cta: "Import SSH config from my computer instead",
    serverSourcePrefix: "Source: ctrl server machine: ",
    intro: "Browsers cannot automatically read ~/.ssh/config on your computer",
    localFileLabel: "Choose an SSH config file from your computer",
    pasteLabel: "Or paste SSH config text",
    parse: "Parse config",
    manual: "Enter manually",
    localLoading: "Parsing the SSH config from your computer…",
    keyFileLabel: "Or choose a local private key file",
    localSourcePaste: "Source: text pasted from my computer (this parse only, not saved)",
    localSourceFilePrefix: "Source: file chosen from my computer: ",
    localSourceFileSuffix: " (this parse only, not saved)",
    localFileSelectedPrefix: "Selected file: ",
    wildcard: "Skipped wildcard Host pattern: *",
    match: "Ignored Match block",
    includeUnavailable: "Include from the local config cannot be read on your computer; skipped: ~/.ssh/whatever",
    unsupported: "Ignored unsupported directive: LocalCommand",
    candidateUnsupported: "Unsupported: LocalCommand",
    identityClient: "The key is on your computer and cannot be read by the server; choose a local private key file or use ssh-agent / manual credentials",
    prefilled: "Prefilled import-local",
    localKeyReminder: "Local keys are not read automatically",
    duplicateFlag: "Machine import-local-ui already uses the same connection",
    duplicateNotice: "machine import-local-ui already uses the same connection",
    duplicateBlocked: "Machine import-local-ui already uses the same host / port / user",
    keyFileSelectedPrefix: "Selected private key file: ",
    emptyTextError: "SSH config text is empty; choose a file or paste config text",
    tooLargeError: "SSH config text exceeds the 128 KiB limit",
    noHosts: "No usable hosts were parsed from this config",
    parseFailedPrefix: "Failed to parse SSH config: ",
    stubError: "stub parse failed",
    keyTooLarge: "Key file is too large (128 KiB limit)",
    keyEmpty: "Private key file is empty",
    notKeyError: "Selected file is not a private key",
    encryptedError: "Encrypted private keys are not supported",
    online: "Online",
    countOneRemote: "1 remote + 1 local",
  },
} as const
type Locale = keyof typeof LOCAL_TEXT
type Copy = (typeof LOCAL_TEXT)[Locale]
const FETCH_PROBE = `(() => {
  if (window.__sshLocalFetchInstalled === true) return true
  window.__sshLocalFetchInstalled = true
  window.__sshLocalFetchLog = []
  const original = window.fetch.bind(window)
  window.fetch = async (...args) => {
    const input = args[0]
    const init = args[1] && typeof args[1] === 'object' ? args[1] : {}
    const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '')
    const method = String(init.method || (input && input.method) || 'GET').toUpperCase()
    const rawBody = typeof init.body === 'string' ? init.body : ''
    if (!url.includes('/api/v1/machines')) return original(...args)
    if (url.includes('/api/v1/machines/ssh-config') && !url.includes('/parse') && Number(window.__sshLocalDelayMs || 0) > 0) {
      const delay = Number(window.__sshLocalDelayMs)
      window.__sshLocalDelayMs = 0
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    if (url.includes('/api/v1/machines/ssh-config/parse') && Number(window.__sshLocalParseDelayMs || 0) > 0) {
      const delay = Number(window.__sshLocalParseDelayMs)
      window.__sshLocalParseDelayMs = 0
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    let response
    if (window.__sshLocalFailParse === true && method === 'POST' && url.includes('/api/v1/machines/ssh-config/parse')) {
      response = new Response(JSON.stringify({ error: 'stub parse failed' }), { status: 500, headers: { 'content-type': 'application/json' } })
    } else {
      response = await original(...args)
    }
    let responseText = ''
    try { responseText = await response.clone().text() } catch {}
    const entry = { method, url, status: response.status, responseText }
    if (url.includes('/api/v1/machines/ssh-config/parse') && rawBody !== '') {
      try {
        const body = JSON.parse(rawBody)
        entry.parseOrigin = body.origin
        entry.parseTextLength = typeof body.text === 'string' ? body.text.length : -1
        entry.parseHasText = typeof body.text === 'string'
      } catch {}
    }
    if (url.endsWith('/api/v1/machines') && method === 'POST' && rawBody !== '') {
      try {
        const body = JSON.parse(rawBody)
        const auth = body.auth && typeof body.auth === 'object' ? body.auth : {}
        entry.createName = body.name
        entry.createHost = body.host
        entry.createPort = body.port
        entry.createUsername = body.username
        entry.createAuthType = auth.type || ''
        entry.createAuthSource = auth.source || ''
        entry.createHasCandidateId = typeof auth.candidateId === 'string' && auth.candidateId !== ''
        entry.createHasPrivateKey = typeof auth.privateKey === 'string' && auth.privateKey.length > 0
        entry.createPrivateKeyLength = typeof auth.privateKey === 'string' ? auth.privateKey.length : 0
        entry.createAuthKeys = Object.keys(auth)
        entry.createKeys = Object.keys(body)
      } catch {}
    }
    window.__sshLocalFetchLog.push(entry)
    return response
  }
  return true
})()`
let fixture: Fixture
let createdMachineId = ""
function buildLocalConfig(includeExtras: boolean): string {
  const lines = [
    "Host import-local",
    "  HostName 127.0.0.1",
    `  Port ${fixture.sshd.port}`,
    "  User root",
    "  IdentityFile ~/.ssh/client_key",
    "  IdentitiesOnly yes",
  ]
  if (includeExtras) {
    lines.push(
      "",
      "Host jump-local",
      "  HostName 127.0.0.1",
      `  Port ${fixture.sshd.port}`,
      "  User root",
      "  ProxyJump bastion",
      "  LocalCommand echo hi",
      "",
      "Host *",
      "  ServerAliveInterval 30",
      "",
      "Include ~/.ssh/whatever",
      "",
      "Match host ignored",
      "  User nobody",
    )
  }
  lines.push("")
  return lines.join("\n")
}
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
async function setLanguage(locale: Locale): Promise<void> {
  const reply = await api("POST", "/api/v1/settings", { values: { language: locale } })
  assert.equal(reply.status, 200, `set language ${locale}: ${reply.text}`)
}
async function remoteMachineCount(): Promise<number> {
  const reply = await api("GET", "/api/v1/machines")
  assert.equal(reply.status, 200, reply.text)
  const machines = Array.isArray(reply.json?.machines) ? reply.json.machines : []
  return machines.filter((machine: any) => machine && machine.kind !== "local" && machine.id !== "local").length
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
async function textOf(page: PageContext, selector: string): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    return node ? node.innerText : ''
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
async function prepareLocale(page: PageContext, locale: Locale): Promise<void> {
  await page.evaluate(`localStorage.setItem('ctrl-locale', ${JSON.stringify(locale)}); true`)
  await page.reload()
  await page.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, 15_000)
}
async function applyMedia(page: PageContext, variant: Variant): Promise<void> {
  const features = [
    { name: "prefers-color-scheme", value: variant.scheme },
    { name: "hover", value: variant.viewport.mobile ? "none" : "hover" },
    { name: "pointer", value: variant.viewport.mobile ? "coarse" : "fine" },
    { name: "prefers-reduced-motion", value: variant.reduce ? "reduce" : "no-preference" },
  ]
  await page.devtools.send("Emulation.setEmulatedMedia", { media: "", features }, page.sessionId)
}
async function installFetchProbe(page: PageContext, delayMs = 0, parseDelayMs = 0): Promise<void> {
  await page.evaluate(`window.__sshLocalDelayMs = ${JSON.stringify(delayMs)}; window.__sshLocalParseDelayMs = ${JSON.stringify(parseDelayMs)}; window.__sshLocalFailParse = false; window.__sshLocalFetchLog = []; true`)
  await page.evaluate(FETCH_PROBE)
}
async function fetchLogOf(page: PageContext): Promise<FetchEntry[]> {
  return await page.evaluate<FetchEntry[]>(`(() => (window.__sshLocalFetchLog || []).map((entry) => {
    const copy = Object.assign({}, entry)
    copy.responseTextLength = typeof entry.responseText === 'string' ? entry.responseText.length : 0
    delete copy.responseText
    return copy
  }))()`)
}
async function assertNoSecret(page: PageContext, label: string): Promise<void> {
  const leaked = await page.evaluate<boolean>(`(() => {
    const secret = ${JSON.stringify(fixture.sshd.clientKey)}
    const marker = 'BEGIN OPENSSH PRIVATE KEY'
    const text = document.body.innerText + '\\n' + (document.body.textContent || '') + '\\n' + document.documentElement.outerHTML
    if (text.includes(secret) || text.includes(marker)) return true
    for (const node of document.querySelectorAll('input, textarea')) {
      if (typeof node.value === 'string' && (node.value.includes(secret) || node.value.includes(marker))) return true
    }
    return false
  })()`)
  assert.equal(leaked, false, `${label}: private key content leaked into the page`)
}
async function assertNoResponseSecret(page: PageContext, label: string): Promise<void> {
  const leaked = await page.evaluate<boolean>(`(() => {
    const secret = ${JSON.stringify(fixture.sshd.clientKey)}
    const marker = 'BEGIN OPENSSH PRIVATE KEY'
    return (window.__sshLocalFetchLog || []).some((entry) =>
      typeof entry.responseText === 'string' && (entry.responseText.includes(secret) || entry.responseText.includes(marker)))
  })()`)
  assert.equal(leaked, false, `${label}: response leaked private key`)
}
async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; panel: number; wizard: number }>(`(() => {
    const overflow = (node) => node ? node.scrollWidth - node.clientWidth : 0
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      panel: overflow(document.getElementById('machines-panel')),
      wizard: overflow(document.getElementById('machines-wizard')),
    }
  })()`)
  assert.equal(facts.doc <= 1, true, `${label}: document overflows horizontally by ${facts.doc}px`)
  assert.equal(facts.panel <= 1, true, `${label}: #machines-panel overflows horizontally by ${facts.panel}px`)
  assert.equal(facts.wizard <= 1, true, `${label}: #machines-wizard overflows horizontally by ${facts.wizard}px`)
}
async function assertStepOneLabels(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ total: number; missing: string[]; buttons: string[]; radios: number; selects: number; rootFields: number; fileLabels: Record<string, string> }>(`(() => {
    const form = document.querySelector('#machine-wizard-form')
    if (!form) return { total: 0, missing: ['#machine-wizard-form'], buttons: ['#machine-wizard-form'], radios: 0, selects: 0, rootFields: 0, fileLabels: {} }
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
    const fileLabels = {}
    for (const id of ['machine-ssh-local-file', 'machine-private-key-file']) {
      const node = form.querySelector('label[for="' + id + '"]')
      fileLabels[id] = node ? (node.innerText || '').trim() : ''
    }
    return {
      total: controls.length,
      missing,
      buttons,
      radios: form.querySelectorAll('input[type="radio"]').length,
      selects: form.querySelectorAll('select').length,
      rootFields: form.querySelectorAll('.machine-root-path, .machine-root-editor, #machine-default-root').length,
      fileLabels,
    }
  })()`)
  assert.ok(facts.total > 0, `${label}: wizard form has controls`)
  assert.deepEqual(facts.missing, [], `${label}: controls without a label: ${facts.missing.join(', ')}`)
  assert.deepEqual(facts.buttons, [], `${label}: buttons without accessible text: ${facts.buttons.join(', ')}`)
  assert.equal(facts.radios, 3, `${label}: local/key/agent radios exist (${facts.radios})`)
  assert.ok(facts.selects >= 1, `${label}: proxy type select exists (${facts.selects})`)
  assert.equal(facts.rootFields, 0, `${label}: wizard has no directory fields`)
  assert.ok(facts.fileLabels["machine-ssh-local-file"] !== "", `${label}: local config file input has a label`)
  assert.ok(facts.fileLabels["machine-private-key-file"] !== "", `${label}: private key file input has a label`)
}
async function assertTouchTargets(page: PageContext, label: string): Promise<void> {
  const small = await page.evaluate<Array<{ tag: string; cls: string; text: string; height: number }>>(`(() => {
    const form = document.querySelector('#machine-wizard-form')
    if (!form) return [{ tag: 'form', cls: '', text: 'missing', height: 0 }]
    const nodes = Array.from(form.querySelectorAll('button, select, textarea, input:not([type="radio"]), .machine-auth-option'))
    const out = []
    for (const node of nodes) {
      if (node.hidden || node.getClientRects().length === 0) continue
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const rect = node.getBoundingClientRect()
      if (rect.height <= 0 || rect.width <= 0) continue
      if (rect.height < 43.5) {
        out.push({
          tag: node.tagName.toLowerCase(),
          cls: String(node.className || '').slice(0, 60),
          text: String(node.textContent || node.value || '').trim().slice(0, 30),
          height: Math.round(rect.height * 10) / 10,
        })
      }
    }
    return out
  })()`)
  assert.deepEqual(small, [], `${label}: touch targets smaller than 44px: ${JSON.stringify(small)}`)
}
async function candidateFacts(page: PageContext): Promise<Array<{ alias: string; id: string; disabled: boolean; ariaPressed: string; ariaDisabled: string; text: string; proxy: string; flags: string[] }>> {
  return await page.evaluate(`(() => Array.from(document.querySelectorAll('.machine-ssh-candidate')).map((button) => ({
    alias: (button.querySelector('.machine-ssh-candidate-name')?.textContent || '').trim(), id: button.dataset.candidateId || '', disabled: button.disabled === true,
    ariaPressed: button.getAttribute('aria-pressed') || '', ariaDisabled: button.getAttribute('aria-disabled') || '', text: button.innerText,
    proxy: (button.querySelector('.machine-ssh-candidate-proxy')?.innerText || '').trim(),
    flags: Array.from(button.querySelectorAll('.machine-ssh-candidate-flag')).map((node) => node.innerText),
  })))()`)
}
async function selectJumpLocalCandidate(page: PageContext, noticePrefix: string): Promise<void> {
  const target = (await candidateFacts(page)).find((entry) => entry.alias === "jump-local")
  assert.ok(target, "jump-local candidate exists")
  await click(page, `.machine-ssh-candidate[data-candidate-id="${target.id}"]`)
  await page.waitFor(`document.getElementById('machine-name')?.value === 'jump-local'`, 10_000)
  const prefilled = await page.evaluate<{ type: string; jump: string; visible: boolean; pressed: string; notice: string }>(`(() => {
    const type = document.querySelector('.machine-proxy-type'), jump = document.querySelector('.machine-proxy-jump')
    const field = jump ? jump.closest('label') : null, rect = field ? field.getBoundingClientRect() : null
    const button = document.querySelector('.machine-ssh-candidate[data-candidate-id="${target.id}"]')
    return { type: type ? type.value : '', jump: jump ? jump.value : '', visible: Boolean(field && !field.hidden && rect && rect.width > 0 && rect.height > 0), pressed: button ? button.getAttribute('aria-pressed') || '' : '', notice: document.querySelector('.machine-ssh-import-notice')?.innerText || '' }
  })()`)
  assert.equal(prefilled.type, "jump")
  assert.equal(prefilled.jump, "bastion")
  assert.equal(prefilled.visible, true)
  assert.equal(prefilled.pressed, "true")
  assert.ok(prefilled.notice.includes(noticePrefix), `jump-local prefilled notice: ${prefilled.notice}`)
}
async function openWizardPage(page: PageContext, locale: Locale, delayMs = 0, existingName = ""): Promise<void> {
  await installFetchProbe(page, delayMs)
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('#machines-list .machine-row[data-machine-id="local"]'))`, 15_000)
  if (existingName !== "") {
    await page.waitFor(`Array.from(document.querySelectorAll('#machines-list .machine-row')).some((row) => (row.querySelector('.machine-name')?.textContent || '').trim() === ${JSON.stringify(existingName)})`, 15_000)
  }
  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`, 15_000)
  assert.equal(await textOf(page, "#machine-ssh-import-toggle"), LOCAL_TEXT[locale].toggle)
}
async function verifyServerMissing(page: PageContext, copy: Copy): Promise<void> {
  await click(page, "#machine-ssh-import-toggle")
  await page.waitFor(`document.getElementById('machine-ssh-import-toggle')?.getAttribute('aria-expanded') === 'true'`, 10_000)
  await page.waitFor(`Boolean(document.querySelector('#machine-ssh-import-panel [role="status"]'))`, 5_000)
  assert.equal(await textOf(page, '#machine-ssh-import-panel [role="status"]'), copy.loading)
  const panel = await page.evaluate<Record<string, string>>(`(() => {
    const toggle = document.getElementById('machine-ssh-import-toggle'), node = document.getElementById('machine-ssh-import-panel')
    const server = document.getElementById('machine-ssh-import-source-server'), local = document.getElementById('machine-ssh-import-source-local')
    const group = node ? node.querySelector('[role="group"]') : null
    return {
      role: node ? node.getAttribute('role') || '' : '', label: node ? node.getAttribute('aria-label') || '' : '',
      toggle: toggle ? (toggle.innerText || '').trim() : '', controls: toggle ? toggle.getAttribute('aria-controls') || '' : '',
      groupRole: group ? group.getAttribute('role') || '' : '', groupLabel: group ? group.getAttribute('aria-label') || '' : '',
      serverText: server ? (server.innerText || '').trim() : '', localText: local ? (local.innerText || '').trim() : '',
      serverPressed: server ? server.getAttribute('aria-pressed') || '' : '', localPressed: local ? local.getAttribute('aria-pressed') || '' : '',
    }
  })()`)
  assert.equal(panel.role, "region")
  assert.equal(panel.label, copy.toggle)
  assert.equal(panel.toggle, copy.toggle)
  assert.equal(panel.controls, "machine-ssh-import-panel")
  assert.equal(panel.groupRole, "group")
  assert.equal(panel.groupLabel, copy.sourceSwitch)
  assert.equal(panel.serverText, copy.sourceServer)
  assert.equal(panel.localText, copy.sourceLocal)
  assert.equal(panel.serverPressed, "true")
  assert.equal(panel.localPressed, "false")
  await page.waitFor(`Boolean(document.getElementById('machine-ssh-import-empty')) && document.getElementById('machine-ssh-import-empty').innerText.includes(${JSON.stringify(copy.notFound)})`, 15_000)
  const empty = await page.evaluate<{ text: string; cta: string; source: string }>(`(() => {
    const node = document.getElementById('machine-ssh-import-empty'), cta = document.getElementById('machine-ssh-import-local-cta')
    return { text: node ? node.innerText : '', cta: cta ? (cta.innerText || '').trim() : '', source: document.querySelector('.machine-ssh-import-source')?.innerText || '' }
  })()`)
  assert.ok(empty.text.includes(copy.notComputer), `not computer explanation: ${empty.text}`)
  assert.ok(empty.text.includes(copy.containerHome), `container home explanation: ${empty.text}`)
  assert.equal(empty.cta, copy.cta)
  assert.equal(empty.source, `${copy.serverSourcePrefix}${fixture.configPath}`)
  assert.equal(existsSync(fixture.configPath), false)
}
async function activateLocal(page: PageContext, copy: Copy): Promise<void> {
  await click(page, "#machine-ssh-import-local-cta")
  await page.waitFor(`Boolean(document.getElementById('machine-ssh-local-paste')) && Boolean(document.getElementById('machine-ssh-local-file')) && Boolean(document.getElementById('machine-ssh-local-parse'))`, 10_000)
  const facts = await page.evaluate<Record<string, any>>(`(() => {
    const server = document.getElementById('machine-ssh-import-source-server'), local = document.getElementById('machine-ssh-import-source-local')
    const file = document.getElementById('machine-ssh-local-file'), paste = document.getElementById('machine-ssh-local-paste')
    const parse = document.getElementById('machine-ssh-local-parse'), manual = document.getElementById('machine-ssh-import-manual')
    const fileLabel = document.querySelector('label[for="machine-ssh-local-file"]')
    return {
      serverPressed: server ? server.getAttribute('aria-pressed') || '' : '', localPressed: local ? local.getAttribute('aria-pressed') || '' : '',
      intro: document.querySelector('.machine-ssh-local-intro')?.innerText || '', fileType: file ? file.type : '',
      fileLabel: fileLabel ? (fileLabel.innerText || '').trim() : '', pasteLabel: paste ? paste.getAttribute('aria-label') || '' : '',
      parseText: parse ? (parse.innerText || '').trim() : '', manualText: manual ? (manual.innerText || '').trim() : '',
      hasRefresh: Boolean(document.getElementById('machine-ssh-import-refresh')), fileNameHidden: document.getElementById('machine-ssh-local-filename')?.hidden === true,
    }
  })()`)
  assert.equal(facts.serverPressed, "false")
  assert.equal(facts.localPressed, "true")
  assert.ok(String(facts.intro).includes(copy.intro), `local intro: ${facts.intro}`)
  assert.equal(facts.fileType, "file")
  assert.equal(facts.fileLabel, copy.localFileLabel)
  assert.equal(facts.pasteLabel, copy.pasteLabel)
  assert.equal(facts.parseText, copy.parse)
  assert.equal(facts.manualText, copy.manual)
  assert.equal(facts.hasRefresh, false)
  assert.equal(facts.fileNameHidden, true)
}
async function verifyLocalPaste(page: PageContext, copy: Copy): Promise<void> {
  await page.evaluate(`window.__sshLocalFetchLog = []; window.__sshLocalParseDelayMs = 260; true`)
  const text = buildLocalConfig(true)
  await setField(page, "#machine-ssh-local-paste", text)
  await click(page, "#machine-ssh-local-parse")
  await page.waitFor(`Boolean(document.getElementById('machine-ssh-local-status'))`, 5_000)
  const status = await page.evaluate<{ text: string; role: string }>(`(() => {
    const node = document.getElementById('machine-ssh-local-status')
    return { text: node ? node.innerText : '', role: node ? node.getAttribute('role') || '' : '' }
  })()`)
  assert.equal(status.role, "status")
  assert.equal(status.text, copy.localLoading)
  await page.waitFor(`document.querySelectorAll('.machine-ssh-candidate').length === 2 && !document.getElementById('machine-ssh-local-status')`, 15_000)
  const candidates = await candidateFacts(page)
  assert.deepEqual(candidates.map((entry) => entry.alias).sort(), ["import-local", "jump-local"])
  for (const entry of candidates) assert.match(entry.id, /^sshcfg-local-/u)
  const panelText = await textOf(page, "#machine-ssh-import-panel")
  assert.ok(panelText.includes(copy.wildcard), `wildcard warning: ${panelText}`)
  assert.ok(panelText.includes(copy.match), `match warning: ${panelText}`)
  assert.ok(panelText.includes(copy.unsupported), `unsupported warning: ${panelText}`)
  assert.ok(panelText.includes(copy.includeUnavailable), `include warning: ${panelText}`)
  assert.equal(panelText.includes("server-secret-host"), false)
  const importEntry = candidates.find((entry) => entry.alias === "import-local")
  const jump = candidates.find((entry) => entry.alias === "jump-local")
  assert.ok(importEntry, "import-local candidate exists")
  assert.ok(jump, "jump-local candidate exists")
  assert.equal(importEntry.disabled, false)
  assert.equal(importEntry.ariaPressed, "false")
  assert.ok(importEntry.flags.includes(copy.identityClient), `identity client flag: ${importEntry.flags.join(' | ')}`)
  assert.ok(importEntry.text.includes(copy.identityClient), `identity client text: ${importEntry.text}`)
  assert.equal(jump.disabled, false)
  assert.notEqual(jump.ariaDisabled, "true")
  assert.ok(jump.text.includes("ProxyJump bastion"), `jump proxy text: ${jump.text}`)
  assert.equal(jump.proxy, "ProxyJump bastion", `jump proxy chip: ${jump.proxy}`)
  assert.ok(jump.text.includes(copy.candidateUnsupported), `jump unsupported: ${jump.text}`)
  assert.equal(await textOf(page, ".machine-ssh-import-source"), copy.localSourcePaste)
  assert.equal(existsSync(fixture.configPath), false)
  assert.deepEqual(readdirSync(fixture.sshDir).sort(), ["whatever"])
  const log = await fetchLogOf(page)
  assert.equal(log.filter((entry) => entry.url.includes("/api/v1/machines/ssh-config") && !entry.url.includes("/parse")).length, 0)
  const parses = log.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/ssh-config/parse"))
  assert.equal(parses.length, 1)
  assert.equal(parses[0].status, 200)
  assert.equal(parses[0].parseOrigin, "paste")
  assert.equal(parses[0].parseTextLength, text.length)
  assert.equal(parses[0].parseHasText, true)
}
async function verifyLocalSelection(page: PageContext, copy: Copy): Promise<void> {
  const before = await candidateFacts(page)
  const target = before.find((entry) => entry.alias === "import-local")
  assert.ok(target, "import-local candidate present")
  await selectJumpLocalCandidate(page, "已填入 jump-local")
  await click(page, `.machine-ssh-candidate[data-candidate-id="${target.id}"]`)
  await page.waitFor(`document.getElementById('machine-name')?.value === 'import-local'`, 10_000)
  assert.equal(await page.evaluate<string>(`document.activeElement?.id || ''`), "machine-name")
  const notice = await page.evaluate<{ text: string; role: string }>(`(() => {
    const node = document.querySelector('.machine-ssh-import-notice')
    return { text: node ? node.innerText : '', role: node ? node.getAttribute('role') || '' : '' }
  })()`)
  assert.equal(notice.role, "status")
  assert.ok(notice.text.includes(copy.prefilled), `prefill notice: ${notice.text}`)
  assert.ok(notice.text.includes(copy.localKeyReminder), `local key reminder: ${notice.text}`)
  const after = await candidateFacts(page)
  assert.equal(after.find((entry) => entry.alias === "import-local")?.ariaPressed, "true")
  assert.equal(after.find((entry) => entry.alias === "jump-local")?.ariaPressed, "false")
  const facts = await page.evaluate<Record<string, any>>(`(() => {
    const keyRadio = document.querySelector('input.machine-auth-radio[value="key"]'), agentRadio = document.querySelector('input.machine-auth-radio[value="agent"]'), configRadio = document.querySelector('input.machine-auth-radio[value="ssh-config"]')
    const fileArea = document.getElementById('machine-private-key-file-area'), fileInput = document.getElementById('machine-private-key-file'), fileName = document.getElementById('machine-private-key-file-name'), fileError = document.getElementById('machine-private-key-file-error'), keyBox = document.getElementById('machine-private-key')
    const rect = fileInput ? fileInput.getBoundingClientRect() : null
    const editable = (id) => { const node = document.getElementById(id); return Boolean(node && !node.disabled && !node.readOnly) }
    return {
      name: document.getElementById('machine-name')?.value || '', host: document.getElementById('machine-host')?.value || '',
      port: document.getElementById('machine-port')?.value || '', username: document.getElementById('machine-username')?.value || '',
      nameEditable: editable('machine-name'), hostEditable: editable('machine-host'), portEditable: editable('machine-port'), usernameEditable: editable('machine-username'),
      keyChecked: Boolean(keyRadio && keyRadio.checked), agentChecked: Boolean(agentRadio && agentRadio.checked), hasConfigRadio: Boolean(configRadio), hasPicker: Boolean(document.getElementById('machine-ssh-identity-picker')),
      keyBoxHidden: keyBox ? keyBox.hidden : null, keyValueLength: keyBox ? keyBox.value.length : -1, fileAreaHidden: fileArea ? fileArea.hidden : null, fileInputHidden: fileInput ? fileInput.hidden : null,
      fileInputVisible: Boolean(fileInput && !fileInput.hidden && rect && rect.width > 0 && rect.height >= 43.5), fileNameHidden: fileName ? fileName.hidden : null,
      fileErrorText: fileError ? fileError.innerText : '', fileErrorRole: fileError ? fileError.getAttribute('role') || '' : '',
    }
  })()`)
  assert.equal(facts.name, "import-local")
  assert.equal(facts.host, "127.0.0.1")
  assert.equal(facts.port, String(fixture.sshd.port))
  assert.equal(facts.username, "root")
  for (const key of ["nameEditable", "hostEditable", "portEditable", "usernameEditable"]) assert.equal(facts[key], true, `${key} editable`)
  assert.equal(facts.keyChecked, true)
  assert.equal(facts.agentChecked, false)
  assert.equal(facts.hasConfigRadio, false)
  assert.equal(facts.hasPicker, false)
  assert.equal(facts.keyBoxHidden, false)
  assert.equal(facts.keyValueLength, 0)
  assert.equal(facts.fileAreaHidden, false)
  assert.equal(facts.fileInputHidden, false)
  assert.equal(facts.fileInputVisible, true)
  assert.equal(facts.fileNameHidden, true)
  assert.equal(facts.fileErrorText, "")
  assert.equal(facts.fileErrorRole, "alert")
}
async function verifyLocalKeyUpload(page: PageContext, copy: Copy): Promise<void> {
  await setField(page, "#machine-name", "import-local-ui")
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-name')?.value || ''`), "import-local-ui")
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#machine-wizard-form .machine-root-path, #machine-wizard-form .machine-root-editor, #machine-wizard-form #machine-default-root').length`), 0, "wizard has no directory fields")
  await setInputFiles(fixture.devtools, page, "#machine-private-key-file", [fixture.clientKeyFile])
  await page.waitFor(`document.getElementById('machine-private-key')?.value.length === ${fixture.sshd.clientKey.length} && (document.getElementById('machine-private-key-file-name')?.innerText || '').includes('client_key')`, 10_000)
  const facts = await page.evaluate<Record<string, any>>(`(() => {
    const box = document.getElementById('machine-private-key'), fileName = document.getElementById('machine-private-key-file-name')
    const error = document.getElementById('machine-private-key-file-error'), keyRadio = document.querySelector('input.machine-auth-radio[value="key"]')
    const value = box ? box.value : ''
    return {
      marker: value.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----'), length: value.length, fileName: fileName ? (fileName.innerText || '').trim() : '', fileNameHidden: fileName ? fileName.hidden : null,
      errorText: error ? (error.innerText || '').trim() : '', errorHidden: error ? error.hidden : null, keyChecked: Boolean(keyRadio && keyRadio.checked), keyBoxHidden: box ? box.hidden : null,
    }
  })()`)
  assert.equal(facts.marker, true)
  assert.equal(facts.length, fixture.sshd.clientKey.length)
  assert.equal(facts.fileName, `${copy.keyFileSelectedPrefix}client_key`)
  assert.equal(facts.fileNameHidden, false)
  assert.equal(facts.errorText, "")
  assert.equal(facts.errorHidden, true)
  assert.equal(facts.keyChecked, true)
  assert.equal(facts.keyBoxHidden, false)
  const log = await fetchLogOf(page)
  assert.equal(log.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines")).length, 0)
  assert.equal(await page.evaluate<string>(`document.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || ''`), "1")
}
async function verifyLocalCreate(page: PageContext): Promise<void> {
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-trust')) && Boolean(document.querySelector('.machine-fingerprint'))`, 25_000)
  await page.waitFor(`(window.__sshLocalFetchLog || []).some((entry) => entry.method === 'POST' && entry.url.endsWith('/api/v1/machines') && entry.status === 201)`, 15_000)
  const log = await fetchLogOf(page)
  const creates = log.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines"))
  assert.equal(creates.length, 1)
  const create = creates[0]
  assert.equal(create.status, 201)
  assert.equal(create.createName, "import-local-ui")
  assert.equal(create.createHost, "127.0.0.1")
  assert.equal(create.createPort, fixture.sshd.port)
  assert.equal(create.createUsername, "root")
  assert.equal(create.createAuthType, "key")
  assert.equal(create.createAuthSource, "local-file")
  assert.equal(create.createHasCandidateId, false)
  assert.equal(create.createHasPrivateKey, true)
  assert.equal(create.createPrivateKeyLength, fixture.sshd.clientKey.length)
  assert.equal((create.createKeys || []).includes("privateKey"), false)
  assert.equal((create.createKeys || []).includes("roots"), false)
  assert.equal((create.createKeys || []).includes("defaultRoot"), false)
  assert.match(await textOf(page, ".machine-fingerprint"), /^SHA256:/u)
  assert.equal(await page.evaluate<string>(`document.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || ''`), "2")
  await assertNoSecret(page, "wizard step 2")
  await assertNoResponseSecret(page, "wizard step 2")
  const list = await api("GET", "/api/v1/machines")
  assert.equal(list.status, 200)
  assert.equal(list.text.includes(fixture.sshd.clientKey), false)
  assert.equal(list.text.includes("BEGIN OPENSSH PRIVATE KEY"), false)
  const machines = Array.isArray(list.json?.machines) ? list.json.machines : []
  const machine = machines.find((entry: any) => entry.name === "import-local-ui")
  assert.ok(machine, "created machine listed")
  assert.equal(Object.hasOwn(machine, "privateKey"), false)
  assert.equal(Object.hasOwn(machine, "key"), false)
  assert.equal(machine.authType, "key")
  assert.equal(machine.hasCredential, true)
  assert.equal(machine.hostKey, undefined)
  createdMachineId = String(machine.id)
  const detail = await api("GET", `/api/v1/machines/${encodeURIComponent(createdMachineId)}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.text.includes(fixture.sshd.clientKey), false)
  assert.equal(detail.text.includes("BEGIN OPENSSH PRIVATE KEY"), false)
  assert.equal(Object.hasOwn(detail.json, "privateKey"), false)
  assert.equal(Object.hasOwn(detail.json, "key"), false)
  assert.equal(detail.json.hostKey, undefined)
  assert.equal(log.filter((entry) => entry.method === "POST" && entry.url.endsWith("/trust")).length, 0)
}
async function verifyLocalTrust(page: PageContext, copy: Copy): Promise<void> {
  const wrong = await api("POST", `/api/v1/machines/${encodeURIComponent(createdMachineId)}/trust`, { fingerprint: "SHA256:wrong-fingerprint" })
  assert.equal(wrong.status, 409)
  assert.equal(wrong.json?.errorCode, "HOST_KEY_CHANGED")
  const beforeTrust = await api("GET", `/api/v1/machines/${encodeURIComponent(createdMachineId)}`)
  assert.equal(beforeTrust.status, 200)
  assert.equal(beforeTrust.json?.hostKey, undefined)
  assert.equal(await page.evaluate<boolean>(`Boolean(document.querySelector('.machine-wizard-trust')) && !document.getElementById('machines-wizard').hidden`), true)
  await click(page, ".machine-wizard-trust")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-facts')) && Boolean(document.querySelector('.machine-wizard-finish'))`, 25_000)
  const probeText = await textOf(page, ".machine-wizard-facts")
  assert.match(probeText, /系统|架构|延迟|System|Architecture|Latency/u)
  assert.equal(await page.evaluate<string>(`document.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || ''`), "3")
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('.machine-root-path, .machine-root-editor, #machine-default-root').length`), 0, "finish step has no directory fields")
  await page.waitFor(`document.querySelector('.machine-wizard-finish')?.disabled === false`, 10_000)
  await click(page, ".machine-wizard-finish")
  await page.waitFor(`(() => {
    const rows = Array.from(document.querySelectorAll('#machines-list .machine-row'))
    const row = rows.find((node) => (node.querySelector('.machine-name')?.textContent || '').trim() === 'import-local-ui')
    return Boolean(row) && (row.querySelector('.machine-state')?.textContent || '').includes(${JSON.stringify(copy.online)})
  })()`, 20_000)
  const rows = await page.evaluate<{ id: string; count: string; remote: number }>(`(() => {
    const all = Array.from(document.querySelectorAll('#machines-list .machine-row'))
    const row = all.find((node) => (node.querySelector('.machine-name')?.textContent || '').trim() === 'import-local-ui')
    return {
      id: row ? row.dataset.machineId || '' : '',
      count: document.getElementById('machines-count')?.textContent || '',
      remote: all.filter((node) => node.dataset.machineKind === 'ssh').length,
    }
  })()`)
  assert.equal(rows.id, createdMachineId)
  assert.equal(rows.remote, 1)
  assert.equal(rows.count.includes(copy.countOneRemote), true, `machine count: ${rows.count}`)
  assert.equal(await remoteMachineCount(), 1)
  assert.equal(await page.evaluate<boolean>(`document.getElementById('machines-wizard').hidden`), true)
  const detail = await api("GET", `/api/v1/machines/${encodeURIComponent(createdMachineId)}`)
  assert.equal(detail.status, 200)
  assert.ok(detail.json?.hostKey && typeof detail.json.hostKey.fingerprint === "string")
  await assertNoSecret(page, "machines list after save")
  await assertNoResponseSecret(page, "machines list after save")
  await assertNoOverflow(page, "machines list after save")
}
async function verifyLocalDuplicate(page: PageContext, copy: Copy): Promise<void> {
  await installFetchProbe(page, 260)
  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`, 15_000)
  await verifyServerMissing(page, copy)
  await activateLocal(page, copy)
  const configFile = path.join(fixture.filesDir, "import-local.conf")
  writeFileSync(configFile, buildLocalConfig(false), { mode: 0o600 })
  chmodSync(configFile, 0o600)
  await setInputFiles(fixture.devtools, page, "#machine-ssh-local-file", [configFile])
  await page.waitFor(`(document.getElementById('machine-ssh-local-filename')?.innerText || '').includes('import-local.conf') && document.querySelectorAll('.machine-ssh-candidate').length === 1`, 15_000)
  const facts = await page.evaluate<{ fileName: string; source: string; fileHidden: boolean }>(`(() => {
    const name = document.getElementById('machine-ssh-local-filename')
    return {
      fileName: name ? (name.innerText || '').trim() : '',
      source: document.querySelector('.machine-ssh-import-source')?.innerText || '',
      fileHidden: name ? name.hidden : true,
    }
  })()`)
  assert.equal(facts.fileHidden, false)
  assert.equal(facts.fileName, `${copy.localFileSelectedPrefix}import-local.conf`)
  assert.equal(facts.source, `${copy.localSourceFilePrefix}import-local.conf${copy.localSourceFileSuffix}`)
  const log = await fetchLogOf(page)
  const parses = log.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/ssh-config/parse"))
  assert.equal(parses.length, 1)
  assert.equal(parses[0].parseOrigin, "file")
  assert.equal(parses[0].status, 200)
  const candidates = await candidateFacts(page)
  const target = candidates.find((entry) => entry.alias === "import-local")
  assert.ok(target, "duplicate import-local candidate exists")
  assert.equal(target.disabled, false)
  assert.match(target.id, /^sshcfg-local-/u)
  assert.ok(target.flags.includes(copy.duplicateFlag), `duplicate flag: ${target.flags.join(' | ')}`)
  assert.ok(target.text.includes(copy.duplicateFlag), `duplicate candidate text: ${target.text}`)
  assert.equal(target.text.includes("import-local-ui"), true)
  await click(page, `.machine-ssh-candidate[data-candidate-id="${target.id}"]`)
  await page.waitFor(`document.getElementById('machine-name')?.value === 'import-local'`, 10_000)
  const notice = await textOf(page, ".machine-ssh-import-notice")
  assert.ok(notice.includes(copy.prefilled), `local duplicate prefilled notice: ${notice}`)
  assert.ok(notice.includes(copy.duplicateNotice), `local duplicate notice: ${notice}`)
  assert.ok(notice.includes(copy.localKeyReminder), `local duplicate reminder: ${notice}`)
  await setInputFiles(fixture.devtools, page, "#machine-private-key-file", [fixture.clientKeyFile])
  await page.waitFor(`document.getElementById('machine-private-key')?.value.length === ${fixture.sshd.clientKey.length}`, 10_000)
  const logBefore = await fetchLogOf(page)
  assert.equal(logBefore.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines")).length, 0)
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-error[role="alert"]')) && document.querySelector('.machine-wizard-error').innerText.includes('import-local-ui')`, 10_000)
  const blocked = await page.evaluate<{ text: string; role: string }>(`(() => {
    const node = document.querySelector('.machine-wizard-error')
    return { text: node ? node.innerText : '', role: node ? node.getAttribute('role') || '' : '' }
  })()`)
  assert.equal(blocked.role, "alert")
  assert.ok(blocked.text.includes(copy.duplicateBlocked), `duplicate blocked text: ${blocked.text}`)
  assert.equal(await remoteMachineCount(), 1)
  const logAfter = await fetchLogOf(page)
  assert.equal(logAfter.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines")).length, 0)
}
async function verifyLocalClientErrors(page: PageContext, copy: Copy): Promise<void> {
  await page.evaluate(`window.__sshLocalFetchLog = []; window.__sshLocalFailParse = false; true`)
  await click(page, "#machine-ssh-local-parse")
  await page.waitFor(`Boolean(document.querySelector('#machine-ssh-local-error[role="alert"]')) && document.getElementById('machine-ssh-local-error').innerText.includes(${JSON.stringify(copy.emptyTextError)})`, 10_000)
  let log = await fetchLogOf(page)
  assert.equal(log.filter((entry) => entry.url.includes("/api/v1/machines/ssh-config/parse")).length, 0)
  const oversizedText = "#".repeat(128 * 1024 + 1)
  await setField(page, "#machine-ssh-local-paste", oversizedText)
  await click(page, "#machine-ssh-local-parse")
  await page.waitFor(`document.getElementById('machine-ssh-local-error')?.innerText.includes(${JSON.stringify(copy.tooLargeError)})`, 10_000)
  log = await fetchLogOf(page)
  assert.equal(log.filter((entry) => entry.url.includes("/api/v1/machines/ssh-config/parse")).length, 0)
  const oversizeFile = path.join(fixture.filesDir, "oversize.conf")
  writeFileSync(oversizeFile, "#".repeat(128 * 1024 + 1), { mode: 0o600 })
  await setInputFiles(fixture.devtools, page, "#machine-ssh-local-file", [oversizeFile])
  await page.waitFor(`(document.getElementById('machine-ssh-local-filename')?.innerText || '').includes('oversize.conf') && document.getElementById('machine-ssh-local-error')?.innerText.includes(${JSON.stringify(copy.tooLargeError)})`, 10_000)
  const facts = await page.evaluate<{ role: string; text: string; fileName: string; hasCandidates: boolean }>(`(() => {
    const error = document.getElementById('machine-ssh-local-error'), name = document.getElementById('machine-ssh-local-filename')
    return {
      role: error ? error.getAttribute('role') || '' : '',
      text: error ? error.innerText : '',
      fileName: name ? (name.innerText || '').trim() : '',
      hasCandidates: document.querySelectorAll('.machine-ssh-candidate').length > 0,
    }
  })()`)
  assert.equal(facts.role, "alert")
  assert.ok(facts.text.includes(copy.tooLargeError), `oversize file error: ${facts.text}`)
  assert.equal(facts.fileName, `${copy.localFileSelectedPrefix}oversize.conf`)
  assert.equal(facts.hasCandidates, false)
  log = await fetchLogOf(page)
  assert.equal(log.filter((entry) => entry.url.includes("/api/v1/machines/ssh-config/parse")).length, 0)
}
async function verifyLocalParseFailure(page: PageContext, copy: Copy): Promise<void> {
  await page.evaluate(`window.__sshLocalFetchLog = []; true`)
  await setField(page, "#machine-ssh-local-paste", "Host *\n  ServerAliveInterval 30\n")
  await click(page, "#machine-ssh-local-parse")
  await page.waitFor(`Boolean(document.querySelector('.machine-ssh-local-empty')) && document.querySelector('.machine-ssh-local-empty').innerText.includes(${JSON.stringify(copy.noHosts)})`, 10_000)
  assert.equal(await page.evaluate<boolean>(`document.querySelectorAll('.machine-ssh-candidate').length === 0`), true)
  assert.equal(await page.evaluate<boolean>(`!document.getElementById('machine-ssh-local-error')`), true)
  assert.equal(await textOf(page, ".machine-ssh-import-source"), copy.localSourcePaste)
  await page.evaluate(`window.__sshLocalFailParse = true; true`)
  const config = buildLocalConfig(false)
  await setField(page, "#machine-ssh-local-paste", config)
  await click(page, "#machine-ssh-local-parse")
  await page.waitFor(`Boolean(document.querySelector('#machine-ssh-local-error[role="alert"]')) && document.getElementById('machine-ssh-local-error').innerText.includes(${JSON.stringify(copy.stubError)})`, 10_000)
  const errorFacts = await page.evaluate<{ text: string; role: string; hasCandidates: boolean }>(`(() => {
    const node = document.getElementById('machine-ssh-local-error')
    return {
      text: node ? node.innerText : '',
      role: node ? node.getAttribute('role') || '' : '',
      hasCandidates: document.querySelectorAll('.machine-ssh-candidate').length > 0,
    }
  })()`)
  assert.equal(errorFacts.role, "alert")
  assert.ok(errorFacts.text.includes(copy.parseFailedPrefix), `parse failure prefix: ${errorFacts.text}`)
  assert.equal(errorFacts.hasCandidates, false)
  await page.evaluate(`window.__sshLocalFailParse = false; true`)
  await click(page, "#machine-ssh-local-parse")
  await page.waitFor(`!document.getElementById('machine-ssh-local-error') && document.querySelectorAll('.machine-ssh-candidate').length === 1`, 15_000)
  const candidates = await candidateFacts(page)
  assert.equal(candidates[0].alias, "import-local")
  assert.equal(candidates[0].disabled, false)
  const log = await fetchLogOf(page)
  const parses = log.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/ssh-config/parse"))
  assert.deepEqual(parses.map((entry) => entry.status), [200, 500, 200])
  assert.ok(parses.every((entry) => entry.parseOrigin === "paste"))
}
async function verifyLocalKeyFileErrors(page: PageContext, copy: Copy): Promise<void> {
  const candidates = await candidateFacts(page)
  const target = candidates.find((entry) => entry.alias === "import-local")
  assert.ok(target, "recovered import-local candidate exists")
  await click(page, `.machine-ssh-candidate[data-candidate-id="${target.id}"]`)
  await page.waitFor(`document.getElementById('machine-name')?.value === 'import-local'`, 10_000)
  assert.equal(await page.evaluate<string>(`document.querySelector('input.machine-auth-radio[value="key"]')?.checked ? 'true' : 'false'`), "true")
  await page.evaluate(`window.__sshLocalFetchLog = []; true`)
  const emptyKey = path.join(fixture.filesDir, "empty_key")
  writeFileSync(emptyKey, "", { mode: 0o600 })
  await setInputFiles(fixture.devtools, page, "#machine-private-key-file", [emptyKey])
  await page.waitFor(`Boolean(document.getElementById('machine-private-key-file-error')) && !document.getElementById('machine-private-key-file-error').hidden && document.getElementById('machine-private-key-file-error').innerText.includes(${JSON.stringify(copy.keyEmpty)})`, 10_000)
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-private-key-file-error')?.getAttribute('role') || ''`), "alert")
  const largeKey = path.join(fixture.filesDir, "large_key")
  writeFileSync(largeKey, `-----BEGIN OPENSSH PRIVATE KEY-----\n${"A".repeat(128 * 1024 + 10)}\n-----END OPENSSH PRIVATE KEY-----\n`, { mode: 0o600 })
  await setInputFiles(fixture.devtools, page, "#machine-private-key-file", [largeKey])
  await page.waitFor(`document.getElementById('machine-private-key-file-error')?.innerText.includes(${JSON.stringify(copy.keyTooLarge)})`, 10_000)
  const notKey = path.join(fixture.filesDir, "not-a-key.txt")
  writeFileSync(notKey, "not a private key", { mode: 0o600 })
  await setInputFiles(fixture.devtools, page, "#machine-private-key-file", [notKey])
  await page.waitFor(`document.getElementById('machine-private-key')?.value === 'not a private key' && (document.getElementById('machine-private-key-file-name')?.innerText || '').includes('not-a-key.txt')`, 10_000)
  assert.equal(await page.evaluate<boolean>(`document.getElementById('machine-private-key-file-error').hidden`), true)
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-error[role="alert"]')) && document.querySelector('.machine-wizard-error').innerText.includes(${JSON.stringify(copy.notKeyError)})`, 15_000)
  const encrypted = path.join(fixture.filesDir, "encrypted_key.pem")
  writeFileSync(encrypted, "-----BEGIN ENCRYPTED PRIVATE KEY-----\nFAKEDATA\n-----END ENCRYPTED PRIVATE KEY-----\n", { mode: 0o600 })
  await setInputFiles(fixture.devtools, page, "#machine-private-key-file", [encrypted])
  await page.waitFor(`document.getElementById('machine-private-key')?.value.startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----') && (document.getElementById('machine-private-key-file-name')?.innerText || '').includes('encrypted_key.pem')`, 10_000)
  await click(page, "#machine-wizard-next")
  await page.waitFor(`document.querySelector('.machine-wizard-error')?.innerText.includes(${JSON.stringify(copy.encryptedError)})`, 15_000)
  const log = await fetchLogOf(page)
  const creates = log.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines"))
  assert.equal(creates.length, 2)
  assert.deepEqual(creates.map((entry) => entry.status), [400, 400])
  assert.equal(creates.every((entry) => entry.createAuthType === "key" && entry.createAuthSource === "local-file"), true)
  assert.equal(await remoteMachineCount(), 0)
}
async function verifyVariantCandidates(page: PageContext, variant: Variant, copy: Copy): Promise<void> {
  const candidates = await candidateFacts(page)
  assert.deepEqual(candidates.map((entry) => entry.alias).sort(), ["import-local", "jump-local"], `${variant.name}: candidate list`)
  for (const entry of candidates) assert.match(entry.id, /^sshcfg-local-/u)
  const panelText = await textOf(page, "#machine-ssh-import-panel")
  assert.ok(panelText.includes(copy.wildcard), `${variant.name}: wildcard warning`)
  assert.ok(panelText.includes(copy.match), `${variant.name}: match warning`)
  assert.ok(panelText.includes(copy.unsupported), `${variant.name}: unsupported warning`)
  assert.ok(panelText.includes(copy.includeUnavailable), `${variant.name}: include warning`)
  assert.equal(panelText.includes("server-secret-host"), false, `${variant.name}: server file not read`)
  assert.equal(await textOf(page, ".machine-ssh-import-source"), copy.localSourcePaste)
  const target = candidates.find((entry) => entry.alias === "import-local")
  const jump = candidates.find((entry) => entry.alias === "jump-local")
  assert.ok(target, `${variant.name}: import-local candidate`)
  assert.ok(jump, `${variant.name}: jump-local candidate`)
  assert.equal(target.disabled, false)
  assert.ok(target.flags.includes(copy.duplicateFlag), `${variant.name}: duplicate flag ${target.flags.join(' | ')}`)
  assert.ok(target.flags.includes(copy.identityClient), `${variant.name}: identity client flag`)
  assert.equal(jump.disabled, false, `${variant.name}: jump-local enabled`)
  assert.notEqual(jump.ariaDisabled, "true", `${variant.name}: jump-local aria-disabled`)
  assert.ok(jump.text.includes("ProxyJump bastion"), `${variant.name}: jump-local proxy text`)
  assert.equal(jump.proxy, "ProxyJump bastion", `${variant.name}: jump-local proxy chip`)
  assert.ok(jump.text.includes(copy.candidateUnsupported), `${variant.name}: jump-local unsupported label`)
  await selectJumpLocalCandidate(page, variant.locale === "zh-CN" ? "已填入 jump-local" : "Prefilled jump-local")
  await click(page, `.machine-ssh-candidate[data-candidate-id="${target.id}"]`)
  await page.waitFor(`document.getElementById('machine-name')?.value === 'import-local'`, 10_000)
  const notice = await textOf(page, ".machine-ssh-import-notice")
  assert.ok(notice.includes(copy.prefilled), `${variant.name}: prefilled notice ${notice}`)
  assert.ok(notice.includes(copy.duplicateNotice), `${variant.name}: duplicate notice ${notice}`)
  assert.ok(notice.includes(copy.localKeyReminder), `${variant.name}: local key reminder ${notice}`)
  assert.equal((await candidateFacts(page)).find((entry) => entry.alias === "import-local")?.ariaPressed, "true")
}
async function variantLayoutFacts(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const panel = document.getElementById('machine-ssh-import-panel'), toggle = document.getElementById('machine-ssh-import-toggle')
    const group = panel ? panel.querySelector('[role="group"]') : null
    const server = document.getElementById('machine-ssh-import-source-server'), local = document.getElementById('machine-ssh-import-source-local')
    const paste = document.getElementById('machine-ssh-local-paste'), parse = document.getElementById('machine-ssh-local-parse')
    const manual = document.getElementById('machine-ssh-import-manual')
    const fileLabel = document.querySelector('label[for="machine-ssh-local-file"]'), keyLabel = document.querySelector('label[for="machine-private-key-file"]')
    const rectOf = (id) => {
      const node = document.getElementById(id), rect = node ? node.getBoundingClientRect() : null
      return { hidden: node ? node.hidden : true, height: rect ? rect.height : 0, width: rect ? rect.width : 0 }
    }
    const durations = {}
    for (const selector of ['#machine-ssh-import-toggle', '#machine-ssh-import-source-server', '#machine-ssh-import-source-local', '#machine-ssh-local-file', '#machine-ssh-local-paste', '#machine-ssh-local-parse', '#machine-private-key-file', '#machine-private-key', '#machine-ssh-import-manual', '.machine-ssh-candidate']) {
      const node = document.querySelector(selector)
      durations[selector] = node ? getComputedStyle(node).transitionDuration : 'missing'
    }
    return {
      htmlLang: document.documentElement.lang, toggleText: toggle ? (toggle.innerText || '').trim() : '', toggleExpanded: toggle ? toggle.getAttribute('aria-expanded') || '' : '', toggleControls: toggle ? toggle.getAttribute('aria-controls') || '' : '',
      panelRole: panel ? panel.getAttribute('role') || '' : '', panelLabel: panel ? panel.getAttribute('aria-label') || '' : '', groupRole: group ? group.getAttribute('role') || '' : '', groupLabel: group ? group.getAttribute('aria-label') || '' : '',
      serverPressed: server ? server.getAttribute('aria-pressed') || '' : '', localPressed: local ? local.getAttribute('aria-pressed') || '' : '', fileLabel: fileLabel ? (fileLabel.innerText || '').trim() : '', keyLabel: keyLabel ? (keyLabel.innerText || '').trim() : '',
      pasteLabel: paste ? paste.getAttribute('aria-label') || '' : '', parseText: parse ? (parse.innerText || '').trim() : '', manualText: manual ? (manual.innerText || '').trim() : '',
      hasRefresh: Boolean(document.getElementById('machine-ssh-import-refresh')), hasConfigRadio: Boolean(document.querySelector('input.machine-auth-radio[value="ssh-config"]')), keyChecked: Boolean(document.querySelector('input.machine-auth-radio[value="key"]')?.checked),
      localFile: rectOf('machine-ssh-local-file'), keyFile: rectOf('machine-private-key-file'), durations,
    }
  })()`)
}
async function verifyVariantLayout(page: PageContext, variant: Variant, copy: Copy): Promise<void> {
  const facts = await variantLayoutFacts(page)
  assert.equal(facts.htmlLang, variant.locale)
  assert.equal(facts.toggleText, copy.toggle)
  assert.equal(facts.panelRole, "region")
  assert.equal(facts.panelLabel, copy.toggle)
  assert.equal(facts.toggleExpanded, "true")
  assert.equal(facts.toggleControls, "machine-ssh-import-panel")
  assert.equal(facts.groupRole, "group")
  assert.equal(facts.groupLabel, copy.sourceSwitch)
  assert.equal(facts.serverPressed, "false")
  assert.equal(facts.localPressed, "true")
  assert.equal(facts.fileLabel, copy.localFileLabel)
  assert.equal(facts.keyLabel, copy.keyFileLabel)
  assert.equal(facts.pasteLabel, copy.pasteLabel)
  assert.equal(facts.parseText, copy.parse)
  assert.equal(facts.manualText, copy.manual)
  assert.equal(facts.hasRefresh, false)
  assert.equal(facts.hasConfigRadio, false)
  assert.equal(facts.keyChecked, true)
  assert.equal(facts.localFile.hidden, false)
  assert.equal(facts.keyFile.hidden, false)
  assert.ok(facts.localFile.height >= 43.5 && facts.localFile.width > 0, `${variant.name}: local file input touch target ${facts.localFile.height}`)
  assert.ok(facts.keyFile.height >= 43.5 && facts.keyFile.width > 0, `${variant.name}: key file input touch target ${facts.keyFile.height}`)
  await assertStepOneLabels(page, variant.name)
  await assertTouchTargets(page, variant.name)
  if (variant.reduce) {
    assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-reduced-motion: reduce)').matches`), true)
    for (const [selector, duration] of Object.entries(facts.durations)) {
      assert.equal(duration, "0s", `${variant.name}: ${selector} transition ${duration}`)
    }
  }
  await assertNoOverflow(page, variant.name)
}
async function verifyVariant(variant: Variant): Promise<void> {
  const copy = LOCAL_TEXT[variant.locale]
  await setLanguage(variant.locale)
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme, SHOTS)
  try {
    await prepareLocale(page, variant.locale)
    await applyMedia(page, variant)
    await openWizardPage(page, variant.locale, 240, "import-local-ui")
    await verifyServerMissing(page, copy)
    await activateLocal(page, copy)
    await page.evaluate(`window.__sshLocalParseDelayMs = 0; true`)
    await setField(page, "#machine-ssh-local-paste", buildLocalConfig(true))
    await click(page, "#machine-ssh-local-parse")
    await page.waitFor(`document.querySelectorAll('.machine-ssh-candidate').length === 2`, 15_000)
    await verifyVariantCandidates(page, variant, copy)
    await verifyVariantLayout(page, variant, copy)
    await page.screenshot(`ctrl-ssh-import-local-${variant.name}.png`)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `${variant.name} console errors: ${errors.join('\n')}`)
}
async function stopChrome(chrome: ReturnType<typeof launchChrome>): Promise<void> {
  chrome.kill("SIGTERM")
  await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
  if (chrome.exitCode === null) chrome.kill("SIGKILL")
}
before(async () => {
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const base = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-local-e2e-"))
  const root = path.join(base, "root")
  const workspace = path.join(base, "workspace")
  const profile = path.join(base, "chrome")
  const tempHome = path.join(base, "home")
  const sshDir = path.join(tempHome, ".ssh")
  const filesDir = path.join(base, "files")
  const workDir = path.join(base, "work")
  for (const directory of [root, workspace, profile, sshDir, filesDir, workDir]) mkdirSync(directory, { recursive: true, mode: 0o700 })
  const configPath = path.join(sshDir, "config")
  const serverIncludePath = path.join(sshDir, "whatever")
  writeFileSync(serverIncludePath, ["Host server-secret-host", "  HostName 192.0.2.222", "  User secret", ""].join("\n"), { mode: 0o600 })
  chmodSync(serverIncludePath, 0o600)
  const clientKeyFile = path.join(filesDir, "client_key")
  writeFileSync(clientKeyFile, sshd.clientKey, { mode: 0o600 })
  chmodSync(clientKeyFile, 0o600)
  if (process.env.CTRL_KEEP_SHOTS !== "1") rmSync(SHOTS, { recursive: true, force: true })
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
    agent: "machines-ssh-local-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env,
  })
  await running.ctx.focusActors?.reattachActive()
  const devtoolsPort = await freePort()
  const chrome = launchChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  fixture = {
    base,
    running,
    root,
    workspace,
    profile,
    tempHome,
    sshDir,
    configPath,
    serverIncludePath,
    filesDir,
    clientKeyFile,
    workDir,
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
  await stopChrome(fixture.chrome)
  await fixture.running.close()
  fixture.sshd.dispose()
  await fixture.llm.close()
  await rmTree(fixture.base)
  if (process.env.CTRL_KEEP_SHOTS !== "1") rmSync(SHOTS, { recursive: true, force: true })
})
test("machines local SSH import rejects empty, oversize, no-host, parse failure and bad key files without creating machines", async () => {
  await setLanguage("zh-CN")
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light", SHOTS)
  try {
    await prepareLocale(page, "zh-CN")
    await openWizardPage(page, "zh-CN", 240)
    await verifyServerMissing(page, LOCAL_TEXT["zh-CN"])
    await activateLocal(page, LOCAL_TEXT["zh-CN"])
    await verifyLocalClientErrors(page, LOCAL_TEXT["zh-CN"])
    await verifyLocalParseFailure(page, LOCAL_TEXT["zh-CN"])
    await verifyLocalKeyFileErrors(page, LOCAL_TEXT["zh-CN"])
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  const unexpected = errors.filter((line) => !line.includes("status of 400 (Bad Request)"))
  assert.deepEqual(unexpected, [], `local import error states console errors: ${unexpected.join('\n')}`)
  assert.equal(await remoteMachineCount(), 0)
})
test("machines local SSH import parses on the client, uploads a local key file, verifies trust, saves and blocks duplicates", async () => {
  await setLanguage("zh-CN")
  assert.equal(await remoteMachineCount(), 0)
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light", SHOTS)
  try {
    await prepareLocale(page, "zh-CN")
    await openWizardPage(page, "zh-CN", 320)
    await verifyServerMissing(page, LOCAL_TEXT["zh-CN"])
    await activateLocal(page, LOCAL_TEXT["zh-CN"])
    await verifyLocalPaste(page, LOCAL_TEXT["zh-CN"])
    await verifyLocalSelection(page, LOCAL_TEXT["zh-CN"])
    await verifyLocalKeyUpload(page, LOCAL_TEXT["zh-CN"])
    await verifyLocalCreate(page)
    await verifyLocalTrust(page, LOCAL_TEXT["zh-CN"])
    await verifyLocalDuplicate(page, LOCAL_TEXT["zh-CN"])
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `local import flow console errors: ${errors.join('\n')}`)
})
test("machines local SSH import layouts stay usable across light/dark, zh/en, desktop/mobile and reduced motion", async () => {
  const variants: Variant[] = [
    { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light", reduce: false, locale: "zh-CN" },
    { name: "desktop-dark-en-reduced", viewport: DESKTOP, scheme: "dark", reduce: true, locale: "en-US" },
    { name: "mobile-light-en", viewport: MOBILE, scheme: "light", reduce: false, locale: "en-US" },
    { name: "mobile-dark-zh", viewport: MOBILE, scheme: "dark", reduce: false, locale: "zh-CN" },
  ]
  try {
    for (const variant of variants) await verifyVariant(variant)
  } finally {
    await setLanguage("zh-CN")
  }
})
