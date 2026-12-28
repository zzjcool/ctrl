import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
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
const SHOTS = "/tmp/ctrl-machine-ssh-auth-shots"

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  profile: string
  tempHome: string
  sshd: SshdFixture
  llm: FakeLlm
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  url: string
}

interface Variant {
  name: string
  viewport: Viewport
  scheme: "light" | "dark"
  locale: "zh-CN" | "en-US"
  retryKey: boolean
}

interface RecordedFetch {
  method: string
  url: string
  status: number
  text: string
}

const COPY = {
  "zh-CN": {
    agentLabel: "使用服务端 ssh-agent",
    hint: "不是浏览器电脑上的 ssh-agent",
    status: "ctrl 服务端当前没有可用的 ssh-agent",
    summary: "ctrl 服务端没有可用的 ssh-agent",
    detail: "浏览器电脑上的 ssh-agent 无法直接使用",
    passed: "测试通过",
  },
  "en-US": {
    agentLabel: "Use server ssh-agent",
    hint: "not the ssh-agent on your browser computer",
    status: "The ctrl server has no usable ssh-agent",
    summary: "The ctrl server has no usable ssh-agent",
    detail: "browser-side ssh-agent cannot be used directly",
    passed: "Test passed",
  },
} as const

const VARIANTS: Variant[] = [
  { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light", locale: "zh-CN", retryKey: true },
  { name: "desktop-dark-en", viewport: DESKTOP, scheme: "dark", locale: "en-US", retryKey: false },
  { name: "mobile-light-zh", viewport: MOBILE, scheme: "light", locale: "zh-CN", retryKey: false },
  { name: "mobile-dark-en", viewport: MOBILE, scheme: "dark", locale: "en-US", retryKey: false },
  { name: "desktop-light-en", viewport: DESKTOP, scheme: "light", locale: "en-US", retryKey: false },
  { name: "desktop-dark-zh", viewport: DESKTOP, scheme: "dark", locale: "zh-CN", retryKey: false },
  { name: "mobile-light-en", viewport: MOBILE, scheme: "light", locale: "en-US", retryKey: false },
  { name: "mobile-dark-zh", viewport: MOBILE, scheme: "dark", locale: "zh-CN", retryKey: false },
]

let fixture: Fixture
let savedSshAuthSock: string | undefined

function api(method: string, requestPath: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return fetch(`${fixture.url.replace(/\/$/u, "")}${requestPath}`, {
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

async function openWork(page: PageContext, name: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector('[data-work-open="${name}"]')
    if (!node) throw new Error('missing work entry ${name}')
    node.click()
    return true
  })()`)
  await page.waitFor(`!document.querySelector('[data-work-page="${name}"]').hidden`, 15_000)
}

async function installFetchRecorder(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    if (window.__agentAuthFetchInstalled === true) return true
    window.__agentAuthFetchInstalled = true
    window.__agentAuthFetch = []
    const original = window.fetch.bind(window)
    window.fetch = async (...args) => {
      const input = args[0]
      const init = args[1] || {}
      const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '')
      const method = String(init.method || (input && input.method) || 'GET').toUpperCase()
      const response = await original(...args)
      if (url.includes('/api/v1/machines')) {
        let text = ''
        try { text = await response.clone().text() } catch {}
        window.__agentAuthFetch.push({ method, url, status: response.status, text })
      }
      return response
    }
    return true
  })()`)
}

async function recordedFetches(page: PageContext): Promise<RecordedFetch[]> {
  return await page.evaluate<RecordedFetch[]>(`window.__agentAuthFetch || []`)
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; panel: number; wizard: number }>(`(() => {
    const node = document.getElementById('machines-wizard')
    const panel = document.getElementById('machines-panel')
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      panel: panel ? panel.scrollWidth - panel.clientWidth : 0,
      wizard: node ? node.scrollWidth - node.clientWidth : 0,
    }
  })()`)
  assert.equal(facts.doc <= 1, true, `${label}: document overflows by ${facts.doc}px`)
  assert.equal(facts.panel <= 1, true, `${label}: panel overflows by ${facts.panel}px`)
  assert.equal(facts.wizard <= 1, true, `${label}: wizard overflows by ${facts.wizard}px`)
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
        out.push({ tag: node.tagName.toLowerCase(), cls: String(node.className || '').slice(0, 60), text: String(node.textContent || node.value || '').trim().slice(0, 30), height: Math.round(rect.height * 10) / 10 })
      }
    }
    return out
  })()`)
  assert.deepEqual(small, [], `${label}: touch targets smaller than 44px: ${JSON.stringify(small)}`)
}

async function openAgentWizard(page: PageContext, variant: Variant): Promise<Record<string, any>> {
  const copy = COPY[variant.locale]
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('#machines-list .machine-row[data-machine-id="local"]'))`, 15_000)
  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`, 15_000)
  await page.waitFor(`Boolean(document.querySelector('input.machine-auth-radio[value="key"]:checked'))`, 10_000)
  await page.waitFor(`Boolean(document.getElementById('machine-agent-status')) && !document.getElementById('machine-agent-status').hidden && document.getElementById('machine-agent-status').dataset.agentAvailable === 'false'`, 10_000)
  const initial = await page.evaluate<Record<string, any>>(`(() => {
    const key = document.querySelector('input.machine-auth-radio[value="key"]')
    const agent = document.querySelector('input.machine-auth-radio[value="agent"]')
    const keyBox = document.getElementById('machine-private-key')
    const status = document.getElementById('machine-agent-status')
    const hint = document.querySelector('.machine-agent-hint')
    return {
      keyChecked: Boolean(key && key.checked),
      agentChecked: Boolean(agent && agent.checked),
      keyHidden: keyBox ? keyBox.hidden : null,
      hint: hint ? (hint.textContent || '') : '',
      status: status ? (status.textContent || '') : '',
      statusRole: status ? status.getAttribute('role') || '' : '',
      statusAvailable: status ? status.dataset.agentAvailable || '' : '',
      agentLabel: agent ? (agent.closest('label')?.innerText || '') : '',
    }
  })()`)
  assert.equal(initial.keyChecked, true, `${variant.name}: default auth is imported key`)
  assert.equal(initial.agentChecked, false, `${variant.name}: agent is not the default`)
  assert.equal(initial.keyHidden, false, `${variant.name}: key input visible by default`)
  assert.ok(initial.hint.includes(copy.hint), `${variant.name}: server-side agent hint: ${initial.hint}`)
  assert.ok(initial.status.includes(copy.status), `${variant.name}: agent unavailable status: ${initial.status}`)
  assert.equal(initial.statusRole, "status", `${variant.name}: agent status is announced`)
  assert.equal(initial.statusAvailable, "false", `${variant.name}: agent status reports unavailable`)
  assert.ok(initial.agentLabel.includes(copy.agentLabel), `${variant.name}: agent option label clarifies server side: ${initial.agentLabel}`)
  return initial
}

async function runAgentDraftFailure(page: PageContext, variant: Variant): Promise<Record<string, any>> {
  await setField(page, "#machine-name", `agent-box-${variant.name}`)
  await setField(page, "#machine-host", "127.0.0.1")
  await setField(page, "#machine-port", String(fixture.sshd.port))
  await setField(page, "#machine-username", "root")
  await click(page, 'input.machine-auth-radio[value="agent"]')
  await page.waitFor(`document.querySelector('input.machine-auth-radio[value="agent"]').checked && document.getElementById('machine-private-key').hidden === true`, 5_000)
  await click(page, "#machine-wizard-draft-test")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-confirm'))`, 20_000)
  await click(page, "#machine-wizard-form .machine-draft-confirm")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="fail"]'))`, 20_000)
  return await page.evaluate<Record<string, any>>(`(() => {
    const root = document.querySelector('#machine-wizard-form .machine-draft-result')
    const summary = root ? root.querySelector('.machine-draft-summary') : null
    const detail = root ? root.querySelector('.machine-draft-detail') : null
    const steps = Array.from(document.querySelectorAll('#machine-wizard-form .machine-test-steps .machine-step')).map((node) => ({ step: node.dataset.step || '', tone: node.dataset.tone || '' }))
    return {
      summary: summary ? (summary.textContent || '').trim() : '',
      summaryRole: summary ? summary.getAttribute('role') || '' : '',
      detail: detail ? (detail.textContent || '').trim() : '',
      steps,
      host: document.getElementById('machine-host')?.value || '',
      port: document.getElementById('machine-port')?.value || '',
      username: document.getElementById('machine-username')?.value || '',
      agentChecked: Boolean(document.querySelector('input.machine-auth-radio[value="agent"]')?.checked),
      keyHidden: document.getElementById('machine-private-key')?.hidden,
      resultText: root ? ((root.innerText || '') + '\\n' + (root.textContent || '') + '\\n' + (root.outerHTML || '')) : '',
    }
  })()`)
}

function assertAgentFailureFacts(facts: Record<string, any>, variant: Variant): void {
  const copy = COPY[variant.locale]
  assert.ok(facts.summary.includes(copy.summary), `${variant.name}: localized agent summary: ${facts.summary}`)
  assert.equal(facts.summaryRole, "alert", `${variant.name}: error summary is an alert`)
  assert.ok(facts.detail.includes(copy.detail), `${variant.name}: localized detail explains browser agent cannot be used: ${facts.detail}`)
  assert.equal(facts.resultText.includes("/dev/null"), false, `${variant.name}: UI does not expose /dev/null`)
  assert.equal(facts.resultText.includes("bad permissions"), false, `${variant.name}: UI does not expose bad permissions`)
  assert.equal(facts.resultText.includes("Permission denied"), false, `${variant.name}: UI does not expose raw ssh stderr`)
  assert.equal(facts.resultText.includes("IdentityFile"), false, `${variant.name}: UI does not expose identity options`)
  assert.equal(facts.host, "127.0.0.1", `${variant.name}: host preserved after failure`)
  assert.equal(facts.port, String(fixture.sshd.port), `${variant.name}: port preserved after failure`)
  assert.equal(facts.username, "root", `${variant.name}: username preserved after failure`)
  assert.equal(facts.agentChecked, true, `${variant.name}: agent selection preserved`)
  assert.equal(facts.keyHidden, true, `${variant.name}: key input stays hidden for agent mode`)
  const tones: Record<string, string> = {}
  for (const step of facts.steps) tones[step.step] = step.tone
  assert.equal(tones.reach, "ok", `${variant.name}: reach step ok`)
  assert.equal(tones.hostKey, "ok", `${variant.name}: host key step ok`)
  assert.equal(tones.auth, "fail", `${variant.name}: auth step failed`)
  assert.equal(tones.probe, "muted", `${variant.name}: probe step skipped`)
}

async function assertAgentFetchRecorder(page: PageContext, variant: Variant): Promise<void> {
  const fetches = await recordedFetches(page)
  const agentStatusFetch = fetches.find((entry) => entry.method === "GET" && entry.url.endsWith("/api/v1/machines/ssh-agent"))
  assert.ok(agentStatusFetch, `${variant.name}: wizard fetched server ssh-agent status`)
  assert.equal(agentStatusFetch.status, 200)
  const statusJson = JSON.parse(agentStatusFetch.text)
  assert.equal(statusJson.available, false)
  assert.equal(statusJson.reason, "unset")
  const draftFetches = fetches.filter((entry) => entry.method === "POST" && entry.url.endsWith("/api/v1/machines/test"))
  assert.equal(draftFetches.length, 2, `${variant.name}: scan then confirmed agent draft test`)
  const failure = draftFetches[draftFetches.length - 1]
  assert.equal(failure.status, 200)
  assert.equal(failure.text.includes("/dev/null"), false, `${variant.name}: API response has no /dev/null`)
  assert.equal(failure.text.includes("bad permissions"), false, `${variant.name}: API response has no bad permissions`)
  const failureJson = JSON.parse(failure.text)
  assert.equal(failureJson.errorCode, "AUTH_AGENT_UNAVAILABLE")
  assert.equal(failureJson.state, "auth_failed")
  assert.equal(fetches.some((entry) => entry.method === "POST" && /\/api\/v1\/machines$/u.test(entry.url)), false, `${variant.name}: failed draft test creates no machine`)
}

async function verifyKeyRetry(page: PageContext, variant: Variant): Promise<void> {
  await click(page, 'input.machine-auth-radio[value="key"]')
  await page.waitFor(`document.getElementById('machine-private-key').hidden === false`, 5_000)
  await setField(page, "#machine-private-key", fixture.sshd.clientKey)
  await click(page, "#machine-wizard-draft-test")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="ok"]')) || Boolean(document.querySelector('#machine-wizard-form .machine-draft-confirm'))`, 20_000)
  if (await page.evaluate<boolean>(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-confirm'))`)) {
    await click(page, "#machine-wizard-form .machine-draft-confirm")
  }
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form .machine-draft-result[data-draft-result="ok"]'))`, 20_000)
  const okFacts = await page.evaluate<Record<string, any>>(`(() => {
    const root = document.querySelector('#machine-wizard-form .machine-draft-result')
    return {
      summary: root?.querySelector('.machine-draft-summary')?.textContent || '',
      role: root?.querySelector('.machine-draft-summary')?.getAttribute('role') || '',
      text: root ? ((root.innerText || '') + '\\n' + (root.outerHTML || '')) : '',
    }
  })()`)
  assert.ok(okFacts.summary.includes(COPY[variant.locale].passed), `${variant.name}: key retry passes: ${okFacts.summary}`)
  assert.equal(okFacts.role, "status")
  assert.equal(okFacts.text.includes(fixture.sshd.clientKey.trim()), false, `${variant.name}: key retry result hides key material`)
  await assertNoOverflow(page, `${variant.name} key retry`)
  await page.screenshot(path.join(SHOTS, `key-retry-passed-${variant.name}.png`))
}

async function verifyAgentVariant(variant: Variant): Promise<void> {
  await setLanguage(variant.locale)
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme)
  try {
    await installFetchRecorder(page)
    await openAgentWizard(page, variant)
    const facts = await runAgentDraftFailure(page, variant)
    assertAgentFailureFacts(facts, variant)
    await assertAgentFetchRecorder(page, variant)
    await assertNoOverflow(page, variant.name)
    if (variant.viewport.mobile) await assertTouchTargets(page, variant.name)
    await page.evaluate(`(() => { document.querySelector('#machine-wizard-form .machine-draft-result')?.scrollIntoView({ block: 'center' }); return true })()`)
    await page.screenshot(path.join(SHOTS, `agent-unavailable-${variant.name}.png`))
    if (variant.retryKey) await verifyKeyRetry(page, variant)
  } finally {
    await page.close()
  }
  const errors = consoleErrors(fixture.devtools.events, eventsFrom)
  assert.deepEqual(errors, [], `${variant.name}: console errors: ${errors.join('\n')}`)
}

before(async () => {
  savedSshAuthSock = process.env.SSH_AUTH_SOCK
  delete process.env.SSH_AUTH_SOCK
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-machine-ssh-auth-e2e-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-machine-ssh-auth-e2e-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-machine-ssh-auth-e2e-chrome-"))
  const tempHome = mkdtempSync(path.join(tmpdir(), "ctrl-machine-ssh-auth-e2e-home-"))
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
    agent: "machine-ssh-auth-e2e",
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
  fixture = { running, root, workspace, profile, tempHome, sshd, llm, chrome, devtools, url: `http://127.0.0.1:${running.port}/` }
})

after(async () => {
  if (savedSshAuthSock === undefined) delete process.env.SSH_AUTH_SOCK
  else process.env.SSH_AUTH_SOCK = savedSshAuthSock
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

test("machine wizard defaults to imported keys and explains server-side ssh-agent unavailability across locales, themes and viewports", async () => {
  for (const variant of VARIANTS) await verifyAgentVariant(variant)
  const agentStatus = await api("GET", "/api/v1/machines/ssh-agent")
  assert.equal(agentStatus.status, 200, agentStatus.text)
  assert.equal(agentStatus.json.available, false)
  assert.equal(agentStatus.json.reason, "unset")
  const machines = await api("GET", "/api/v1/machines")
  assert.equal(machines.status, 200)
  assert.deepEqual(machines.json.machines.map((machine: any) => machine.id), ["local"])
})

async function selectValue(page: PageContext, selector: string, value: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing select ' + ${JSON.stringify(selector)})
    node.value = ${JSON.stringify(value)}
    node.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
}

async function seedAgentDetailMachine(): Promise<string> {
  const created = await api("POST", "/api/v1/machines", {
    name: "agent-detail-box",
    host: "127.0.0.1",
    port: fixture.sshd.port,
    username: "root",
    auth: { type: "agent" },
  })
  assert.equal(created.status, 201, created.text)
  const id = String(created.json.id)
  const scan = await api("POST", `/api/v1/machines/${id}/test`)
  assert.equal(scan.status, 200, scan.text)
  assert.equal(scan.json.needsTrust, true)
  const trust = await api("POST", `/api/v1/machines/${id}/trust`, { fingerprint: scan.json.fingerprint })
  assert.equal(trust.status, 200, trust.text)
  const tested = await api("POST", `/api/v1/machines/${id}/test`)
  assert.equal(tested.status, 200, tested.text)
  assert.equal(tested.json.ok, false)
  assert.equal(tested.json.state, "auth_failed")
  assert.equal(tested.json.errorCode, "AUTH_AGENT_UNAVAILABLE")
  assert.equal(tested.text.includes("/dev/null"), false)
  assert.equal(tested.text.includes("bad permissions"), false)
  return id
}

async function openDetailForTest(page: PageContext, id: string): Promise<void> {
  await installFetchRecorder(page)
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="${id}"]'))`, 15_000)
  await click(page, `.machine-row[data-machine-id="${id}"] .machine-card-main`)
  await page.waitFor(`Boolean(document.querySelector('#machines-detail .machine-detail'))`, 15_000)
  await click(page, ".machine-detail-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-test-error'))`, 20_000)
  const detailError = await page.evaluate<string>(`(document.querySelector('.machine-test-error')?.textContent || '').trim()`)
  assert.ok(detailError.includes(COPY["zh-CN"].detail), `detail test error localized: ${detailError}`)
  assert.equal(detailError.includes("/dev/null"), false)
  assert.equal(detailError.includes("bad permissions"), false)
  assert.equal(await page.evaluate<boolean>(`document.querySelector('#machines-detail .machine-state')?.textContent?.includes('认证失败') === true`), true)
}

async function verifyEditDraftError(page: PageContext): Promise<void> {
  await click(page, ".machine-detail-edit")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form'))`, 10_000)
  await click(page, ".machine-edit-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form .machine-draft-result[data-draft-result="fail"]'))`, 20_000)
  const editFacts = await page.evaluate<Record<string, string>>(`(() => {
    const root = document.querySelector('.machine-edit-form .machine-draft-result')
    return {
      summary: (root?.querySelector('.machine-draft-summary')?.textContent || '').trim(),
      detail: (root?.querySelector('.machine-draft-detail')?.textContent || '').trim(),
      text: root ? ((root.innerText || '') + '\\n' + (root.outerHTML || '')) : '',
    }
  })()`)
  assert.ok(editFacts.summary.includes(COPY["zh-CN"].summary), `edit draft summary localized: ${editFacts.summary}`)
  assert.ok(editFacts.detail.includes(COPY["zh-CN"].detail), `edit draft detail localized: ${editFacts.detail}`)
  assert.equal(editFacts.text.includes("/dev/null"), false)
  assert.equal(editFacts.text.includes("bad permissions"), false)
  await click(page, ".machine-edit-form .machine-detail-actions > .machine-btn")
}

async function verifyCredentialDraftError(page: PageContext): Promise<void> {
  await click(page, ".machine-credential-open")
  await page.waitFor(`Boolean(document.querySelector('.machine-credential-form')) && !document.getElementById('machine-credential-agent-status')?.hidden`, 10_000)
  const credentialHint = await page.evaluate<Record<string, string>>(`(() => {
    const status = document.getElementById('machine-credential-agent-status')
    const hint = document.querySelector('.machine-credential-form .machine-agent-hint')
    return {
      status: status ? (status.textContent || '') : '',
      hint: hint ? (hint.textContent || '') : '',
      available: status ? status.dataset.agentAvailable || '' : '',
      type: document.getElementById('machine-credential-type')?.value || '',
    }
  })()`)
  assert.equal(credentialHint.type, "agent")
  assert.equal(credentialHint.available, "false")
  assert.ok(credentialHint.status.includes(COPY["zh-CN"].status), `credential agent status: ${credentialHint.status}`)
  assert.ok(credentialHint.hint.includes(COPY["zh-CN"].hint), `credential agent hint: ${credentialHint.hint}`)
  await selectValue(page, "#machine-credential-type", "agent")
  await click(page, ".machine-credential-test")
  await page.waitFor(`Boolean(document.querySelector('.machine-credential-form .machine-draft-result[data-draft-result="fail"]'))`, 20_000)
  const credentialFacts = await page.evaluate<Record<string, string>>(`(() => {
    const root = document.querySelector('.machine-credential-form .machine-draft-result')
    return {
      summary: (root?.querySelector('.machine-draft-summary')?.textContent || '').trim(),
      detail: (root?.querySelector('.machine-draft-detail')?.textContent || '').trim(),
      text: root ? ((root.innerText || '') + '\\n' + (root.outerHTML || '')) : '',
    }
  })()`)
  assert.ok(credentialFacts.summary.includes(COPY["zh-CN"].summary), `credential draft summary localized: ${credentialFacts.summary}`)
  assert.ok(credentialFacts.detail.includes(COPY["zh-CN"].detail), `credential draft detail localized: ${credentialFacts.detail}`)
  assert.equal(credentialFacts.text.includes("/dev/null"), false)
  assert.equal(credentialFacts.text.includes("bad permissions"), false)
}

test("saved machine detail and edit paths surface localized server ssh-agent errors without internal paths", async () => {
  await setLanguage("zh-CN")
  const id = await seedAgentDetailMachine()
  try {
    const eventsFrom = fixture.devtools.events.length
    const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
    try {
      await openDetailForTest(page, id)
      await verifyEditDraftError(page)
      await verifyCredentialDraftError(page)
    } finally {
      await page.close()
    }
    const errors = consoleErrors(fixture.devtools.events, eventsFrom)
    assert.deepEqual(errors, [], `saved machine paths console errors: ${errors.join('\n')}`)
  } finally {
    const deleted = await api("DELETE", `/api/v1/machines/${id}`)
    assert.equal(deleted.status, 200, deleted.text)
  }
})
