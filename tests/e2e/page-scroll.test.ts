import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { jobPaths, newJobId, writeJobMeta } from "../../src/jobs/store.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-llm.ts"
import { rmTree } from "../support/scratch.ts"
import {
  closeChrome,
  connect,
  freePort,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const SHOTS = "/tmp/ctrl-page-scroll-shots"

interface Variant {
  name: string
  viewport: Viewport
  scheme: "light" | "dark"
}

interface Fixture {
  running: RunningServer
  origin: string
  root: string
  workspace: string
  profile: string
  llm: FakeLlm
  chrome: ReturnType<typeof spawnChrome>
  devtools: Devtools
  machineId: string
  roleId: string
  focusId: string
  jobId: string
}

let fixture: Fixture

const VARIANTS: Variant[] = [
  { name: "desktop-light", viewport: DESKTOP, scheme: "light" },
  { name: "desktop-dark", viewport: DESKTOP, scheme: "dark" },
  { name: "mobile-light", viewport: MOBILE, scheme: "light" },
  { name: "mobile-dark", viewport: MOBILE, scheme: "dark" },
]

function longText(tag: string, lines: number): string {
  return Array.from({ length: lines }, (_, index) => `${tag} 第 ${index + 1} 行：用于验证长内容页面在手机和桌面视口下都能滚动到底部并触达操作区。`).join("\n")
}

async function api(method: string, pathname: string, body?: unknown): Promise<any> {
  const response = await fetch(fixture.origin + pathname, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {}
  assert.ok(response.status < 400, `${method} ${pathname} failed ${response.status}: ${text.slice(0, 200)}`)
  return json
}

async function seedCapabilities(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    const content = `---\nname: audit-skill-${index}\ndescription: Audit skill ${index}\n---\n${longText(`skill-${index}`, 60)}`
    await api("POST", "/api/v1/capabilities", { kind: "skill", content })
  }
}

async function seedMachine(): Promise<string> {
  const machine = await api("POST", "/api/v1/machines", {
    name: "audit-box",
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "key", privateKey: "test-private-key-scroll-audit\n" },
    tags: Array.from({ length: 12 }, (_, index) => `audit-tag-${index}-long-label`),
  })
  for (let index = 0; index < 8; index += 1) {
    await api("PATCH", `/api/v1/machines/${machine.id}`, { tags: Array.from({ length: 12 }, (_, tag) => `audit-tag-${tag}-long-label`) })
  }
  await api("POST", `/api/v1/machines/${machine.id}/test`, {})
  return String(machine.id)
}

async function seedRoles(machineId: string): Promise<string> {
  let firstId = ""
  for (let index = 0; index < 6; index += 1) {
    const body: Record<string, unknown> = {
      name: index === 0 ? "audit-long-role" : `audit-role-${index}`,
      description: `长内容角色 ${index}：${"用于滚动验证的说明。".repeat(8)}`,
      workdir: fixture.workspace,
      systemPrompt: longText(`role-${index}`, 30),
    }
    if (index === 0) {
      body.machinePolicy = {
        version: 1,
        machines: { mode: "selected", ids: [machineId], tags: [], default: machineId },
        tools: { read: true, grep: true, find: true, ls: true, write: true, edit: true, bash: true, codemode: true },
        approval: { remoteBash: "allow", remoteWrite: "allow", machineManage: "deny" },
        limits: { bashTimeoutSec: 120, maxConcurrent: 2 },
      }
    }
    const role = await api("POST", "/api/v1/roles", body)
    if (index === 0) firstId = String(role.id)
  }
  return firstId
}

async function seedTriggers(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await api("POST", "/api/v1/triggers", {
      name: index === 0 ? "audit-long-trigger" : `audit-trigger-${index}`,
      kind: "cron",
      expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      template: {
        title: `长内容触发器 ${index}`,
        goal: longText(`trigger-${index}`, 20),
        stages: ["调研", "实现", "验收"],
        checks: [],
        deployRequired: false,
      },
      overlap: "skip",
      catchUp: "skip",
      maxRunsPerDay: 5,
      notifyFailures: true,
      enabled: true,
    })
  }
}

async function seedJob(focusId: string): Promise<string> {
  const id = newJobId()
  const now = new Date().toISOString()
  writeJobMeta(fixture.running.ctx.agentHome, {
    id,
    task: longText("job-task", 20),
    cwd: fixture.workspace,
    model: "fake-model",
    thinking: "off",
    startedAt: now,
    exitedAt: now,
    code: 0,
    pid: 0,
    focusId,
  })
  const lines = Array.from({ length: 120 }, (_, index) => `assistant: job-output 第 ${index + 1} 行：长 transcript 用于验证任务详情页滚动到底部`).join("\n")
  writeFileSync(jobPaths(fixture.running.ctx.agentHome, id).logPath, `${lines}\n`)
  return id
}

async function seedFocus(): Promise<{ focusId: string; jobId: string }> {
  const role = await api("POST", "/api/v1/roles", { name: "audit-focus-role", description: "本地滚动审计角色", workdir: fixture.workspace })
  fixture.llm.reset()
  fixture.llm.push({ stream: true, content: longText("focus-output", 30) })
  fixture.llm.push({ stream: true, content: "收到" })
  const opened = await api("POST", "/api/v1/focus", {
    title: "滚动审计 Focus",
    goal: longText("focus-goal", 30),
    stages: ["调研", "实现", "验收"],
    role: role.id,
    machine: "local",
    cwd: fixture.workspace,
  })
  const focusId = String(opened.item.id)
  const jobId = await seedJob(focusId)
  return { focusId, jobId }
}

before(async () => {
  mkdirSync(SHOTS, { recursive: true })
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-page-scroll-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-page-scroll-work-"))
  const profile = mkdtempSync(path.join(tmpdir(), "ctrl-page-scroll-chrome-"))
  const llm = await startFakeLlm()
  seedFakePiAuth(root, llm.url)
  const running = await startServer({
    root,
    agent: "page-scroll-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_API_KEY: "test-key" },
  })
  await running.ctx.focusActors?.reattachActive()
  const devtoolsPort = await freePort()
  const chrome = spawnChrome(profile, devtoolsPort)
  const devtools = await connect(await waitForSocket(devtoolsPort))
  fixture = {
    running,
    origin: `http://127.0.0.1:${running.port}`,
    root,
    workspace,
    profile,
    llm,
    chrome,
    devtools,
    machineId: "",
    roleId: "",
    focusId: "",
    jobId: "",
  }
  await seedCapabilities()
  fixture.machineId = await seedMachine()
  fixture.roleId = await seedRoles(fixture.machineId)
  await seedTriggers()
  const focus = await seedFocus()
  fixture.focusId = focus.focusId
  fixture.jobId = focus.jobId
})

after(async () => {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  await fixture.llm.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  rmSync(fixture.profile, { recursive: true, force: true })
})

async function click(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error('missing selector ' + ${JSON.stringify(selector)})
    node.click()
    return true
  })()`)
}

async function openWork(page: PageContext, name: string): Promise<void> {
  await click(page, `[data-work-open="${name}"]`)
  await page.waitFor(`!document.querySelector('[data-work-page="${name}"]').hidden && Boolean(document.querySelector('[data-work-page="${name}"]'))`, 15_000)
  await sleep(150)
}

const MEASURE = (selector: string) => `(() => {
  const root = document.querySelector(${JSON.stringify(selector)});
  if (!root) return null;
  const cs = getComputedStyle(root);
  const rect = root.getBoundingClientRect();
  const chain = [];
  let node = root;
  while (node) {
    const style = getComputedStyle(node);
    chain.push({ id: node.id || '', cls: String(node.className || '').slice(0, 48), top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom, clientHeight: node.clientHeight, scrollHeight: node.scrollHeight, scrollTop: node.scrollTop, overflowY: style.overflowY, contain: style.contain });
    node = node.parentElement;
  }
  const scroller = chain.find((entry) => (entry.overflowY === 'auto' || entry.overflowY === 'scroll') && entry.scrollHeight > entry.clientHeight + 1) || null;
  const lastSection = root.querySelector('.machine-detail-section:last-child');
  const lastRect = lastSection ? lastSection.getBoundingClientRect() : null;
  return {
    root: { id: root.id, top: rect.top, bottom: rect.bottom, clientHeight: root.clientHeight, scrollHeight: root.scrollHeight, scrollTop: root.scrollTop, overflowY: cs.overflowY, contain: cs.contain },
    scroller,
    lastSectionBottom: lastRect ? lastRect.bottom : null,
    activeId: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : '',
  };
})()`

async function measure(page: PageContext, selector: string): Promise<any> {
  return await page.evaluate<any>(MEASURE(selector))
}

async function gesture(page: PageContext, selector: string, mobile: boolean, passes = 2): Promise<void> {
  const rect = await page.evaluate<{ x: number; y: number; bottom: number }>(`(() => {
    const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + Math.min(box.height / 2, 240)), bottom: Math.round(box.bottom) }
  })()`)
  if (mobile) {
    const safeY = await page.evaluate<number>(`(() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
      const x = Math.round(box.left + box.width / 2)
      const start = Math.min(700, Math.round(box.bottom - 36))
      const floor = Math.max(Math.round(box.top) + 36, start - 360)
      for (let y = start; y >= floor; y -= 24) {
        const hit = document.elementFromPoint(x, y)
        if (!hit) continue
        if (hit.closest('input, textarea, select, button, a, summary, label, [contenteditable]')) continue
        return y
      }
      return start
    })()`)
    for (let pass = 0; pass < passes; pass += 1) {
      const startY = safeY
      await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rect.x, y: startY, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
      for (let y = startY - 45; y >= Math.max(240, startY - 360); y -= 45) {
        await page.devtools.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: rect.x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
        await sleep(8)
      }
      await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
      await sleep(30)
    }
  } else {
    for (let pass = 0; pass < passes; pass += 1) {
      await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: rect.x, y: rect.y, deltaX: 0, deltaY: 500, buttons: 0 }, page.sessionId)
      await sleep(25)
    }
  }
  await sleep(120)
}

async function key(page: PageContext, name: string, code: string, vk: number): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code, windowsVirtualKeyCode: vk }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: vk }, page.sessionId)
  await sleep(120)
}

async function waitAtBottom(page: PageContext, selector: string, timeoutMs = 4_000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const facts = await measure(page, selector)
    const scroller = facts && facts.scroller
    if (scroller && scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 4) return facts
    assert.ok(Date.now() < deadline, `${selector} did not reach bottom: ${JSON.stringify(facts)}`)
    await sleep(80)
  }
}

async function resetFocus(page: PageContext, selector: string): Promise<void> {
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    node.scrollTop = 0
    if (typeof node.focus === 'function') node.focus({ preventScroll: true })
    return true
  })()`)
  await sleep(80)
}

async function assertDetailScrolls(page: PageContext, selector: string, variant: Variant, name: string): Promise<void> {
  const initial = await measure(page, selector)
  assert.ok(initial && initial.scroller, `${variant.name} ${name} has no scroll container: ${JSON.stringify(initial)}`)
  assert.ok(initial.root.scrollHeight > initial.root.clientHeight + 1, `${variant.name} ${name} should overflow vertically`)
  assert.equal(initial.root.overflowY, "auto", `${variant.name} ${name} detail scrolls in its own viewport`)
  await page.screenshot(path.join(SHOTS, `after-${name}-${variant.name}.png`))
  await resetFocus(page, selector)
  await gesture(page, selector, variant.viewport.mobile)
  const afterGesture = await measure(page, selector)
  assert.ok(afterGesture.scroller.scrollTop > 0, `${variant.name} ${name} gesture did not scroll`)
  await resetFocus(page, selector)
  await key(page, "PageDown", "PageDown", 34)
  const afterPageDown = await measure(page, selector)
  assert.ok(afterPageDown.scroller.scrollTop > 0, `${variant.name} ${name} PageDown did not scroll`)
  await key(page, "End", "End", 35)
  const bottom = await waitAtBottom(page, selector)
  assert.equal(bottom.activeId, selector.slice(1), `${variant.name} ${name} keeps keyboard focus on the detail`)
  assert.ok(bottom.root.bottom <= (variant.viewport.mobile ? 844 : 900) + 1, `${variant.name} ${name} escapes the viewport`)
}

async function assertActionHit(page: PageContext, selector: string, label: string): Promise<void> {
  const hit = await page.evaluate<boolean>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return false
    node.scrollIntoView({ block: 'nearest' })
    const rect = node.getBoundingClientRect()
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) return false
    const at = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return Boolean(at && (at === node || node.contains(at)))
  })()`)
  assert.equal(hit, true, `${label} is not clickable after scrolling`)
}

async function assertListScrolls(page: PageContext, selector: string, variant: Variant, name: string): Promise<void> {
  const facts = await measure(page, selector)
  if (!facts || facts.root.scrollHeight <= facts.root.clientHeight + 1) return
  assert.ok(facts.scroller, `${variant.name} ${name} list has no scroll container`)
  await gesture(page, selector, variant.viewport.mobile, 3)
  const after = await measure(page, selector)
  assert.ok(after.scroller.scrollTop > 0, `${variant.name} ${name} list gesture did not scroll`)
}

async function assertNoUselessScroll(page: PageContext, selector: string, label: string): Promise<void> {
  const facts = await measure(page, selector)
  if (!facts) return
  const scrollable = facts.root.scrollHeight > facts.root.clientHeight + 1 && facts.scroller
  assert.equal(scrollable, false, `${label} should not create a scrollbar for short content: ${JSON.stringify(facts)}`)
}

async function checkRoleDetail(page: PageContext, variant: Variant): Promise<void> {
  await openWork(page, "roles")
  await page.waitFor(`Boolean(document.querySelector('.role-card[data-role-id="${fixture.roleId}"]'))`, 15_000)
  await assertListScrolls(page, "#roles-panel", variant, "roles list")
  await click(page, `.role-card[data-role-id="${fixture.roleId}"]`)
  await page.waitFor(`Boolean(document.querySelector('#roles-detail .role-form'))`, 15_000)
  await sleep(250)
  await assertDetailScrolls(page, "#roles-detail", variant, "role-detail")
  await assertActionHit(page, "#roles-detail .role-btn-primary", `${variant.name} role save`)
  await click(page, "#roles-detail .role-btn-delete")
  await page.waitFor(`Boolean(document.querySelector('#roles-detail .role-confirm'))`, 5_000)
  await click(page, "#roles-detail .role-btn-quiet")
  await click(page, "#work-back")
  await sleep(200)
}

async function checkMachineDetail(page: PageContext, variant: Variant): Promise<void> {
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('#machines-list .machine-row[data-machine-id="${fixture.machineId}"]'))`, 15_000)
  await click(page, `#machines-list .machine-row[data-machine-id="${fixture.machineId}"] .machine-card-main`)
  await page.waitFor(`Boolean(document.querySelector('#machines-detail .machine-detail'))`, 15_000)
  const detailFacts = await page.evaluate<Record<string, any>>(`(() => {
    const detail = document.getElementById('machines-detail')
    const text = detail ? detail.innerText : ''
    return {
      sections: detail ? detail.querySelectorAll('.machine-detail-section').length : 0,
      hasConnection: text.includes('连接'),
      hasTags: text.includes('标签'),
      hasRoles: text.includes('关联角色'),
      hasAudit: text.includes('审计'),
      hasDirectoryCopy: text.includes('目录与权限') || text.includes('默认目录') || text.includes('roots'),
    }
  })()`)
  assert.equal(detailFacts.hasConnection, true, `${variant.name} machine detail shows connection`)
  assert.equal(detailFacts.hasTags, true, `${variant.name} machine detail shows tags`)
  assert.equal(detailFacts.hasRoles, true, `${variant.name} machine detail shows roles`)
  assert.equal(detailFacts.hasAudit, true, `${variant.name} machine detail shows audit`)
  assert.equal(detailFacts.hasDirectoryCopy, false, `${variant.name} machine detail keeps no directory copy`)
  assert.ok(detailFacts.sections >= 3, `${variant.name} machine detail keeps connection, roles and audit sections`)
  await click(page, ".machine-detail-edit")
  await page.waitFor(`Boolean(document.querySelector('.machine-edit-form'))`, 10_000)
  const editFacts = await page.evaluate<Record<string, any>>(`(() => {
    const form = document.querySelector('.machine-edit-form')
    const picks = form ? form.querySelectorAll('.machine-edit-name, .machine-edit-host, .machine-edit-port, .machine-edit-username, .machine-edit-tags') : []
    return {
      fields: picks.length,
      rootFields: form ? form.querySelectorAll('.machine-root-path, .machine-root-editor, .machine-edit-default-root, #machine-default-root').length : 0,
      text: form ? form.innerText : '',
    }
  })()`)
  assert.equal(editFacts.fields, 5, `${variant.name} machine edit keeps connection fields`)
  assert.equal(editFacts.rootFields, 0, `${variant.name} machine edit has no directory fields`)
  assert.equal(editFacts.text.includes('目录与权限') || editFacts.text.includes('默认目录'), false, `${variant.name} machine edit keeps no directory copy`)
  await sleep(250)
  await assertDetailScrolls(page, "#machines-detail", variant, "machine-detail")
  const bottom = await measure(page, "#machines-detail")
  assert.ok(bottom.lastSectionBottom !== null && bottom.lastSectionBottom <= (variant.viewport.mobile ? 844 : 900) + 1, `${variant.name} machine audit section is clipped`)
  await resetFocus(page, "#machines-detail")
  await assertActionHit(page, ".machine-detail-edit", `${variant.name} machine edit`)
  await click(page, "#work-back")
  await sleep(200)
}

async function checkCapabilityDetail(page: PageContext, variant: Variant): Promise<void> {
  await openWork(page, "capabilities")
  await page.waitFor(`Boolean(document.querySelector('.cap-card'))`, 15_000)
  await assertListScrolls(page, "#capabilities-panel", variant, "capabilities list")
  await click(page, ".cap-card")
  await page.waitFor(`Boolean(document.querySelector('#capabilities-detail .cap-form'))`, 15_000)
  await sleep(200)
  await assertDetailScrolls(page, "#capabilities-detail", variant, "capability-detail")
  await assertActionHit(page, "#capabilities-detail .cap-btn-primary", `${variant.name} capability save`)
  await click(page, "#work-back")
  await sleep(200)
}

async function checkTriggerDetail(page: PageContext, variant: Variant): Promise<void> {
  await openWork(page, "triggers")
  await page.waitFor(`Boolean(document.querySelector('#triggers-list .trig-card-main'))`, 15_000)
  await assertListScrolls(page, "#triggers-panel", variant, "triggers list")
  await click(page, "#triggers-list .trig-card-main")
  await page.waitFor(`Boolean(document.querySelector('#triggers-detail .trig-form'))`, 15_000)
  await sleep(200)
  await assertDetailScrolls(page, "#triggers-detail", variant, "trigger-detail")
  await assertActionHit(page, "#triggers-detail .trig-save", `${variant.name} trigger save`)
  await click(page, "#work-back")
  await sleep(200)
}

async function checkJobLogScroll(page: PageContext, variant: Variant): Promise<void> {
  await page.evaluate(`(() => { const log = document.getElementById('job-detail-log'); if (log) log.scrollTop = 0; return true })()`)
  await sleep(80)
  await gesture(page, "#job-detail-log", variant.viewport.mobile, 2)
  const log = await measure(page, "#job-detail-log")
  assert.ok(log && log.scroller, `${variant.name} job transcript has no scroll container`)
  assert.ok(log.scroller.scrollTop > 0, `${variant.name} job transcript gesture did not scroll`)
}

async function checkJobDetail(page: PageContext, variant: Variant): Promise<void> {
  await page.evaluate(`location.hash = '#/job/${fixture.jobId}'; true`)
  await page.waitFor(`Boolean(document.querySelector('#job-detail:not([hidden])'))`, 15_000)
  await sleep(350)
  const facts = await measure(page, "#job-detail")
  assert.ok(facts, `${variant.name} job detail missing`)
  assert.equal(facts.root.overflowY, "auto", `${variant.name} job detail uses the shared scrollable detail rule`)
  if (variant.viewport.mobile) await assertDetailScrolls(page, "#job-detail", variant, "job-detail")
  else assert.ok(facts.root.scrollHeight <= facts.root.clientHeight + 1, "desktop job detail keeps the transcript in its own log scroller")
  await checkJobLogScroll(page, variant)
}

async function checkFocusDetail(page: PageContext, variant: Variant): Promise<void> {
  await page.evaluate(`location.hash = '#/focus/${fixture.focusId}'; true`)
  await page.waitFor(`Boolean(document.querySelector('#focus-detail:not([hidden]) .focus-detail-title'))`, 15_000)
  await sleep(350)
  const facts = await measure(page, "#focus-detail")
  assert.ok(facts && facts.scroller, `${variant.name} focus detail should stay scrollable`)
  await gesture(page, "#focus-detail", variant.viewport.mobile)
  const after = await measure(page, "#focus-detail")
  assert.ok(after.scroller.scrollTop > 0, `${variant.name} focus detail gesture did not scroll`)
}

async function checkSettingsAndOverlays(page: PageContext, variant: Variant): Promise<void> {
  await openWork(page, "settings")
  await page.waitFor(`!document.querySelector('[data-work-page="settings"]').hidden && Boolean(document.getElementById('settings-panel'))`, 15_000)
  await sleep(250)
  const settingsFacts = await measure(page, "#settings-panel")
  assert.ok(settingsFacts, `${variant.name} settings missing`)
  if (settingsFacts.root.scrollHeight > settingsFacts.root.clientHeight + 1 || settingsFacts.scroller) {
    await gesture(page, "#settings-panel", variant.viewport.mobile)
    const after = await measure(page, "#settings-panel")
    assert.ok(after.scroller && after.scroller.scrollTop > 0, `${variant.name} settings did not scroll`)
  }
  await openWork(page, "roles")
  await page.waitFor(`Boolean(document.querySelector('.role-card'))`, 15_000)
  await click(page, "#roles-template-new")
  await page.waitFor(`Boolean(document.querySelector('.roles-templates'))`, 10_000)
  await sleep(150)
  await gesture(page, "#roles-templates", variant.viewport.mobile, 1)
  await click(page, ".role-templates-close")
  await sleep(120)
  await openWork(page, "machines")
  await page.waitFor(`Boolean(document.querySelector('#machines-add'))`, 15_000)
  await click(page, "#machines-add")
  await page.waitFor(`Boolean(document.querySelector('#machine-wizard-form'))`, 10_000)
  await sleep(200)
  const wizardFacts = await page.evaluate<Record<string, any>>(`(() => {
    const form = document.getElementById('machine-wizard-form')
    const host = document.getElementById('machines-wizard')
    return {
      stepTabs: form ? form.querySelectorAll('.machine-step-tab').length : 0,
      currentStep: form ? (form.querySelector('.machine-steps [aria-current="step"]')?.dataset.step || '') : '',
      rootFields: form ? form.querySelectorAll('.machine-root-path, .machine-root-editor, #machine-default-root').length : 0,
      text: host ? host.innerText : '',
    }
  })()`)
  assert.equal(wizardFacts.stepTabs, 3, `${variant.name} wizard has three steps`)
  assert.equal(wizardFacts.currentStep, "1", `${variant.name} wizard starts on connection`)
  assert.equal(wizardFacts.rootFields, 0, `${variant.name} wizard has no directory fields`)
  assert.equal(wizardFacts.text.includes('目录与权限') || wizardFacts.text.includes('默认目录'), false, `${variant.name} wizard keeps no directory copy`)
  const wizard = await measure(page, "#machines-wizard")
  assert.ok(wizard && wizard.root.scrollHeight >= wizard.root.clientHeight, `${variant.name} wizard missing`)
  await gesture(page, "#machines-wizard", variant.viewport.mobile, 1)
  await assertActionHit(page, "#machines-wizard .machine-wizard-actions .machine-btn", `${variant.name} wizard cancel`)
  await click(page, "#machines-wizard .machine-wizard-actions .machine-btn")
  await sleep(150)
  await assertNoUselessScroll(page, "#machines-detail", `${variant.name} closed machine detail`)
}

async function runVariant(variant: Variant): Promise<void> {
  const page = await openPage(fixture.devtools, fixture.origin + "/", variant.viewport, variant.scheme)
  try {
    await checkRoleDetail(page, variant)
    await checkMachineDetail(page, variant)
    await checkCapabilityDetail(page, variant)
    await checkTriggerDetail(page, variant)
    await checkJobDetail(page, variant)
    await checkFocusDetail(page, variant)
    await checkSettingsAndOverlays(page, variant)
  } finally {
    await page.close()
  }
}

test("role, machine and every long work page scroll to the bottom on phone and desktop in light and dark", { timeout: 180_000 }, async () => {
  for (const variant of VARIANTS) await runVariant(variant)
})
