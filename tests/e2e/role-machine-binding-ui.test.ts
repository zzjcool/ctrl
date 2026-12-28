import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { MachineService } from "../../src/machines/service.ts"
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
const SHOTS = "/tmp/role-machine-binding-e2e-shots"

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
let localRoleId = ""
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

async function waitApi(read: () => Promise<any | undefined>, what: string, timeoutMs = 30_000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(120)
  }
}

async function textOf(page: PageContext, selector: string): Promise<string> {
  return await page.evaluate<string>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    return node ? node.innerText : ''
  })()`)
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

async function resetToast(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const toast = document.getElementById('toast')
    if (!toast) return true
    toast.hidden = true
    toast.textContent = ''
    return true
  })()`)
}

async function waitToastContains(page: PageContext, needle: string, label: string): Promise<void> {
  await page.waitFor(`(() => {
    const toast = document.getElementById('toast')
    return Boolean(toast && !toast.hidden && (toast.innerText || '').includes(${JSON.stringify(needle)}))
  })()`, 20_000)
}

async function submitRemoteFocusExpectError(page: PageContext, title: string, cwd: string, needle: string): Promise<void> {
  await resetToast(page)
  await setField(page, "#focus-input", title)
  await setField(page, "#focus-cwd", cwd)
  await page.evaluate(`(() => {
    const form = document.getElementById('focus-add')
    if (!form) throw new Error('missing focus form')
    form.requestSubmit()
    return true
  })()`)
  await waitToastContains(page, needle, title)
  const kept = await page.evaluate<Record<string, string>>(`(() => ({
    input: document.getElementById('focus-input')?.value || '',
    role: document.getElementById('focus-role')?.value || '',
    machine: document.getElementById('focus-machine')?.value || '',
    cwd: document.getElementById('focus-cwd')?.value || '',
  }))()`)
  assert.equal(kept.input, title, `${title}: focus title stays in the form`)
  assert.equal(kept.role, roleId, `${title}: role stays selected`)
  assert.equal(kept.machine, machineId, `${title}: machine stays selected`)
  assert.equal(kept.cwd, cwd, `${title}: cwd stays in the form`)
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

async function reloadReady(page: PageContext): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting')`, 25_000)
}

async function prepareLocale(page: PageContext, locale: "zh-CN" | "en-US"): Promise<void> {
  const reply = await api("POST", "/api/v1/settings", { values: { language: locale } })
  assert.equal(reply.status, 200, `set language ${locale}: ${reply.text}`)
  await page.evaluate(`localStorage.setItem('ctrl-locale', ${JSON.stringify(locale)}); true`)
  await reloadReady(page)
  await page.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, 15_000)
}

async function assertNoOverflow(page: PageContext, label: string): Promise<void> {
  const facts = await page.evaluate<{ doc: number; visible: Record<string, number>; details: string[] }>(`(() => {
    const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth
    const visible = {}
    const details = []
    for (const id of ['roles-detail', 'focus-panel', 'focus-location']) {
      const node = document.getElementById(id)
      if (!node || node.hidden) continue
      visible[id] = node.scrollWidth - node.clientWidth
      if (visible[id] > 1) {
        const box = node.getBoundingClientRect()
        for (const child of node.querySelectorAll('*')) {
          const rect = child.getBoundingClientRect()
          if (rect.right > box.right + 1 || child.scrollWidth > child.clientWidth + 1) {
            details.push(id + ':' + child.tagName + '#' + child.id + '.' + String(child.className) + ':' + Math.round(rect.left) + '-' + Math.round(rect.right) + '/' + child.clientWidth + '+' + (child.scrollWidth - child.clientWidth))
          }
        }
      }
    }
    return { doc, visible, details: details.slice(0, 12) }
  })()`)
  assert.equal(facts.doc <= 1, true, `${label}: document overflows horizontally by ${facts.doc}px`)
  for (const [id, over] of Object.entries(facts.visible)) {
    assert.equal(over <= 1, true, `${label}: #${id} overflows horizontally by ${over}px ${facts.details.join(' | ')}`)
  }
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

async function createRoleInUi(page: PageContext, name: string): Promise<void> {
  await openWork(page, "roles")
  await page.waitFor(`!document.getElementById('roles-count').textContent.includes('—')`, 15_000)
  await click(page, "#roles-new")
  await page.waitFor(`Boolean(document.querySelector('#roles-detail .role-form'))`, 15_000)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#roles-detail .role-group').length`), 3)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#roles-detail .role-policy-section').length`), 1)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#roles-detail .role-tool-check, #roles-detail .role-tool-approval, #roles-detail .role-policy-mode, #roles-detail .role-policy-tags-input, #roles-detail .role-machine-default, #roles-detail .role-policy-summary, #roles-detail .role-policy-json').length`), 0)
  assert.equal((await textOf(page, "#roles-detail")).includes("工具与权限"), false, "role editor omits tools and permissions")
  await setField(page, '#roles-detail input[name="name"]', name)
  await page.waitFor(`Boolean(document.querySelector('#roles-detail input.role-available-machine[value="${machineId}"]'))`, 15_000)
  await setChecked(page, `#roles-detail input.role-available-machine[value="${machineId}"]`, true)
  await page.waitFor(`Boolean(document.querySelector('#roles-detail input.role-available-machine[value="${machineId}"]')?.checked)`, 10_000)
  await click(page, "#roles-detail .role-btn-primary")
  const role = await waitApi(async () => {
    const reply = await api("GET", "/api/v1/roles")
    return reply.json?.roles?.find((entry: any) => entry.name === name)
  }, "UI-created role")
  roleId = String(role.id)
  assert.deepEqual(role.machines, ["local", machineId])
  assert.equal(role.machinePolicy, undefined)
  assert.equal("machinePolicy" in role, false)
}

async function createFocusInUi(page: PageContext): Promise<void> {
  fixture.llm.reset()
  fixture.llm.push({ stream: true, toolCalls: [{ name: "read", arguments: { path: "hello.txt" } }] })
  fixture.llm.push({ stream: true, toolCalls: [{ name: "bash", arguments: { command: "printf ui-done > ui-created.txt" } }] })
  fixture.llm.push({ stream: true, content: "UI 焦点远端完成" })
  fixture.llm.push({ stream: true, content: "收到" })
  await page.evaluate(`(() => {
    const role = document.getElementById('focus-role')
    if (!role) throw new Error('missing focus role select')
    role.value = ${JSON.stringify(roleId)}
    role.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await page.waitFor(`(() => {
    const select = document.getElementById('focus-machine')
    return select && Array.from(select.options).some((option) => option.value === ${JSON.stringify(machineId)}) && select.value === 'local'
  })()`, 15_000)
  const options = await page.evaluate<string[]>(`Array.from(document.querySelectorAll('#focus-machine option')).map((option) => option.value)`)
  assert.deepEqual(options, ["local", machineId])
  await setField(page, "#focus-machine", machineId)
  const remoteCwdFacts = await page.evaluate<Record<string, any>>(`(() => {
    const cwd = document.getElementById('focus-cwd')
    const hint = document.getElementById('focus-cwd-hint')
    return {
      datalist: Boolean(document.getElementById('focus-cwd-options')),
      list: cwd ? cwd.getAttribute('list') : 'missing',
      placeholder: cwd ? cwd.getAttribute('placeholder') || '' : '',
      ariaLabel: cwd ? cwd.getAttribute('aria-label') || '' : '',
      hintHidden: hint ? Boolean(hint.hidden) : true,
      hint: hint ? (hint.textContent || '') : '',
    }
  })()`)
  assert.equal(remoteCwdFacts.datalist, false, "machine roots datalist is gone")
  assert.equal(remoteCwdFacts.list, null, "cwd input has no datalist binding")
  assert.equal(remoteCwdFacts.placeholder.includes("/home/user/project"), true, `remote cwd placeholder has an example: ${remoteCwdFacts.placeholder}`)
  assert.ok(remoteCwdFacts.ariaLabel.length > 0, "remote cwd input has a label")
  assert.equal(remoteCwdFacts.hintHidden, false, "remote cwd hint is visible")
  assert.equal(remoteCwdFacts.hint.includes("通过 SSH 校验存在且为目录"), true, `remote cwd hint: ${remoteCwdFacts.hint}`)
  await submitRemoteFocusExpectError(page, "缺 cwd 测试", "", "remote cwd is required")
  await submitRemoteFocusExpectError(page, "不存在目录测试", path.join(fixture.root, "missing-remote-dir"), "remote working directory does not exist")
  await submitRemoteFocusExpectError(page, "文件路径测试", path.join(fixture.workDir, "not-a-directory.txt"), "not a directory")
  await setField(page, "#focus-cwd", fixture.workDir)
  await setField(page, "#focus-input", "UI 远端焦点")
  await page.evaluate(`(() => {
    const form = document.getElementById('focus-add')
    if (!form) throw new Error('missing focus form')
    form.requestSubmit()
    return true
  })()`)
  const item = await waitApi(async () => {
    const reply = await api("GET", "/api/v1/focus?view=panel&finished=0")
    return reply.json?.items?.find((entry: any) => entry.machineId === machineId && (String(entry.title ?? '').includes('UI 远端焦点') || String(entry.text ?? '').includes('UI 远端焦点')))
  }, "UI-created remote focus", 30_000)
  focusId = String(item.id)
  await page.waitFor(`Boolean(document.querySelector('.focus-item[data-focus-id="${focusId}"] .focus-machine'))`, 20_000)
  assert.equal(await textOf(page, `.focus-item[data-focus-id="${focusId}"] .focus-machine`), "dev-box")
  await waitApi(async () => {
    if (!existsSync(path.join(fixture.workDir, "ui-created.txt"))) return undefined
    if (!readFileSync(path.join(fixture.workDir, "ui-created.txt"), "utf8").includes("ui-done")) return undefined
    const events = await api("GET", `/api/v1/focus/${focusId}/events`)
    const activity = Array.isArray(events.json?.activity) ? events.json.activity : []
    const bash = activity.find((entry: any) => entry.kind === "tool_result" && entry.toolName === "bash")
    return bash ? activity : undefined
  }, "UI focus remote tool execution", 30_000)
}

async function verifyUiRejection(page: PageContext): Promise<void> {
  const localRole = await api("POST", "/api/v1/roles", { name: "local-only-ui", machines: ["local"] })
  assert.equal(localRole.status, 201, localRole.text)
  localRoleId = String(localRole.json.id)
  await reloadReady(page)
  await openWork(page, "focus")
  await page.waitFor(`Array.from(document.querySelectorAll('#focus-role option')).some((option) => option.value === ${JSON.stringify(localRoleId)})`, 15_000)
  await page.evaluate(`(() => {
    const role = document.getElementById('focus-role')
    role.value = ${JSON.stringify(localRoleId)}
    role.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await page.waitFor(`(() => {
    const select = document.getElementById('focus-machine')
    return select && select.options.length === 1 && select.options[0].value === 'local'
  })()`, 15_000)
  await page.evaluate(`(() => {
    const select = document.getElementById('focus-machine')
    const option = document.createElement('option')
    option.value = ${JSON.stringify(machineId)}
    option.textContent = 'dev-box'
    select.appendChild(option)
    select.value = ${JSON.stringify(machineId)}
    select.dispatchEvent(new Event('change', { bubbles: true }))
    document.getElementById('focus-input').value = '拒绝测试'
    document.getElementById('focus-add').requestSubmit()
    return true
  })()`)
  await page.waitFor(`(() => {
    const toast = document.getElementById('toast')
    return Boolean(toast && !toast.hidden && /PERMISSION_DENIED|not bound|不允许/u.test(toast.innerText))
  })()`, 15_000)
}

async function verifyFocusLifecycleCwd(): Promise<void> {
  const inside = path.join(fixture.workDir, "nested")
  mkdirSync(inside, { recursive: true })
  const moved = await api("POST", `/api/v1/focus/${focusId}/update`, { cwd: inside })
  assert.equal(moved.status, 200, moved.text)
  assert.equal(moved.json.item.cwd, inside)
  const outside = path.join(fixture.root, "legacy-roots-outside")
  mkdirSync(outside, { recursive: true })
  const movedOutside = await api("POST", `/api/v1/focus/${focusId}/update`, { cwd: outside })
  assert.equal(movedOutside.status, 200, movedOutside.text)
  assert.equal(movedOutside.json.item.cwd, outside, "cwd outside any legacy roots is accepted after SSH validation")
  const missing = await api("POST", `/api/v1/focus/${focusId}/update`, { cwd: path.join(fixture.root, "missing-cwd") })
  assert.equal(missing.status, 400, missing.text)
  assert.match(missing.text, /remote working directory does not exist/u)
  assert.doesNotMatch(missing.text, /roots|within/iu)
  const file = await api("POST", `/api/v1/focus/${focusId}/update`, { cwd: path.join(fixture.workDir, "hello.txt") })
  assert.equal(file.status, 400, file.text)
  assert.match(file.text, /not a directory/u)
  assert.doesNotMatch(file.text, /roots|within/iu)
  const frozen = await api("POST", `/api/v1/focus/${focusId}/update`, { machine: machineId })
  assert.equal(frozen.status, 400, frozen.text)
  assert.match(frozen.text, /machine is fixed/u)
  const detail = await api("GET", `/api/v1/focus/${focusId}`)
  assert.equal(detail.json.item.cwd, outside)
  assert.equal(detail.json.item.machineId, machineId)
}

async function verifyVariant(variant: { name: string; viewport: Viewport; scheme: "light" | "dark"; locale: "zh-CN" | "en-US" }): Promise<void> {
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, variant.viewport, variant.scheme)
  try {
    await prepareLocale(page, variant.locale)
    await openWork(page, "roles")
    await page.waitFor(`Boolean(document.querySelector('.role-card[data-role-id="${roleId}"]'))`, 15_000)
    await click(page, `.role-card[data-role-id="${roleId}"]`)
    await page.waitFor(`Boolean(document.querySelector('#roles-detail .role-form'))`, 15_000)
    const expected = variant.locale === "zh-CN" ? "可用机器" : "Available machines"
    const detailText = await textOf(page, "#roles-detail")
    assert.ok(detailText.includes(expected), `${variant.name}: available machines heading in ${detailText.slice(0, 240)}`)
    assert.equal(detailText.includes("工具与权限") || detailText.includes("Tools & permissions"), false, `${variant.name}: role editor omits tools and permissions`)
    assert.equal(await page.evaluate<number>(`document.querySelectorAll('#roles-detail .role-policy-section').length`), 1, `${variant.name}: role editor has one policy section`)
    assert.equal(await page.evaluate<number>(`document.querySelectorAll('#roles-detail .role-tool-check, #roles-detail .role-tool-approval, #roles-detail .role-policy-mode, #roles-detail .role-policy-tags-input, #roles-detail .role-machine-default, #roles-detail .role-policy-summary, #roles-detail .role-policy-json').length`), 0, `${variant.name}: role editor has no legacy policy controls`)
    const state = await page.evaluate<{ localDisabled: boolean; localChecked: boolean; remoteChecked: boolean }>(`(() => {
      const local = document.querySelector('#roles-detail input.role-available-machine[value="local"]')
      const remote = document.querySelector('#roles-detail input.role-available-machine[value="${machineId}"]')
      return { localDisabled: Boolean(local && local.disabled), localChecked: Boolean(local && local.checked), remoteChecked: Boolean(remote && remote.checked) }
    })()`)
    assert.equal(state.localDisabled, true, `${variant.name}: local is locked on`)
    assert.equal(state.localChecked, true, `${variant.name}: local is checked`)
    assert.equal(state.remoteChecked, true, `${variant.name}: bound machine is checked`)
    await assertNoOverflow(page, `${variant.name} role editor`)
    if (variant.viewport.mobile) {
      await assertTouchTargets(page, `${variant.name} role editor`, [".role-btn-primary", ".role-available-clear", ".role-policy-check"])
    }
    await page.screenshot(path.join(SHOTS, `role-machines-${variant.name}.png`))
    await openWork(page, "focus")
    await page.waitFor(`Array.from(document.querySelectorAll('#focus-role option')).some((option) => option.value === ${JSON.stringify(roleId)})`, 15_000)
    await page.evaluate(`(() => {
      const role = document.getElementById('focus-role')
      role.value = ${JSON.stringify(roleId)}
      role.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    await page.waitFor(`(() => {
      const select = document.getElementById('focus-machine')
      return select && Array.from(select.options).some((option) => option.value === ${JSON.stringify(machineId)})
    })()`, 15_000)
    const focusOptions = await page.evaluate<string[]>(`Array.from(document.querySelectorAll('#focus-machine option')).map((option) => option.value)`)
    assert.deepEqual(focusOptions, ["local", machineId])
    await setField(page, "#focus-machine", machineId)
    const cwdUi = await page.evaluate<Record<string, any>>(`(() => {
      const cwd = document.getElementById('focus-cwd')
      const hint = document.getElementById('focus-cwd-hint')
      const expectedHint = ${JSON.stringify(variant.locale === "zh-CN" ? "通过 SSH 校验存在且为目录" : "Verified via SSH to exist and be a directory")}
      return {
        datalist: Boolean(document.getElementById('focus-cwd-options')),
        list: cwd ? cwd.getAttribute('list') : 'missing',
        placeholder: cwd ? cwd.getAttribute('placeholder') || '' : '',
        hintHidden: hint ? Boolean(hint.hidden) : true,
        hint: hint ? (hint.textContent || '').trim() : '',
        hintMatches: hint ? (hint.textContent || '').includes(expectedHint) : false,
      }
    })()`)
    assert.equal(cwdUi.datalist, false, `${variant.name}: roots datalist removed`)
    assert.equal(cwdUi.list, null, `${variant.name}: cwd has no list attribute`)
    assert.equal(cwdUi.placeholder.includes("/home/user/project"), true, `${variant.name}: cwd example placeholder ${cwdUi.placeholder}`)
    assert.equal(cwdUi.hintHidden, false, `${variant.name}: remote cwd hint visible`)
    assert.equal(cwdUi.hintMatches, true, `${variant.name}: remote cwd hint localized: ${cwdUi.hint}`)
    const expectedSummary = variant.locale === "zh-CN" ? "能力：0 skills · 0 MCP · 0 扩展" : "Capabilities: 0 skills · 0 MCP · 0 extensions"
    assert.equal((await textOf(page, "#focus-role-summary")).trim(), expectedSummary, `${variant.name}: role capability summary`)
    await assertNoOverflow(page, `${variant.name} focus creation`)
    if (variant.viewport.mobile) {
      await assertTouchTargets(page, `${variant.name} focus creation`, ["#focus-role", "#focus-machine", "#focus-cwd"])
    }
    await page.screenshot(path.join(SHOTS, `focus-create-${variant.name}.png`))
    const errors = consoleErrors(fixture.devtools.events, from)
    assert.deepEqual(errors, [], `${variant.name} console errors: ${errors.join('\n')}`)
  } finally {
    await page.close()
  }
}

before(async () => {
  const llm = await startFakeLlm()
  const sshd = await startSshdFixture()
  if (sshd === undefined) throw new Error("sshd fixture is unavailable")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-role-ui-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-role-ui-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-role-ui-chrome-"))
  const workDir = path.join(root, "remote-project")
  mkdirSync(workDir, { recursive: true })
  writeFileSync(path.join(workDir, "hello.txt"), "ui-role-hello\n")
  writeFileSync(path.join(workDir, "not-a-directory.txt"), "not a directory\n")
  mkdirSync(SHOTS, { recursive: true })
  seedFakePiAuth(root, llm.url)
  const running = await startServer({
    root,
    agent: "role-machine-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_API_KEY: "test-key" },
  })
  await running.ctx.focusActors?.reattachActive()
  const db = running.ctx.memory.handle()
  assert.ok(db)
  const machineService = new MachineService({ db, ctrlRoot: root })
  const machine = machineService.create({
    name: "dev-box",
    host: "127.0.0.1",
    port: sshd.port,
    username: "root",
    auth: { type: "key", privateKey: sshd.clientKey },
    tags: ["dev"],
  })
  machineId = String(machine.id)
  const tested = await machineService.test(machineId)
  await machineService.trust(machineId, { fingerprint: String(tested.fingerprint) })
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

test("role editor binds machines and focus creation applies role machine and hand-filled remote cwd", { timeout: 90_000 }, async () => {
  const eventsFrom = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await createRoleInUi(page, "ui-bound-role")
    await openWork(page, "focus")
    await page.waitFor(`Array.from(document.querySelectorAll('#focus-role option')).some((option) => option.value === ${JSON.stringify(roleId)})`, 15_000)
    await createFocusInUi(page)
    await verifyFocusLifecycleCwd()
    await verifyUiRejection(page)
    const errors = consoleErrors(fixture.devtools.events, eventsFrom).filter((entry) => !entry.includes("status of 400"))
    assert.deepEqual(errors, [], `role creation flow console errors: ${errors.join('\n')}`)
  } finally {
    if (focusId !== "") await api("POST", `/api/v1/focus/${focusId}/drop`, { reason: "role machine UI flow cleanup" })
    focusId = ""
    await page.close()
  }
})

test("role machines and focus creation stay inside mobile, desktop, light, dark and zh/en layouts", { timeout: 120_000 }, async () => {
  const variants = [
    { name: "desktop-light-zh", viewport: DESKTOP, scheme: "light" as const, locale: "zh-CN" as const },
    { name: "desktop-dark-en", viewport: DESKTOP, scheme: "dark" as const, locale: "en-US" as const },
    { name: "mobile-light-en", viewport: MOBILE, scheme: "light" as const, locale: "en-US" as const },
    { name: "mobile-dark-zh", viewport: MOBILE, scheme: "dark" as const, locale: "zh-CN" as const },
  ]
  try {
    for (const variant of variants) await verifyVariant(variant)
  } finally {
    if (focusId !== "") await api("POST", `/api/v1/focus/${focusId}/drop`, { reason: "role machine UI e2e complete" })
    focusId = ""
  }
})
