import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
const SHOTS = "/tmp/remote-machines-e2e-shots"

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
  workDir: string
  sshd: SshdFixture
  llm: FakeLlm
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  url: string
}

let fixture: Fixture
let machineId = ""
let roleId = ""
let focusId = ""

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

async function waitApi(read: () => Promise<any | undefined>, what: string, timeoutMs = 25_000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(120)
  }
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

async function setChecked(page: PageContext, selector: string, checked: boolean): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing checkbox ' + ${JSON.stringify(selector)})
    node.checked = ${JSON.stringify(checked)}
    node.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
}

async function pressEnter(page: PageContext): Promise<void> {
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: "\r" }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, page.sessionId)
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
  await page.waitFor(`!document.querySelector('[data-work-page="${name}"]').hidden`)
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; visible: Record<string, number> }>(`(() => {
    const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth
    const visible = {}
    for (const id of ['machines-panel', 'machines-detail', 'roles-detail', 'focus-detail', 'focus-agent', 'focus-panel']) {
      const node = document.getElementById(id)
      if (!node || node.hidden) continue
      visible[id] = node.scrollWidth - node.clientWidth
    }
    return { doc, visible }
  })()`)
  assert.equal(facts.doc <= 1, true, `${label}: document overflows horizontally by ${facts.doc}px`)
  for (const [id, over] of Object.entries(facts.visible)) {
    assert.equal(over <= 1, true, `${label}: #${id} overflows horizontally by ${over}px`)
  }
}

async function assertNoSecret(page: PageContext, secret: string, label: string): Promise<void> {
  const leaked = await page.evaluate<boolean>(`(() => {
    const text = document.body.innerText + '\\n' + (document.body.textContent || '')
    if (text.includes(${JSON.stringify(secret)})) return true
    for (const node of document.querySelectorAll('input, textarea')) {
      if (typeof node.value === 'string' && node.value.includes(${JSON.stringify(secret)})) return true
    }
    return false
  })()`)
  assert.equal(leaked, false, `${label}: private key content leaked into the page`)
}

async function assertTouchTargets(page: PageContext, label: string, selectors: string[]): Promise<void> {
  const sizes = await page.evaluate<Record<string, number>>(`(() => {
    const out = {}
    for (const selector of ${JSON.stringify(selectors)}) {
      for (const node of document.querySelectorAll(selector)) {
        if (node.hidden || node.getClientRects().length === 0) continue
        const rect = node.getBoundingClientRect()
        out[selector] = Math.min(out[selector] === undefined ? 999 : out[selector], rect.height)
      }
    }
    return out
  })()`)
  for (const selector of selectors) {
    const height = sizes[selector]
    if (height === undefined) continue
    assert.equal(height >= 43.5, true, `${label}: ${selector} touch height ${height}px < 44px`)
  }
}

async function setReducedMotion(page: PageContext, scheme: "light" | "dark", mobile: boolean, reduce: boolean): Promise<void> {
  const features = [
    { name: "prefers-color-scheme", value: scheme },
    { name: "hover", value: mobile ? "none" : "hover" },
    { name: "pointer", value: mobile ? "coarse" : "fine" },
    { name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" },
  ]
  await page.devtools.send("Emulation.setEmulatedMedia", { media: "", features }, page.sessionId)
}

function auditRoles(roleIdToFind: string): Promise<any | undefined> {
  return api("GET", "/api/v1/roles").then((reply) => reply.json?.roles?.find((entry: any) => entry.id === roleIdToFind))
}

before(async () => {
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-remote-ui-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-remote-ui-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-remote-ui-chrome-"))
  const workDir = path.join(root, "remote-project")
  mkdirSync(workDir, { recursive: true })
  writeFileSync(path.join(workDir, "hello.txt"), "remote-ui-hello\n")
  mkdirSync(SHOTS, { recursive: true })
  seedFakePiAuth(root, llm.url)
  const running = await startServer({
    root,
    agent: "remote-ui-e2e",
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
  await running.ctx.focusActors?.reattachActive()
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  fixture = { running, root, workspace, profile, workDir, sshd, llm, chrome, devtools, url: `http://127.0.0.1:${running.port}/` }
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
  if (process.env.CTRL_KEEP_SHOTS !== "1") rmSync(SHOTS, { recursive: true, force: true })
})

async function runMachineWizard(page: PageContext): Promise<void> {
  await openWork(page, "machines")
  await page.waitFor(`document.querySelector('#machines-list .machine-row[data-machine-id="local"]') && document.getElementById('machines-count').textContent.includes('1 台本机')`)
  assert.match(await textOf(page, "#machines-list .machine-row[data-machine-id=\"local\"]"), /本机/u)
  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`)
  await setField(page, "#machine-name", "dev-box")
  await setField(page, "#machine-host", "127.0.0.1")
  await setField(page, "#machine-port", String(fixture.sshd.port))
  await setField(page, "#machine-username", "root")
  await click(page, 'input.machine-auth-radio[value="key"]')
  await page.waitFor(`!document.getElementById('machine-private-key').hidden`)
  await setField(page, "#machine-private-key", fixture.sshd.clientKey)
  await setField(page, "#machine-tags", "dev, inspect")
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#machine-wizard-form .machine-root-path, #machine-wizard-form .machine-root-editor, #machine-wizard-form #machine-default-root').length`), 0, "wizard has no directory fields")
  assert.equal(await page.evaluate<boolean>(`document.querySelector('.machine-steps [aria-current="step"]').dataset.step === '1'`), true)
  await click(page, "#machine-wizard-next")
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-trust')) && Boolean(document.querySelector('.machine-fingerprint'))`, 25_000)
  const fingerprint = await textOf(page, ".machine-fingerprint")
  assert.match(fingerprint, /^SHA256:/u)
  assert.equal(await page.evaluate<boolean>(`document.querySelector('.machine-steps [aria-current="step"]').dataset.step === '2'`), true)
  await assertNoSecret(page, fixture.sshd.clientKey, "wizard step 2")
  await page.evaluate(`(() => { document.querySelector('.machine-wizard-trust').focus(); return true })()`)
  await pressEnter(page)
  await page.waitFor(`Boolean(document.querySelector('.machine-wizard-facts')) && Boolean(document.querySelector('.machine-wizard-finish'))`, 25_000)
  const probeText = await textOf(page, ".machine-wizard-facts")
  assert.match(probeText, /系统|架构|延迟/u)
  assert.equal(await page.evaluate<string>(`document.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || ''`), "3")
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('.machine-root-path, .machine-root-editor, #machine-default-root').length`), 0, "finish step has no directory fields")
  await page.waitFor(`document.querySelector('.machine-wizard-finish')?.disabled === false`, 10_000)
  await click(page, ".machine-wizard-finish")
  await page.waitFor(`document.getElementById('machines-wizard').hidden && Boolean(document.querySelector('#machines-list .machine-row[data-machine-id^="mach-"]'))`, 20_000)
  const row = await page.evaluate<{ id: string; state: string; text: string }>(`(() => {
    const node = document.querySelector('#machines-list .machine-row[data-machine-id^="mach-"]')
    return { id: node.dataset.machineId, state: node.dataset.machineState || '', text: node.innerText }
  })()`)
  machineId = row.id
  await page.waitFor(`document.querySelector('.machine-row[data-machine-id="${machineId}"] .machine-state').textContent.includes('在线')`, 10_000)
  assert.match(row.text, /dev-box/u)
  assert.equal(await page.evaluate<boolean>(`document.getElementById('machines-count').textContent.includes('1 台远端 + 1 台本机')`), true)
  await assertNoSecret(page, fixture.sshd.clientKey, "machines list")
  await assertNoOverflow(page, "machines desktop list")
  await page.screenshot(path.join(SHOTS, "machines-list-desktop-light.png"))
}

async function verifyMachineDetail(page: PageContext): Promise<void> {
  await click(page, `.machine-row[data-machine-id="${machineId}"] .machine-card-main`)
  await page.waitFor(`(() => {
    const detail = document.getElementById('machines-detail')
    return detail && !detail.hidden && Boolean(detail.querySelector('.machine-detail')) && detail.innerText.includes('关联角色') && detail.innerText.includes('审计')
  })()`, 15_000)
  const detailText = await textOf(page, "#machines-detail")
  for (const title of ["连接", "标签", "关联角色", "审计"]) assert.ok(detailText.includes(title), `detail shows ${title}`)
  assert.equal(detailText.includes("目录与权限") || detailText.includes("默认目录"), false, "detail keeps no directory copy")
  assert.match(detailText, new RegExp(`SSH · root@127\\.0\\.0\\.1:${fixture.sshd.port}`, "u"))
  assert.equal(await page.evaluate<boolean>(`document.querySelectorAll('#machines-detail .machine-detail-section').length >= 3`), true)
  await assertNoSecret(page, fixture.sshd.clientKey, "machine detail")
  await click(page, ".machine-detail-edit")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form'))`)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('.machine-edit-form .machine-root-path, .machine-edit-form .machine-root-editor, .machine-edit-form .machine-edit-default-root, .machine-edit-form #machine-default-root').length`), 0, "edit form has no directory fields")
  await setField(page, ".machine-edit-name", "dev-box")
  await setField(page, ".machine-edit-tags", "dev, inspect")
  await click(page, ".machine-edit-form button[type=\"submit\"]")
  await page.waitFor(`!document.querySelector('.machine-edit-form') && document.querySelector('.machine-detail-name').textContent === 'dev-box'`, 10_000)
  await assertNoOverflow(page, "machine detail desktop")
  await page.screenshot(path.join(SHOTS, "machine-detail-desktop-light.png"))

  await click(page, ".machine-detail-toggle")
  await page.waitFor(`document.querySelector('.machine-detail-toggle').textContent === '启用'`, 10_000)
  await click(page, ".machine-detail-toggle")
  await page.waitFor(`document.querySelector('.machine-detail-toggle').textContent === '禁用'`, 10_000)
  await click(page, ".machine-detail-test")
  await page.waitFor(`document.querySelector('#machines-detail .machine-state').textContent.includes('在线') && !document.querySelector('.machine-detail-test').disabled`, 25_000)
}

async function verifyRemoteRole(page: PageContext): Promise<void> {
  await openWork(page, "roles")
  await page.waitFor(`Boolean(document.getElementById('roles-template-new')) && document.getElementById('roles-count').textContent.includes('个角色')`, 15_000)
  const templates = await api("GET", "/api/v1/roles/templates")
  assert.equal(templates.status, 200, templates.text)
  for (const template of templates.json.templates) {
    assert.equal("machinePolicy" in template, false, `template ${template.id} omits machinePolicy`)
  }
  await click(page, "#roles-template-new")
  await page.waitFor(`document.querySelectorAll('.role-template').length === 3`, 10_000)
  const templatesText = await textOf(page, "#roles-templates")
  for (const name of ["本机助手", "远程开发者", "只读巡检"]) assert.ok(templatesText.includes(name), `template ${name} listed`)
  await click(page, '.role-template[data-template-id="preset-remote-developer"]')
  await page.waitFor(`(() => {
    const cards = Array.from(document.querySelectorAll('.role-card'))
    return cards.some((card) => card.innerText.includes('远程开发者'))
  })()`, 15_000)
  const rolesList = await api("GET", "/api/v1/roles")
  const createdRole = rolesList.json.roles.find((entry: any) => entry.name === "远程开发者")
  assert.ok(createdRole, "template created the remote developer role")
  assert.deepEqual(createdRole.machines, ["local"])
  assert.equal("machinePolicy" in createdRole, false)
  roleId = String(createdRole.id)
  await click(page, `.role-card[data-role-id="${roleId}"]`)
  await page.waitFor(`Boolean(document.querySelector('#roles-detail .role-form'))`, 10_000)
  await page.waitFor(`Boolean(document.querySelector('#roles-detail input.role-available-machine[value="${machineId}"]'))`, 15_000)
  const roleSections = await page.evaluate<string[]>(`Array.from(document.querySelectorAll('#roles-detail .role-policy-section')).map((node) => node.innerText)`)
  assert.equal(roleSections.length, 1, `role editor exposes one machine section, got ${JSON.stringify(roleSections.map((s) => s.slice(0, 30)))}`)
  assert.match(roleSections[0], /工作机器/u)
  assert.match(roleSections[0], /可用机器/u)
  const removedRoleUi = await page.evaluate<{ legacy: number; tool: number; copy: string }>(`(() => {
    const root = document.querySelector('#roles-detail')
    return {
      legacy: root.querySelectorAll('.role-policy-mode, .role-policy-tags-input, .role-machine-default, .role-policy-summary, .role-policy-json').length,
      tool: root.querySelectorAll('.role-tool-check, .role-tool-approval').length,
      copy: root.innerText,
    }
  })()`)
  assert.equal(removedRoleUi.legacy, 0, "role editor has no retired machine policy controls")
  assert.equal(removedRoleUi.tool, 0, "role editor has no tool permission controls")
  assert.equal(/工具与权限|Tools & permissions/.test(removedRoleUi.copy), false, "role editor omits retired tools copy")
  await setChecked(page, `#roles-detail input.role-available-machine[value="${machineId}"]`, true)
  await page.waitFor(`Boolean(document.querySelector('#roles-detail input.role-available-machine[value="${machineId}"]')?.checked)`, 10_000)
  await setField(page, '#roles-detail input[name="workdir"]', fixture.workDir)
  assert.match(await textOf(page, "#roles-detail"), /dev-box/u)
  await assertNoOverflow(page, "role editor desktop")
  await page.screenshot(path.join(SHOTS, "role-editor-desktop-light.png"))
  await click(page, ".role-btn-primary")
  await waitApi(async () => {
    const role = await auditRoles(roleId)
    return Array.isArray(role?.machines) && role.machines.includes("local") && role.machines.includes(machineId) ? role : undefined
  }, "role save with bound machine")
  const savedRole = await auditRoles(roleId)
  assert.deepEqual(savedRole.machines, ["local", machineId])
  assert.equal("machinePolicy" in savedRole, false)
  assert.equal(savedRole.machinePolicy, undefined)
}

async function verifyLegacyRoleSave(page: PageContext, legacyId: string): Promise<void> {
  await page.waitFor(`Boolean(document.querySelector('.role-card[data-role-id="${legacyId}"]'))`, 15_000)
  await click(page, `.role-card[data-role-id="${legacyId}"]`)
  await page.waitFor(`Boolean(document.querySelector('#roles-detail .role-form'))`, 10_000)
  await page.waitFor(`Boolean(document.querySelector('#roles-detail input.role-available-machine[value="${machineId}"]'))`, 15_000)
  const facts = await page.evaluate<{ localDisabled: boolean; localChecked: boolean; remoteChecked: boolean; legacyControls: number; toolControls: number; text: string }>(`(() => {
    const root = document.querySelector('#roles-detail')
    const local = root.querySelector('input.role-available-machine[value="local"]')
    const remote = root.querySelector('input.role-available-machine[value="${machineId}"]')
    return {
      localDisabled: Boolean(local && local.disabled),
      localChecked: Boolean(local && local.checked),
      remoteChecked: Boolean(remote && remote.checked),
      legacyControls: root.querySelectorAll('.role-policy-mode, .role-policy-tags-input, .role-machine-default, .role-policy-summary, .role-policy-json').length,
      toolControls: root.querySelectorAll('.role-tool-check, .role-tool-approval').length,
      text: root.innerText,
    }
  })()`)
  assert.equal(facts.localDisabled, true, "legacy role editor locks local machine on")
  assert.equal(facts.localChecked, true, "legacy role editor checks local machine")
  assert.equal(facts.remoteChecked, false, "legacy role editor leaves remote machine unchecked")
  assert.equal(facts.legacyControls, 0, "legacy role editor has no retired machine policy controls")
  assert.equal(facts.toolControls, 0, "legacy role editor has no tool permission controls")
  assert.equal(facts.text.includes("仅本机"), false, "legacy role editor omits local-only badge")
  assert.equal(/工具与权限|Tools & permissions/.test(facts.text), false, "legacy role editor omits retired tools copy")
  await click(page, ".role-btn-primary")
  const legacySaved = await waitApi(async () => {
    const roles = await api("GET", "/api/v1/roles")
    const row = roles.json.roles.find((entry: any) => entry.id === legacyId)
    return row && Array.isArray(row.machines) && row.machines.length === 1 && row.machines[0] === "local" ? row : undefined
  }, "legacy role save persists local machines")
  assert.deepEqual(legacySaved.machines, ["local"])
  assert.equal("machinePolicy" in legacySaved, false)
  const legacyAfter = await api("GET", `/api/v1/roles/${legacyId}`)
  assert.deepEqual(legacyAfter.json.machines, ["local"])
  assert.equal("machinePolicy" in legacyAfter.json, false)
  assert.equal(legacyAfter.json.machinePolicy, undefined)
  await api("DELETE", `/api/v1/roles/${legacyId}`)
}

async function verifyMachineDeleteConflict(page: PageContext): Promise<void> {
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="${machineId}"]'))`, 15_000)
  await click(page, `.machine-row[data-machine-id="${machineId}"] .machine-card-main`)
  await page.waitFor(`Boolean(document.querySelector('#machines-detail .machine-detail'))`, 15_000)
  await click(page, ".machine-detail-delete")
  await page.waitFor(`Boolean(document.querySelector('.machine-delete-confirm'))`)
  await click(page, ".machine-delete-confirm .machine-btn-danger")
  await page.waitFor(`(() => {
    const error = document.querySelector('.machine-detail-error')
    return error && !error.hidden && error.textContent.includes('远程开发者')
  })()`, 10_000)
  assert.match(await textOf(page, ".machine-detail-error"), /仍被角色引用/u)
  await click(page, ".machine-delete-confirm .machine-btn-quiet")
  await page.waitFor(`!document.querySelector('.machine-delete-confirm')`)
}

type UiVariant = { name: string; viewport: Viewport; scheme: "light" | "dark"; reduce: boolean }

async function openRemoteFocusFlow(): Promise<void> {
fixture.llm.reset()
fixture.llm.push({ stream: true, toolCalls: [{ name: "read", arguments: { path: "hello.txt" } }] })
fixture.llm.push({ stream: true, toolCalls: [{ name: "bash", arguments: { command: "cat hello.txt" } }] })
fixture.llm.push({ stream: true, content: "远端流程完成" })
fixture.llm.push({ stream: true, content: "收到" })
const opened = await api("POST", "/api/v1/focus", {
  title: "远端 UI 流程",
  goal: "读取并执行远端命令",
  stages: ["执行", "验收"],
  role: roleId,
  machine: machineId,
  cwd: fixture.workDir,
})
assert.equal(opened.status, 200, opened.text)
focusId = String(opened.json.item.id)
await waitApi(async () => {
  const events = await api("GET", `/api/v1/focus/${focusId}/events`)
  const activity = Array.isArray(events.json?.activity) ? events.json.activity : []
  const results = activity.filter((entry: any) => entry.kind === "tool_result")
  const bash = results.find((entry: any) => entry.toolName === "bash" && String(entry.text ?? "").includes("remote-ui-hello"))
  if (!bash) return undefined
  const read = results.find((entry: any) => entry.toolName === "read")
  return read ? activity : undefined
}, "remote focus tool activity", 40_000)
const events = await api("GET", `/api/v1/focus/${focusId}/events`)
const activity = events.json.activity as Array<any>
for (const entry of activity.filter((item) => item.kind === "tool_call" || item.kind === "tool_result")) {
  assert.equal(entry.machineId, machineId)
  assert.equal(entry.machineName, "dev-box")
  assert.equal(entry.cwd, fixture.workDir)
}
assert.equal(readFileSync(path.join(fixture.workDir, "hello.txt"), "utf8"), "remote-ui-hello\n")
}

async function verifyFocusDesktopListAndDetail(page: PageContext): Promise<void> {
  await openWork(page, "focus")
  await page.waitFor(`Boolean(document.querySelector('.focus-item[data-focus-id="${focusId}"] .focus-machine'))`, 20_000)
  const cardMachine = await textOf(page, `.focus-item[data-focus-id="${focusId}"] .focus-machine`)
  assert.equal(cardMachine, "dev-box")
  const cardCwd = await page.evaluate<string>(`document.querySelector('.focus-item[data-focus-id="${focusId}"] .focus-cwd').getAttribute('title')`)
  assert.equal(cardCwd, fixture.workDir)
  const options = await page.evaluate<string[]>(`Array.from(document.querySelectorAll('#focus-machine option')).map((option) => option.value)`)
  assert.ok(options.includes("local"))
  assert.ok(options.includes(machineId))
  assert.equal(await page.evaluate<boolean>(`Boolean(document.getElementById('focus-cwd') && document.getElementById('focus-machine').getAttribute('aria-label'))`), true)

  await page.evaluate(`(() => { location.hash = "#/focus/${focusId}"; return true })()`)
  await page.waitFor(`(() => {
    const detail = document.getElementById('focus-detail')
    return detail && !detail.hidden && Boolean(detail.querySelector('.focus-detail-machine'))
  })()`, 20_000)
  assert.equal(await textOf(page, ".focus-detail-machine"), "dev-box")
  assert.equal(await page.evaluate<string>(`document.querySelector('.focus-detail-cwd').getAttribute('title')`), fixture.workDir)
  assert.match(await textOf(page, "#focus-detail"), /dev-box/u)
  await assertNoOverflow(page, "focus detail desktop light")
  await page.screenshot(path.join(SHOTS, "focus-detail-desktop-light.png"))
}

async function verifyFocusDesktopAgent(page: PageContext, eventsFrom: number): Promise<void> {
  await page.evaluate(`(() => { location.hash = "#/focus/${focusId}/agent"; return true })()`)
  await page.waitFor(`(() => {
    const root = document.getElementById('focus-agent')
    const read = document.querySelector('#focus-agent .focus-agent-row[data-tool="read"] .tool-machine')
    const bash = document.querySelector('#focus-agent .focus-agent-row[data-tool="bash"] .tool-machine')
    return Boolean(root && !root.hidden && read && bash && bash.closest('.row-tool').innerText.includes('remote-ui-hello'))
  })()`, 25_000)
  assert.equal(await textOf(page, '.focus-agent-row[data-tool="read"] .tool-machine'), "dev-box")
  assert.equal(await textOf(page, '.focus-agent-row[data-tool="bash"] .tool-machine'), "dev-box")
  const bashText = await textOf(page, '.focus-agent-row[data-tool="bash"]')
  assert.match(bashText, /dev-box · /u)
  assert.ok(bashText.includes(fixture.workDir), `bash card shows cwd ${fixture.workDir}`)
  await assertNoOverflow(page, "focus agent desktop light")
  await page.screenshot(path.join(SHOTS, "focus-agent-desktop-light.png"))
}

async function verifyVariantMachines(page: PageContext, variant: UiVariant): Promise<void> {
    await setReducedMotion(page, variant.scheme, variant.viewport.mobile, variant.reduce)
    if (variant.reduce) {
      assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-reduced-motion: reduce)').matches`), true)
    }
    await openWork(page, "machines")
    await page.waitFor(`Boolean(document.querySelector('.machine-row[data-machine-id="${machineId}"]'))`, 15_000)
    assert.match(await textOf(page, "#machines-panel"), /dev-box/u)
    if (variant.reduce) {
      const durations = await page.evaluate<{ card: string; button: string }>(`(() => {
        const card = document.querySelector('.machine-card')
        const button = document.querySelector('.machines-add')
        return { card: card ? getComputedStyle(card).transitionDuration : '', button: button ? getComputedStyle(button).transitionDuration : '' }
      })()`)
      assert.equal(durations.card, "0s", `reduced motion disables card transition: ${durations.card}`)
      assert.equal(durations.button, "0s", `reduced motion disables button transition: ${durations.button}`)
    }
    await assertNoOverflow(page, `${variant.name} machines list`)
    await page.screenshot(path.join(SHOTS, `machines-list-${variant.name}.png`))
    await click(page, "#machines-add")
    await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`)
    const aria = await page.evaluate<{ labels: number; radios: string; step: string; buttons: number }>(`(() => {
      const form = document.querySelector('#machine-wizard-form')
      const controls = Array.from(form.querySelectorAll('input, select, textarea'))
      const labels = controls.filter((node) => Boolean(node.getAttribute('aria-label')) || Boolean(node.closest('label')) || (node.id && form.querySelector('label[for="' + node.id + '"]'))).length
      return {
        labels,
        radios: document.querySelector('.machine-auth-group').getAttribute('role') || '',
        step: document.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || '',
        buttons: controls.length,
      }
    })()`)
    assert.equal(aria.labels, aria.buttons, `${variant.name}: every wizard control has a label`)
    assert.equal(aria.radios, "radiogroup")
    assert.equal(aria.step, "1")
    await assertNoOverflow(page, `${variant.name} wizard step 1`)
    await page.screenshot(path.join(SHOTS, `machines-wizard-${variant.name}.png`))
    await click(page, "#machines-wizard .machine-wizard-actions > .machine-btn")
    await page.waitFor(`document.getElementById('machines-wizard').hidden`)
    await click(page, `.machine-row[data-machine-id="${machineId}"] .machine-card-main`)
    await page.waitFor(`(() => {
      const detail = document.getElementById('machines-detail')
      return detail && !detail.hidden && detail.innerText.includes('审计') && Boolean(detail.querySelector('.machine-detail'))
    })()`, 15_000)
    await assertNoOverflow(page, `${variant.name} machine detail`)
    if (variant.viewport.mobile) {
      await assertTouchTargets(page, `${variant.name} machines`, [
        ".machines-add",
        ".machines-test-all",
        ".machine-card-main",
        ".machine-detail-test",
        ".machine-detail-edit",
        ".machine-detail-toggle",
        ".machine-detail-delete",
      ])
    }
    await page.screenshot(path.join(SHOTS, `machine-detail-${variant.name}.png`))
}

async function verifyVariantWorkPages(page: PageContext, variant: UiVariant): Promise<void> {
    await openWork(page, "roles")
    await page.waitFor(`document.getElementById('roles-count').textContent.includes('个角色') && Boolean(document.querySelector('.role-card[data-role-id="${roleId}"]'))`, 15_000)
    await click(page, `.role-card[data-role-id="${roleId}"]`)
    await page.waitFor(`Boolean(document.querySelector('#roles-detail .role-form'))`, 15_000)
    const roleText = await textOf(page, "#roles-detail")
    assert.match(roleText, /工作机器/u)
    assert.equal(roleText.includes("工具与权限") || roleText.includes("Tools & permissions"), false, `${variant.name}: role editor omits tools and permissions`)
    assert.equal(await page.evaluate<number>(`document.querySelectorAll('#roles-detail .role-policy-section').length`), 1, `${variant.name}: role editor has one policy section`)
    assert.equal(await page.evaluate<number>(`document.querySelectorAll('#roles-detail .role-tool-check, #roles-detail .role-tool-approval, #roles-detail .role-policy-mode, #roles-detail .role-policy-tags-input, #roles-detail .role-machine-default, #roles-detail .role-policy-summary, #roles-detail .role-policy-json').length`), 0, `${variant.name}: role editor has no legacy policy controls`)
    await assertNoOverflow(page, `${variant.name} role editor`)
    await page.screenshot(path.join(SHOTS, `role-editor-${variant.name}.png`))

    await openWork(page, "focus")
    await page.waitFor(`Boolean(document.querySelector('.focus-item[data-focus-id="${focusId}"] .focus-machine'))`, 20_000)
    assert.equal(await textOf(page, `.focus-item[data-focus-id="${focusId}"] .focus-machine`), "dev-box")
    await assertNoOverflow(page, `${variant.name} focus list`)
    await page.evaluate(`(() => { location.hash = "#/focus/${focusId}"; return true })()`)
    await page.waitFor(`(() => {
      const detail = document.getElementById('focus-detail')
      return detail && !detail.hidden && Boolean(detail.querySelector('.focus-detail-machine'))
    })()`, 20_000)
    await assertNoOverflow(page, `${variant.name} focus detail`)
    await page.screenshot(path.join(SHOTS, `focus-detail-${variant.name}.png`))
    await page.evaluate(`(() => { location.hash = "#/focus/${focusId}/agent"; return true })()`)
    await page.waitFor(`(() => {
      const root = document.getElementById('focus-agent')
      return Boolean(root && !root.hidden && root.querySelector('.focus-agent-row .tool-machine'))
    })()`, 25_000)
    assert.equal(await textOf(page, '.focus-agent-row[data-tool="bash"] .tool-machine'), "dev-box")
    await assertNoOverflow(page, `${variant.name} focus agent`)
    await page.screenshot(path.join(SHOTS, `focus-agent-${variant.name}.png`))
}

async function verifyVariant(variant: UiVariant): Promise<void> {
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme)
  try {
    await verifyVariantMachines(page, variant)
    await verifyVariantWorkPages(page, variant)
    const errors = consoleErrors(fixture.devtools.events, from)
    assert.deepEqual(errors, [], `${variant.name} console errors: ${errors.join('\n')}`)
  } finally {
    await page.close()
  }
}

test("machines wizard, detail, role policy editor and delete conflict work in a real browser", async () => {
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    const legacy = await api("POST", "/api/v1/roles", { name: "legacy-ui", description: "old role", workdir: fixture.workspace, machines: ["local"] })
    assert.equal(legacy.status, 201, legacy.text)
    assert.equal("machinePolicy" in legacy.json, false)
    const legacyId = String(legacy.json.id)
    const db = fixture.running.ctx.memory.handle()
    assert.ok(db)
    const legacyPolicy = JSON.stringify({
      version: 1,
      machines: { mode: "tagged", ids: [], tags: ["dev"], default: "local" },
      tools: { read: true, grep: true, find: true, ls: true, write: true, edit: true, bash: true, codemode: true },
      approval: { remoteBash: "allow", remoteWrite: "allow", machineManage: "deny" },
      limits: { bashTimeoutSec: 120, maxConcurrent: 2 },
    })
    const roleColumns = (db.prepare("PRAGMA table_info(roles)").all() as Array<Record<string, unknown>>).map((row) => String(row.name ?? ""))
    if (roleColumns.includes("machine_policy_json")) {
      db.prepare("UPDATE roles SET machines_json = NULL, machine_policy_json = ? WHERE id = ?").run(legacyPolicy, legacyId)
    } else {
      db.prepare("UPDATE roles SET machines_json = NULL WHERE id = ?").run(legacyId)
    }
    const seededLegacy = await api("GET", `/api/v1/roles/${legacyId}`)
    assert.equal(seededLegacy.status, 200, seededLegacy.text)
    assert.equal("machinePolicy" in seededLegacy.json, false)
    await runMachineWizard(page)
    await verifyMachineDetail(page)
    await verifyRemoteRole(page)
    await verifyLegacyRoleSave(page, legacyId)
    await verifyMachineDeleteConflict(page)
  } finally {
    await page.close()
  }
})

test("remote Focus detail, tool cards and responsive light/dark layouts show the machine location", async () => {
  assert.ok(machineId !== "", "machine created in the previous test")
  assert.ok(roleId !== "", "role created in the previous test")
  await openRemoteFocusFlow()
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await verifyFocusDesktopListAndDetail(page)
    await verifyFocusDesktopAgent(page, eventsFrom)
  } finally {
    await page.close()
  }

  const variants: UiVariant[] = [
    { name: "desktop-dark-reduced", viewport: DESKTOP, scheme: "dark", reduce: true },
    { name: "mobile-light", viewport: MOBILE, scheme: "light", reduce: false },
    { name: "mobile-dark", viewport: MOBILE, scheme: "dark", reduce: false },
  ]
  for (const variant of variants) await verifyVariant(variant)
  await api("POST", `/api/v1/focus/${focusId}/drop`, { reason: "remote UI e2e complete" })
})
