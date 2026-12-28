import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const SHOTS = "/tmp/machines-ssh-import-e2e-shots"

interface Reply {
  status: number
  text: string
  json: any
}

interface FetchEntry {
  url: string
  status: number
  text: string
}

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  tempHome: string
  sshDir: string
  configPath: string
  includeDir: string
  includeConfPath: string
  outsideConfigPath: string
  clientKeyPath: string
  workDir: string
  sshd: SshdFixture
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
  reduce: boolean
  locale: "zh-CN" | "en-US"
  reloadWithLocalStorage: boolean
}

const TEXT = {
  "zh-CN": {
    toggle: "导入 SSH 配置",
    sourcePrefix: "来源：",
    sourceServerPrefix: "来源：ctrl 服务所在机器：",
    containerPrefix: "ctrl 服务运行在容器内：读取的是容器内 HOME 的 ",
    containerSuffix: "，不是宿主机或您电脑上的路径",
    loading: "正在读取 ctrl 服务所在机器的 SSH 配置…",
    empty: "ctrl 服务所在机器未找到 ~/.ssh/config",
    notComputer: "不是您电脑上的 ~/.ssh/config",
    localCta: "改从我的电脑导入 SSH 配置",
    unreadable: "无法读取 ctrl 服务所在机器上的 SSH 配置：无权限或不是普通文件",
    wildcard: "已跳过通配 Host 模式：*",
    unsupportedDirective: "已忽略不支持的指令：LocalCommand",
    includeDenied: "已拒绝越界的 Include：../outside.conf",
    candidateUnsupported: "不支持：LocalCommand",
    prefilled: "已填入 import-box，可继续修改",
    prefilledDuplicate: "已填入 import-box；注意：已有机器 import-box-ui 使用相同连接",
    duplicateFlag: "已有机器 import-box-ui 使用相同连接",
    duplicateBlocked: "已有机器 import-box-ui 使用相同的 host / port / user",
    authLabel: "使用 SSH 配置中的密钥：client_key",
    identityHint: "密钥文件：~/.ssh/client_key",
  },
  "en-US": {
    toggle: "Import SSH config",
    sourcePrefix: "Source: ",
    sourceServerPrefix: "Source: ctrl server machine: ",
    containerPrefix: "The ctrl server runs in a container: reading ",
    containerSuffix: " from the container HOME, not the host machine or your computer",
    loading: "Reading SSH config on the ctrl server machine…",
    empty: "The ctrl server machine has no ~/.ssh/config",
    notComputer: "not ~/.ssh/config on your computer",
    localCta: "Import SSH config from my computer instead",
    unreadable: "Cannot read SSH config on the ctrl server machine: permission denied or not a regular file",
    wildcard: "Skipped wildcard Host pattern: *",
    unsupportedDirective: "Ignored unsupported directive: LocalCommand",
    includeDenied: "Denied out-of-scope Include: ../outside.conf",
    candidateUnsupported: "Unsupported: LocalCommand",
    prefilled: "Prefilled import-box; edit as needed",
    prefilledDuplicate: "Prefilled import-box; note: machine import-box-ui already uses the same connection",
    duplicateFlag: "Machine import-box-ui already uses the same connection",
    duplicateBlocked: "Machine import-box-ui already uses the same host / port / user",
    authLabel: "Use key from SSH config: client_key",
    identityHint: "Key file: ~/.ssh/client_key",
  },
} as const

let fixture: Fixture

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

function writeConfigWithMode(content: string): void {
  writeFileSync(fixture.configPath, content, { mode: 0o600 })
  chmodSync(fixture.configPath, 0o600)
}

function writeSshImportFixture(): void {
  mkdirSync(fixture.sshDir, { recursive: true, mode: 0o700 })
  mkdirSync(fixture.includeDir, { recursive: true, mode: 0o700 })
  writeFileSync(
    fixture.includeConfPath,
    [
      "Host included-box",
      "  HostName 127.0.0.1",
      `  Port ${fixture.sshd.port}`,
      "  User root",
      "  IdentityFile ~/.ssh/client_key",
      "  IdentitiesOnly yes",
      "",
    ].join("\n"),
    { mode: 0o600 },
  )
  chmodSync(fixture.includeConfPath, 0o600)
  writeFileSync(
    fixture.outsideConfigPath,
    [
      "Host outside-box",
      "  HostName 127.0.0.1",
      `  Port ${fixture.sshd.port}`,
      "  User root",
      "",
    ].join("\n"),
    { mode: 0o600 },
  )
  chmodSync(fixture.outsideConfigPath, 0o600)
  writeFileSync(fixture.clientKeyPath, fixture.sshd.clientKey, { mode: 0o600 })
  chmodSync(fixture.clientKeyPath, 0o600)
  writeConfigWithMode(
    [
      "Include config.d/*.conf",
      "Include ../outside.conf",
      "",
      "Host import-box",
      "  HostName 127.0.0.1",
      `  Port ${fixture.sshd.port}`,
      "  User root",
      "  IdentityFile ~/.ssh/client_key",
      "  IdentitiesOnly yes",
      "",
      "Host dup-box",
      "  HostName 127.0.0.1",
      `  Port ${fixture.sshd.port}`,
      "  User root",
      "",
      "Host jump-box",
      "  HostName 127.0.0.1",
      `  Port ${fixture.sshd.port}`,
      "  User root",
      "  ProxyJump bastion",
      "  LocalCommand echo hi",
      "",
      "Host *",
      "  ServerAliveInterval 30",
      "",
    ].join("\n"),
  )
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

async function pressEnter(page: PageContext): Promise<void> {
  await page.devtools.send(
    "Input.dispatchKeyEvent",
    { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" },
    page.sessionId,
  )
  await page.devtools.send(
    "Input.dispatchKeyEvent",
    { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
    page.sessionId,
  )
  await sleep(40)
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

async function installFetchProbe(page: PageContext, delaySshConfigMs: number): Promise<void> {
  await page.evaluate(`(() => {
    if (window.__sshImportFetchWrapped === true) return true
    window.__sshImportFetchWrapped = true
    window.__sshImportFetchLog = []
    window.__sshImportSshConfigDelayMs = ${JSON.stringify(delaySshConfigMs)}
    const original = window.fetch.bind(window)
    window.fetch = async (...args) => {
      const input = args[0]
      const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '')
      if (url.includes('/api/v1/machines/ssh-config') && window.__sshImportSshConfigDelayMs > 0) {
        const delay = window.__sshImportSshConfigDelayMs
        window.__sshImportSshConfigDelayMs = 0
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      const response = await original(...args)
      if (url.includes('/api/v1/machines')) {
        try {
          const clone = response.clone()
          clone.text().then((text) => {
            window.__sshImportFetchLog.push({ url, status: response.status, text })
          }).catch(() => {})
        } catch {}
      }
      return response
    }
    return true
  })()`)
}

async function fetchLogOf(page: PageContext): Promise<FetchEntry[]> {
  return await page.evaluate<FetchEntry[]>(`window.__sshImportFetchLog || []`)
}

async function assertNoSecret(page: PageContext, label: string): Promise<void> {
  const secret = fixture.sshd.clientKey
  const leaked = await page.evaluate<boolean>(`(() => {
    const secret = ${JSON.stringify(secret)}
    const text = document.body.innerText + '\\n' + (document.body.textContent || '') + '\\n' + document.documentElement.outerHTML
    if (text.includes(secret)) return true
    for (const node of document.querySelectorAll('input, textarea')) {
      if (typeof node.value === 'string' && node.value.includes(secret)) return true
    }
    return false
  })()`)
  assert.equal(leaked, false, `${label}: private key content leaked into the page`)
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
  assert.ok(facts.radios >= 3, `${label}: key/agent/ssh-config radios exist (${facts.radios})`)
  assert.ok(facts.selects >= 1, `${label}: identity select exists (${facts.selects})`)
  assert.equal(facts.rootFields, 0, `${label}: wizard has no directory fields`)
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

async function setReducedMotion(page: PageContext, variant: Variant): Promise<void> {
  const features = [
    { name: "prefers-color-scheme", value: variant.scheme },
    { name: "hover", value: variant.viewport.mobile ? "none" : "hover" },
    { name: "pointer", value: variant.viewport.mobile ? "coarse" : "fine" },
    { name: "prefers-reduced-motion", value: variant.reduce ? "reduce" : "no-preference" },
  ]
  await page.devtools.send("Emulation.setEmulatedMedia", { media: "", features }, page.sessionId)
}

async function candidateFacts(page: PageContext): Promise<Array<{ alias: string; id: string; disabled: boolean; ariaPressed: string; ariaDisabled: string; text: string; proxy: string; flags: string[] }>> {
  return await page.evaluate(`(() => Array.from(document.querySelectorAll('.machine-ssh-candidate')).map((button) => ({
    alias: (button.querySelector('.machine-ssh-candidate-name')?.textContent || '').trim(),
    id: button.dataset.candidateId || '',
    disabled: button.disabled === true,
    ariaPressed: button.getAttribute('aria-pressed') || '',
    ariaDisabled: button.getAttribute('aria-disabled') || '',
    text: button.innerText,
    proxy: (button.querySelector('.machine-ssh-candidate-proxy')?.innerText || '').trim(),
    flags: Array.from(button.querySelectorAll('.machine-ssh-candidate-flag')).map((node) => node.innerText),
  })))()`)
}

async function selectJumpBoxCandidate(page: PageContext, noticePrefix: string): Promise<void> {
  const target = (await candidateFacts(page)).find((entry) => entry.alias === "jump-box")
  assert.ok(target, "jump-box candidate exists")
  await click(page, `.machine-ssh-candidate[data-candidate-id="${target.id}"]`)
  await page.waitFor(`document.getElementById('machine-name')?.value === 'jump-box'`, 10_000)
  const prefilled = await page.evaluate<{ type: string; jump: string; visible: boolean; pressed: string; notice: string }>(`(() => {
    const type = document.querySelector('.machine-proxy-type')
    const jump = document.querySelector('.machine-proxy-jump')
    const field = jump ? jump.closest('label') : null
    const rect = field ? field.getBoundingClientRect() : null
    const button = document.querySelector('.machine-ssh-candidate[data-candidate-id="${target.id}"]')
    return {
      type: type ? type.value : '',
      jump: jump ? jump.value : '',
      visible: Boolean(field && !field.hidden && rect && rect.width > 0 && rect.height > 0),
      pressed: button ? button.getAttribute('aria-pressed') || '' : '',
      notice: document.querySelector('.machine-ssh-import-notice')?.innerText || '',
    }
  })()`)
  assert.equal(prefilled.type, "jump")
  assert.equal(prefilled.jump, "bastion")
  assert.equal(prefilled.visible, true)
  assert.equal(prefilled.pressed, "true")
  assert.ok(prefilled.notice.includes(noticePrefix), `jump-box prefilled notice: ${prefilled.notice}`)
}

async function remoteMachineCount(): Promise<number> {
  const reply = await api("GET", "/api/v1/machines")
  assert.equal(reply.status, 200, reply.text)
  const machines = Array.isArray(reply.json?.machines) ? reply.json.machines : []
  return machines.filter((machine: any) => machine && machine.kind !== "local" && machine.id !== "local").length
}

async function expectImportLoaded(page: PageContext, locale: "zh-CN" | "en-US"): Promise<void> {
  const copy = TEXT[locale]
  await page.waitFor(`document.getElementById('machine-ssh-import-toggle')?.getAttribute('aria-expanded') === 'true'`, 10_000)
  await page.waitFor(`Boolean(document.querySelector('#machine-ssh-import-panel [role="status"]'))`, 5_000)
  const loading = await textOf(page, '#machine-ssh-import-panel [role="status"]')
  assert.ok(loading.includes(copy.loading), `loading status text: ${loading}`)
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-ssh-import-toggle')?.getAttribute('aria-controls')`), "machine-ssh-import-panel")
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-ssh-import-toggle')?.getAttribute('aria-expanded')`), "true")
  await page.waitFor(`Boolean(document.querySelector('#machine-ssh-import-panel')) && !document.querySelector('#machine-ssh-import-panel [role="status"]')`, 15_000)
  const panelFacts = await page.evaluate<{ role: string; label: string; toggleText: string }>(`(() => {
    const panel = document.getElementById('machine-ssh-import-panel')
    const toggle = document.getElementById('machine-ssh-import-toggle')
    return {
      role: panel ? panel.getAttribute('role') || '' : '',
      label: panel ? panel.getAttribute('aria-label') || '' : '',
      toggleText: toggle ? (toggle.innerText || '').trim() : '',
    }
  })()`)
  assert.equal(panelFacts.role, "region")
  assert.equal(panelFacts.label, panelFacts.toggleText)
  assert.equal(panelFacts.toggleText, copy.toggle, `toggle text ${panelFacts.toggleText}`)
  const source = await textOf(page, ".machine-ssh-import-source")
  assert.equal(source, `${copy.sourceServerPrefix}${fixture.configPath}`, `source text: ${source}`)
}

async function selectImportBox(page: PageContext, useKeyboard: boolean, locale: "zh-CN" | "en-US"): Promise<void> {
  const facts = await candidateFacts(page)
  const target = facts.find((entry) => entry.alias === "import-box")
  assert.ok(target, "import-box candidate exists")
  assert.equal(target.disabled, false)
  assert.equal(target.ariaPressed, "false")
  const selector = `.machine-ssh-candidate[data-candidate-id="${target.id}"]`
  if (useKeyboard) {
    await page.evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(selector)})
      if (!button) throw new Error('missing import-box candidate')
      button.focus()
      return document.activeElement === button
    })()`)
    assert.equal(await page.evaluate<boolean>(`document.activeElement?.classList.contains('machine-ssh-candidate') === true`), true)
    await pressEnter(page)
  } else {
    await click(page, selector)
  }
  await page.waitFor(`document.getElementById('machine-name')?.value === 'import-box'`, 10_000)
  assert.equal(await page.evaluate<string>(`document.activeElement?.id || ''`), "machine-name")
  const notice = await page.evaluate<{ text: string; role: string }>(`(() => {
    const node = document.querySelector('.machine-ssh-import-notice')
    return { text: node ? node.innerText : '', role: node ? node.getAttribute('role') || '' : '' }
  })()`)
  const prefillPrefix = locale === "zh-CN" ? "已填入 import-box" : "Prefilled import-box"
  assert.ok(notice.text.includes(prefillPrefix), `prefill wording: ${notice.text}`)
  assert.equal(notice.role, "status")
  const afterFacts = await candidateFacts(page)
  assert.equal(afterFacts.find((entry) => entry.alias === "import-box")?.ariaPressed, "true")
  assert.equal(afterFacts.find((entry) => entry.alias === "included-box")?.ariaPressed, "false")
}

before(async () => {
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-import-e2e-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-import-e2e-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-import-e2e-chrome-"))
  const tempHome = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-import-e2e-home-"))
  const sshDir = path.join(tempHome, ".ssh")
  mkdirSync(sshDir, { recursive: true, mode: 0o700 })
  const configPath = path.join(sshDir, "config")
  const includeDir = path.join(sshDir, "config.d")
  const includeConfPath = path.join(includeDir, "include.conf")
  const outsideConfigPath = path.join(tempHome, "outside.conf")
  const clientKeyPath = path.join(sshDir, "client_key")
  const workDir = path.join(root, "ssh-import-project")
  mkdirSync(workDir, { recursive: true })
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
    agent: "machines-ssh-import-e2e",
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
    sshDir,
    configPath,
    includeDir,
    includeConfPath,
    outsideConfigPath,
    clientKeyPath,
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
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  fixture.sshd.dispose()
  await fixture.llm.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
  await rmTree(fixture.tempHome)
  if (process.env.CTRL_KEEP_SHOTS !== "1") rmSync(SHOTS, { recursive: true, force: true })
})

async function verifyMainEmptyState(page: PageContext): Promise<void> {
  await installFetchProbe(page, 320)
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('#machines-list .machine-row[data-machine-id="local"]'))`, 15_000)
  assert.equal(await remoteMachineCount(), 0)

  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`, 15_000)
  const initialToggle = await page.evaluate<{ expanded: string; controls: string }>(`(() => {
    const toggle = document.getElementById('machine-ssh-import-toggle')
    return {
      expanded: toggle ? toggle.getAttribute('aria-expanded') || '' : '',
      controls: toggle ? toggle.getAttribute('aria-controls') || '' : '',
    }
  })()`)
  assert.equal(initialToggle.expanded, "false")
  assert.equal(initialToggle.controls, "machine-ssh-import-panel")

  await page.evaluate(`(() => {
    const toggle = document.getElementById('machine-ssh-import-toggle')
    if (!toggle) throw new Error('missing ssh import toggle')
    toggle.focus()
    return document.activeElement === toggle
  })()`)
  assert.equal(await page.evaluate<string>(`document.activeElement?.id || ''`), "machine-ssh-import-toggle")
  await pressEnter(page)
  await page.waitFor(`document.getElementById('machine-ssh-import-toggle')?.getAttribute('aria-expanded') === 'true'`, 10_000)
  assert.equal(await page.evaluate<string>(`document.activeElement?.id || ''`), "machine-ssh-import-toggle")
  await page.waitFor(`Boolean(document.querySelector('#machine-ssh-import-panel [role="status"]'))`, 5_000)
  assert.ok((await textOf(page, '#machine-ssh-import-panel [role="status"]')).includes(TEXT["zh-CN"].loading))
  await page.waitFor(`Boolean(document.getElementById('machine-ssh-import-empty')) && document.getElementById('machine-ssh-import-empty').innerText.includes(${JSON.stringify(TEXT["zh-CN"].empty)})`, 15_000)
  assert.equal(await page.evaluate<string>(`document.activeElement?.id || ''`), "machine-ssh-import-toggle")
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-ssh-import-panel')?.getAttribute('role')`), "region")
  assert.equal(await textOf(page, ".machine-ssh-import-source"), `${TEXT["zh-CN"].sourceServerPrefix}${fixture.configPath}`)
  const emptyFacts = await page.evaluate<{ text: string; cta: string; serverPressed: string; localPressed: string; serverText: string; localText: string }>(`(() => {
    const node = document.getElementById('machine-ssh-import-empty')
    const cta = document.getElementById('machine-ssh-import-local-cta')
    const server = document.getElementById('machine-ssh-import-source-server')
    const local = document.getElementById('machine-ssh-import-source-local')
    return {
      text: node ? node.innerText : '',
      cta: cta ? (cta.innerText || '').trim() : '',
      serverPressed: server ? server.getAttribute('aria-pressed') || '' : '',
      localPressed: local ? local.getAttribute('aria-pressed') || '' : '',
      serverText: server ? (server.innerText || '').trim() : '',
      localText: local ? (local.innerText || '').trim() : '',
    }
  })()`)
  assert.ok(emptyFacts.text.includes("ctrl 进程所在机器的 HOME"), `server HOME explanation: ${emptyFacts.text}`)
  assert.ok(emptyFacts.text.includes("容器内则是容器内路径"), `container HOME explanation: ${emptyFacts.text}`)
  assert.ok(emptyFacts.text.includes(TEXT["zh-CN"].notComputer), `not user computer explanation: ${emptyFacts.text}`)
  assert.equal(emptyFacts.cta, TEXT["zh-CN"].localCta)
  assert.equal(emptyFacts.serverText, "ctrl 服务所在机器")
  assert.equal(emptyFacts.localText, "从我的电脑导入")
  assert.equal(emptyFacts.serverPressed, "true")
  assert.equal(emptyFacts.localPressed, "false")
  await assertNoOverflow(page, "empty ssh config desktop")
  await page.screenshot(path.join(SHOTS, "machines-ssh-import-empty-desktop-light.png"))

  for (const id of ["machine-name", "machine-host", "machine-port", "machine-username", "machine-tags"]) {
    const editable = await page.evaluate<boolean>(`(() => {
      const node = document.getElementById(${JSON.stringify(id)})
      return Boolean(node && !node.disabled && !node.readOnly)
    })()`)
    assert.equal(editable, true, `manual field #${id} remains editable`)
  }
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#machine-wizard-form .machine-root-path, #machine-wizard-form .machine-root-editor, #machine-wizard-form #machine-default-root').length`), 0, "wizard has no directory fields")
  await setField(page, "#machine-name", "manual-draft")
  await setField(page, "#machine-host", "192.0.2.10")
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-name').value`), "manual-draft")
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-host').value`), "192.0.2.10")
  await click(page, "#machine-ssh-import-manual")
  await page.waitFor(`Boolean(document.getElementById('machine-ssh-import-toggle')) && !document.getElementById('machine-ssh-import-panel')`, 10_000)
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-ssh-import-toggle').getAttribute('aria-expanded')`), "false")
  assert.equal(await page.evaluate<string>(`document.activeElement?.id || ''`), "machine-name")
  await click(page, "#machine-ssh-import-toggle")
  await page.waitFor(`Boolean(document.querySelector('.machine-ssh-import-empty'))`, 10_000)
}

async function verifyMainConfigReload(page: PageContext): Promise<void> {
  rmSync(fixture.configPath, { force: true })
  mkdirSync(fixture.configPath, { recursive: true })
  await click(page, "#machine-ssh-import-refresh")
  await page.waitFor(`Boolean(document.querySelector('#machine-ssh-import-panel [role="alert"]'))`, 15_000)
  const errorFacts = await page.evaluate<{ role: string; text: string }>(`(() => {
    const node = document.querySelector('#machine-ssh-import-panel [role="alert"]')
    return { role: node ? node.getAttribute('role') || '' : '', text: node ? node.innerText : '' }
  })()`)
  assert.equal(errorFacts.role, "alert")
  assert.ok(errorFacts.text.includes(TEXT["zh-CN"].unreadable), `directory error text: ${errorFacts.text}`)
  for (const id of ["machine-name", "machine-host", "machine-port", "machine-username"]) {
    assert.equal(await page.evaluate<boolean>(`Boolean(document.getElementById(${JSON.stringify(id)}) && !document.getElementById(${JSON.stringify(id)}).disabled)`), true, `manual field #${id} survives config error`)
  }

  rmSync(fixture.configPath, { recursive: true, force: true })
  writeSshImportFixture()
  await click(page, "#machine-ssh-import-refresh")
  await page.waitFor(`document.querySelectorAll('.machine-ssh-candidate').length === 4`, 15_000)
  const sourceText = await textOf(page, ".machine-ssh-import-source")
  assert.equal(sourceText, `${TEXT["zh-CN"].sourceServerPrefix}${fixture.configPath}`)

  try {
    fixture.running.ctx.env.CTRL_CONTAINER = "1"
    await click(page, "#machine-ssh-import-refresh")
    await page.waitFor(`document.querySelector('.machine-ssh-import-source')?.innerText.includes(${JSON.stringify(TEXT["zh-CN"].containerPrefix)})`, 15_000)
    assert.equal(await textOf(page, ".machine-ssh-import-source"), `${TEXT["zh-CN"].containerPrefix}${fixture.configPath}${TEXT["zh-CN"].containerSuffix}`)
  } finally {
    delete fixture.running.ctx.env.CTRL_CONTAINER
  }
  await click(page, "#machine-ssh-import-refresh")
  await page.waitFor(`document.querySelector('.machine-ssh-import-source')?.innerText.includes(${JSON.stringify(TEXT["zh-CN"].sourceServerPrefix)})`, 15_000)
  await page.waitFor(`document.querySelectorAll('.machine-ssh-candidate').length === 4`, 15_000)
}

async function verifyMainCandidates(page: PageContext): Promise<void> {
  const candidates = await candidateFacts(page)
  const aliases = candidates.map((entry) => entry.alias).sort()
  assert.deepEqual(aliases, ["dup-box", "import-box", "included-box", "jump-box"])
  assert.equal(aliases.includes("*"), false)
  assert.equal(aliases.includes("outside-box"), false)
  const panelText = await textOf(page, "#machine-ssh-import-panel")
  assert.ok(panelText.includes(TEXT["zh-CN"].wildcard), `wildcard warning: ${panelText}`)
  assert.ok(panelText.includes(TEXT["zh-CN"].unsupportedDirective), `unsupported directive warning: ${panelText}`)
  assert.ok(panelText.includes(TEXT["zh-CN"].includeDenied), `include denied warning: ${panelText}`)
  assert.equal(panelText.includes("outside-box"), false)
  const jump = candidates.find((entry) => entry.alias === "jump-box")
  assert.ok(jump, "jump-box candidate exists")
  assert.equal(jump.disabled, false)
  assert.notEqual(jump.ariaDisabled, "true")
  assert.ok(jump.text.includes("ProxyJump bastion"), `jump-box proxy text: ${jump.text}`)
  assert.equal(jump.proxy, "ProxyJump bastion", `jump-box proxy chip: ${jump.proxy}`)
  assert.ok(jump.text.includes(TEXT["zh-CN"].candidateUnsupported), `jump-box unsupported label: ${jump.text}`)
  assert.equal(candidates.find((entry) => entry.alias === "import-box")?.ariaPressed, "false")
  assert.equal(candidates.find((entry) => entry.alias === "import-box")?.disabled, false)
  await assertNoOverflow(page, "candidates desktop")
  await page.screenshot(path.join(SHOTS, "machines-ssh-import-candidates-desktop-light.png"))
}

async function verifyMainSelection(page: PageContext): Promise<void> {
  await selectJumpBoxCandidate(page, "已填入 jump-box")
  await selectImportBox(page, true, "zh-CN")
  const selected = await page.evaluate<Record<string, any>>(`(() => {
    const picker = document.getElementById('machine-ssh-identity-picker')
    const select = document.querySelector('.machine-ssh-identity-select')
    const configRadio = document.querySelector('input.machine-auth-radio[value="ssh-config"]')
    const keyRadio = document.querySelector('input.machine-auth-radio[value="key"]')
    const agentRadio = document.querySelector('input.machine-auth-radio[value="agent"]')
    return {
      name: document.getElementById('machine-name').value,
      host: document.getElementById('machine-host').value,
      port: document.getElementById('machine-port').value,
      username: document.getElementById('machine-username').value,
      configRadio: Boolean(configRadio && configRadio.checked),
      configLabel: configRadio && configRadio.closest('label') ? configRadio.closest('label').innerText : '',
      keyChecked: Boolean(keyRadio && keyRadio.checked),
      agentChecked: Boolean(agentRadio && agentRadio.checked),
      pickerHidden: picker ? picker.hidden : null,
      identityValue: select ? select.value : '',
      identityText: select && select.selectedOptions && select.selectedOptions[0] ? select.selectedOptions[0].textContent : '',
      identityHint: document.querySelector('.machine-ssh-identity-hint')?.textContent || '',
      privateKeyHidden: document.getElementById('machine-private-key')?.hidden,
    }
  })()`)
  assert.equal(selected.name, "import-box")
  assert.equal(selected.host, "127.0.0.1")
  assert.equal(selected.port, String(fixture.sshd.port))
  assert.equal(selected.username, "root")
  assert.equal(selected.configRadio, true)
  assert.equal(selected.keyChecked, false)
  assert.equal(selected.agentChecked, false)
  assert.equal(selected.configLabel.includes("client_key"), true, `auth radio label: ${selected.configLabel}`)
  assert.equal(selected.configLabel.includes(TEXT["zh-CN"].authLabel), true, `auth radio label text: ${selected.configLabel}`)
  assert.equal(selected.pickerHidden, false)
  assert.equal(selected.identityValue, "0")
  assert.ok(String(selected.identityText).includes("client_key"), `identity option text: ${selected.identityText}`)
  assert.ok(String(selected.identityText).includes("~/.ssh/client_key"), `identity option path: ${selected.identityText}`)
  assert.ok(String(selected.identityHint).includes(TEXT["zh-CN"].identityHint), `identity hint: ${selected.identityHint}`)
  assert.equal(selected.privateKeyHidden, true)
  await assertNoSecret(page, "after selecting import candidate")
  await assertStepOneLabels(page, "main ssh import step1")
  await assertTouchTargets(page, "main ssh import step1")

  await setField(page, "#machine-name", "import-box-ui")
  await setField(page, "#machine-tags", "imported, ssh")
  await page.screenshot(path.join(SHOTS, "machines-ssh-import-selected-desktop-light.png"))
}

async function verifyMainTrust(page: PageContext): Promise<void> {
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-trust')) && Boolean(document.querySelector('.machine-fingerprint'))`, 25_000)
  const fingerprint = await textOf(page, ".machine-fingerprint")
  assert.match(fingerprint, /^SHA256:/u)
  assert.equal(await page.evaluate<string>(`document.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || ''`), "2")
  await page.waitFor(`(window.__sshImportFetchLog || []).some((entry) => entry.url.endsWith('/api/v1/machines') && entry.status === 201 && entry.text.length > 0)`, 15_000)
  const logged = await fetchLogOf(page)
  assert.ok(logged.some((entry) => entry.url.endsWith("/api/v1/machines/ssh-config") && entry.status === 200), "candidate response was captured")
  assert.ok(logged.some((entry) => entry.url.endsWith("/api/v1/machines") && entry.status === 201), "create response was captured")
  for (const entry of logged) {
    assert.equal(entry.text.includes(fixture.sshd.clientKey), false, `response leaked key content: ${entry.url}`)
    assert.equal(entry.text.includes("BEGIN OPENSSH PRIVATE KEY"), false, `response leaked private key marker: ${entry.url}`)
  }
  await assertNoSecret(page, "wizard step 2")
  await page.screenshot(path.join(SHOTS, "machines-ssh-import-trust-desktop-light.png"))
  await page.evaluate(`(() => {
    const button = document.querySelector('.machine-wizard-trust')
    if (!button) throw new Error('missing trust button')
    button.focus()
    return document.activeElement === button
  })()`)
  assert.equal(await page.evaluate<boolean>(`document.activeElement?.classList.contains('machine-wizard-trust') === true`), true)
  await pressEnter(page)
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-facts')) && Boolean(document.querySelector('.machine-wizard-finish'))`, 25_000)
  const probeText = await textOf(page, ".machine-wizard-facts")
  assert.match(probeText, /系统|架构|延迟/u)
  assert.equal(await page.evaluate<string>(`document.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || ''`), "3")
}

async function verifyMainSave(page: PageContext): Promise<void> {
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-finish'))`, 10_000)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('.machine-root-path, .machine-root-editor, #machine-default-root').length`), 0, "finish step has no directory fields")
  await click(page, ".machine-wizard-finish")
  await page.waitFor(`(() => {
    const rows = Array.from(document.querySelectorAll('#machines-list .machine-row'))
    const row = rows.find((node) => (node.querySelector('.machine-name')?.textContent || '').trim() === 'import-box-ui')
    return Boolean(row) && (row.querySelector('.machine-state')?.textContent || '').includes('在线')
  })()`, 20_000)
  const rowFacts = await page.evaluate<{ id: string; count: string; remoteRows: number }>(`(() => {
    const rows = Array.from(document.querySelectorAll('#machines-list .machine-row'))
    const row = rows.find((node) => (node.querySelector('.machine-name')?.textContent || '').trim() === 'import-box-ui')
    return {
      id: row ? row.dataset.machineId || '' : '',
      count: document.getElementById('machines-count')?.textContent || '',
      remoteRows: rows.filter((node) => node.dataset.machineKind === 'ssh').length,
    }
  })()`)
  assert.ok(rowFacts.id !== "", "created machine row id")
  assert.equal(rowFacts.remoteRows, 1)
  assert.equal(rowFacts.count.includes("1 台远端 + 1 台本机"), true, `machine count: ${rowFacts.count}`)
  assert.equal(await remoteMachineCount(), 1)
  assert.equal(await page.evaluate<boolean>(`document.getElementById('machines-wizard').hidden`), true)
  await assertNoSecret(page, "machines list after save")
  await assertNoOverflow(page, "machines list after save")
  await page.screenshot(path.join(SHOTS, "machines-ssh-import-saved-desktop-light.png"))
}

async function verifyMainDuplicateBlock(page: PageContext): Promise<void> {
  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`, 15_000)
  await click(page, "#machine-ssh-import-toggle")
  await page.waitFor(`document.querySelectorAll('.machine-ssh-candidate').length === 4`, 15_000)
  await click(page, "#machine-ssh-import-refresh")
  await page.waitFor(`(() => {
    const button = Array.from(document.querySelectorAll('.machine-ssh-candidate')).find((node) => (node.querySelector('.machine-ssh-candidate-name')?.textContent || '').trim() === 'import-box')
    return Boolean(button && button.innerText.includes('import-box-ui'))
  })()`, 15_000)
  const duplicateCandidates = await candidateFacts(page)
  const duplicateImport = duplicateCandidates.find((entry) => entry.alias === "import-box")
  assert.ok(duplicateImport, "import-box candidate present after machine creation")
  assert.equal(duplicateImport.disabled, false)
  assert.ok(duplicateImport.flags.includes(TEXT["zh-CN"].duplicateFlag), `duplicate flag: ${duplicateImport.flags.join(' | ')}`)
  assert.ok(duplicateImport.text.includes(TEXT["zh-CN"].duplicateFlag), `duplicate warning text: ${duplicateImport.text}`)
  assert.ok(duplicateImport.text.includes("import-box-ui"), `duplicate warning machine name: ${duplicateImport.text}`)
  const duplicateJump = duplicateCandidates.find((entry) => entry.alias === "jump-box")
  assert.ok(duplicateJump, "jump-box candidate present after machine creation")
  assert.equal(duplicateJump.disabled, false)
  assert.notEqual(duplicateJump.ariaDisabled, "true")
  assert.ok(duplicateJump.flags.includes(TEXT["zh-CN"].duplicateFlag), `duplicate jump flag: ${duplicateJump.flags.join(' | ')}`)
  assert.ok(duplicateJump.text.includes("ProxyJump bastion"), `duplicate jump proxy text: ${duplicateJump.text}`)
  assert.equal(duplicateJump.proxy, "ProxyJump bastion", `duplicate jump proxy chip: ${duplicateJump.proxy}`)
  assert.ok(duplicateJump.text.includes(TEXT["zh-CN"].candidateUnsupported), `duplicate jump unsupported label: ${duplicateJump.text}`)

  await selectImportBox(page, false, "zh-CN")
  const duplicateNotice = await textOf(page, ".machine-ssh-import-notice")
  assert.equal(duplicateNotice, TEXT["zh-CN"].prefilledDuplicate)
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-error')) && document.querySelector('.machine-wizard-error').innerText.includes('import-box-ui')`, 10_000)
  const blocked = await page.evaluate<{ text: string; role: string }>(`(() => {
    const node = document.querySelector('.machine-wizard-error')
    return { text: node ? node.innerText : '', role: node ? node.getAttribute('role') || '' : '' }
  })()`)
  assert.equal(blocked.role, "alert")
  assert.ok(blocked.text.includes(TEXT["zh-CN"].duplicateBlocked), `duplicate error text: ${blocked.text}`)
  assert.equal(await remoteMachineCount(), 1)
  const logAfterDuplicate = await fetchLogOf(page)
  assert.equal(logAfterDuplicate.filter((entry) => entry.url.endsWith("/api/v1/machines") && entry.status === 201).length, 1)
  await page.screenshot(path.join(SHOTS, "machines-ssh-import-duplicate-desktop-light.png"))
}

async function verifyMainEditedAndManual(page: PageContext): Promise<void> {
  await setField(page, "#machine-host", "127.0.0.2")
  await setField(page, "#machine-port", "2222")
  await setField(page, "#machine-username", "root2")
  await click(page, "#machine-ssh-import-manual")
  await page.waitFor(`Boolean(document.getElementById('machine-ssh-import-toggle')) && !document.getElementById('machine-ssh-import-panel')`, 10_000)
  assert.equal(await page.evaluate<string>(`document.getElementById('machine-ssh-import-toggle').getAttribute('aria-expanded')`), "false")
  const editedFields = await page.evaluate<Record<string, string>>(`(() => ({
    name: document.getElementById('machine-name').value,
    host: document.getElementById('machine-host').value,
    port: document.getElementById('machine-port').value,
    username: document.getElementById('machine-username').value,
  }))()`)
  assert.equal(editedFields.name, "import-box")
  assert.equal(editedFields.host, "127.0.0.2")
  assert.equal(editedFields.port, "2222")
  assert.equal(editedFields.username, "root2")
  for (const id of ["machine-name", "machine-host", "machine-port", "machine-username"]) {
    assert.equal(await page.evaluate<boolean>(`(() => { const node = document.getElementById(${JSON.stringify(id)}); return Boolean(node && !node.disabled && !node.readOnly) })()`), true)
  }
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#machine-wizard-form .machine-root-path, #machine-wizard-form .machine-root-editor, #machine-wizard-form #machine-default-root').length`), 0, "manual wizard has no directory fields")
  await click(page, "#machine-wizard-form .machine-wizard-actions > .machine-btn")
  await page.waitFor(`document.getElementById('machines-wizard').hidden`, 10_000)
  await page.waitFor(`(() => {
    const rows = Array.from(document.querySelectorAll('#machines-list .machine-row'))
    return rows.filter((node) => node.dataset.machineKind === 'ssh').length === 1
  })()`, 10_000)
  assert.equal(await remoteMachineCount(), 1)
  const finalLog = await fetchLogOf(page)
  assert.equal(finalLog.filter((entry) => entry.url.endsWith("/api/v1/machines") && entry.status === 201).length, 1)
  assert.equal((await textOf(page, "#machines-count")).includes("1 台远端 + 1 台本机"), true)
}

test("machines wizard imports local SSH config, verifies trust, saves, and blocks duplicates", async () => {
  await setLanguage("zh-CN")
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await verifyMainEmptyState(page)

    await verifyMainConfigReload(page)

    await verifyMainCandidates(page)

    await verifyMainSelection(page)

    await verifyMainTrust(page)
    await verifyMainSave(page)

    await verifyMainDuplicateBlock(page)

    await verifyMainEditedAndManual(page)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `main ssh import flow console errors: ${errors.join('\n')}`)
})

async function prepareVariantPage(page: PageContext, variant: Variant): Promise<void> {
  await setReducedMotion(page, variant)
  if (variant.reloadWithLocalStorage) {
    await page.evaluate(`localStorage.setItem('ctrl-locale', ${JSON.stringify(variant.locale)}); true`)
    await page.devtools.send("Page.reload", {}, page.sessionId)
    await page.waitFor(`document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting')`, 25_000)
    await setReducedMotion(page, variant)
  }
  await page.waitFor(`document.documentElement.lang === ${JSON.stringify(variant.locale)}`, 15_000)
  await installFetchProbe(page, 320)
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('#machines-list .machine-row[data-machine-id="local"]'))`, 15_000)
  await page.waitFor(`(() => Array.from(document.querySelectorAll('#machines-list .machine-row')).some((row) => (row.querySelector('.machine-name')?.textContent || '').trim() === 'import-box-ui'))()`, 15_000)
}

async function verifyVariantCandidates(page: PageContext, variant: Variant, copy: (typeof TEXT)[Variant["locale"]]): Promise<void> {
  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`, 15_000)
  const beforeOpen = await page.evaluate<{ expanded: string; controls: string; handle: string }>(`(() => {
    const toggle = document.getElementById('machine-ssh-import-toggle')
    return {
      expanded: toggle ? toggle.getAttribute('aria-expanded') || '' : '',
      controls: toggle ? toggle.getAttribute('aria-controls') || '' : '',
      handle: toggle ? (toggle.innerText || '').trim() : '',
    }
  })()`)
  assert.equal(beforeOpen.expanded, "false")
  assert.equal(beforeOpen.controls, "machine-ssh-import-panel")
  assert.equal(beforeOpen.handle, copy.toggle, `${variant.name}: toggle label ${beforeOpen.handle}`)
  await click(page, "#machine-ssh-import-toggle")
  await expectImportLoaded(page, variant.locale)

  const candidates = await candidateFacts(page)
  const aliases = candidates.map((entry) => entry.alias).sort()
  assert.deepEqual(aliases, ["dup-box", "import-box", "included-box", "jump-box"], `${variant.name}: candidate list`)
  const panelText = await textOf(page, "#machine-ssh-import-panel")
  assert.ok(panelText.includes(copy.wildcard), `${variant.name}: wildcard warning`)
  assert.ok(panelText.includes(copy.unsupportedDirective), `${variant.name}: unsupported warning`)
  assert.ok(panelText.includes(copy.includeDenied), `${variant.name}: include denied warning`)
  assert.equal(panelText.includes("outside-box"), false, `${variant.name}: out-of-scope include hidden`)
  const importCandidate = candidates.find((entry) => entry.alias === "import-box")
  assert.equal(importCandidate?.disabled, false)
  assert.equal(importCandidate?.ariaPressed, "false")
  assert.ok(importCandidate?.flags.includes(copy.duplicateFlag), `${variant.name}: duplicate flag: ${importCandidate?.flags.join(' | ')}`)
  const jump = candidates.find((entry) => entry.alias === "jump-box")
  assert.equal(jump?.disabled, false, `${variant.name}: jump-box enabled`)
  assert.notEqual(jump?.ariaDisabled, "true", `${variant.name}: jump-box aria-disabled`)
  assert.ok(jump?.text.includes("ProxyJump bastion"), `${variant.name}: jump-box proxy text`)
  assert.equal(jump?.proxy, "ProxyJump bastion", `${variant.name}: jump-box proxy chip`)
  assert.ok(jump?.text.includes(copy.candidateUnsupported), `${variant.name}: jump-box unsupported label`)
}

async function verifyVariantSelection(page: PageContext, variant: Variant, copy: (typeof TEXT)[Variant["locale"]]): Promise<void> {
  await selectJumpBoxCandidate(page, variant.locale === "zh-CN" ? "已填入 jump-box" : "Prefilled jump-box")
  await selectImportBox(page, false, variant.locale)
  const authFacts = await page.evaluate<{ configLabel: string; configChecked: boolean; pickerHidden: boolean; identityText: string; identityHint: string }>(`(() => {
    const configRadio = document.querySelector('input.machine-auth-radio[value="ssh-config"]')
    const select = document.querySelector('.machine-ssh-identity-select')
    const picker = document.getElementById('machine-ssh-identity-picker')
    return {
      configLabel: configRadio && configRadio.closest('label') ? configRadio.closest('label').innerText : '',
      configChecked: Boolean(configRadio && configRadio.checked),
      pickerHidden: picker ? picker.hidden : true,
      identityText: select && select.selectedOptions && select.selectedOptions[0] ? select.selectedOptions[0].textContent || '' : '',
      identityHint: document.querySelector('.machine-ssh-identity-hint')?.textContent || '',
    }
  })()`)
  assert.equal(authFacts.configChecked, true, `${variant.name}: ssh-config radio selected`)
  assert.ok(authFacts.configLabel.includes(copy.authLabel), `${variant.name}: auth label ${authFacts.configLabel}`)
  assert.equal(authFacts.pickerHidden, false, `${variant.name}: identity picker visible`)
  assert.ok(authFacts.identityText.includes("client_key"), `${variant.name}: identity text ${authFacts.identityText}`)
  assert.ok(authFacts.identityHint.includes(copy.identityHint), `${variant.name}: identity hint ${authFacts.identityHint}`)
  await assertStepOneLabels(page, variant.name)
  await assertTouchTargets(page, variant.name)
  if (variant.reduce) {
    assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-reduced-motion: reduce)').matches`), true)
    const durations = await page.evaluate<Record<string, string>>(`(() => ({
      candidate: getComputedStyle(document.querySelector('.machine-ssh-candidate')).transitionDuration,
      toggle: getComputedStyle(document.getElementById('machine-ssh-import-toggle')).transitionDuration,
      button: getComputedStyle(document.querySelector('.machine-wizard-next')).transitionDuration,
    }))()`)
    assert.equal(durations.candidate, "0s", `${variant.name}: candidate transition ${durations.candidate}`)
    assert.equal(durations.toggle, "0s", `${variant.name}: toggle transition ${durations.toggle}`)
    assert.equal(durations.button, "0s", `${variant.name}: button transition ${durations.button}`)
  }
  await assertNoOverflow(page, variant.name)
  await page.screenshot(path.join(SHOTS, `machines-ssh-import-${variant.name}.png`))
}

async function verifyVariantDuplicateBlocked(page: PageContext, variant: Variant, copy: (typeof TEXT)[Variant["locale"]]): Promise<void> {
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-error[role="alert"]')) && document.querySelector('.machine-wizard-error').innerText.includes('import-box-ui')`, 10_000)
  const alertText = await textOf(page, ".machine-wizard-error")
  assert.equal(await page.evaluate<string>(`document.querySelector('.machine-wizard-error')?.getAttribute('role') || ''`), "alert")
  assert.ok(alertText.includes(copy.duplicateBlocked), `${variant.name}: duplicate alert ${alertText}`)
  assert.equal(await remoteMachineCount(), 1, `${variant.name}: duplicate submit creates no machine`)
  await click(page, "#machine-wizard-form .machine-wizard-actions > .machine-btn")
  await page.waitFor(`document.getElementById('machines-wizard').hidden`, 10_000)
}

async function verifyVariant(variant: Variant): Promise<void> {
  const copy = TEXT[variant.locale]
  await setLanguage(variant.locale)
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme)
  try {
    await prepareVariantPage(page, variant)
    await verifyVariantCandidates(page, variant, copy)
    await verifyVariantSelection(page, variant, copy)
    await verifyVariantDuplicateBlocked(page, variant, copy)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `${variant.name} console errors: ${errors.join('\n')}`)
}

test("machines SSH import stays usable across light/dark, zh/en, desktop/mobile, reduced motion and touch layouts", async () => {
  const variants: Variant[] = [
    { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light", reduce: false, locale: "zh-CN", reloadWithLocalStorage: false },
    { name: "desktop-dark-en-reduced", viewport: DESKTOP, scheme: "dark", reduce: true, locale: "en-US", reloadWithLocalStorage: true },
    { name: "mobile-light-en", viewport: MOBILE, scheme: "light", reduce: false, locale: "en-US", reloadWithLocalStorage: true },
    { name: "mobile-dark-zh", viewport: MOBILE, scheme: "dark", reduce: false, locale: "zh-CN", reloadWithLocalStorage: false },
  ]
  for (const variant of variants) await verifyVariant(variant)
  await setLanguage("zh-CN")
})
