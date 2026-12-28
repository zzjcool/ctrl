import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { closeChrome, connect, consoleErrors, freePort, openPage, sleep, spawnChrome, waitForSocket, type Devtools, type PageContext, type Viewport } from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const ROLE_NAME = "MQTT 专家 · 跨区域限流与故障隔离专项"
const TOTAL = 34
const DEFAULT_VISIBLE = 3
const LONG_TITLE = "rocketmq-mqtt Hazelcast 限流性能与故障隔离 —— 实测正常链路、限流兜底、故障注入与长标题独占整行验证"
const LONG_SUMMARY = "已定位 rsproxy 非仓库配置而由 CI 环境注入；在仓库构建脚本强制 rustup 走腾讯镜像并新增 cargo 腾讯 sparse 源配置，冷启动/模拟 CI 注入 rsproxy 验证 0 次 rsproxy、全部从腾讯下载，测试与打包通过并快进推送。"
const LAST_TITLE = "最后一条 Focus — 展开后仍可访问"
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }

interface Copy {
  config: string
  machine: string
  recent: string
  count: string
  showAll: string
  collapse: string
  states: string[]
}

const COPY: Record<"zh-CN" | "en-US", Copy> = {
  "zh-CN": { config: "角色配置", machine: "工作机器", recent: "最近执行的 Focus", count: "共 34 个", showAll: "查看全部（共 34 个）", collapse: "收起", states: ["已完成", "在跑", "已放弃"] },
  "en-US": { config: "Role configuration", machine: "Working machine", recent: "Recent Focus runs", count: "34 total", showAll: "Show all (34 total)", collapse: "Collapse", states: ["Done", "Running", "Dropped"] },
}

async function setServerSetting(baseUrl: string, values: Record<string, string>): Promise<void> {
  const response = await fetch(new URL("/api/v1/settings", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values }),
  })
  assert.equal(response.ok, true, `save ${JSON.stringify(values)}: HTTP ${response.status}`)
}

async function createRole(baseUrl: string, workspace: string): Promise<string> {
  const response = await fetch(new URL("/api/v1/roles", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: ROLE_NAME, description: "E2E role detail layout", workdir: workspace, systemPrompt: "你是 MQTT 专家，负责跨区域限流与故障隔离。" }),
  })
  const text = await response.text()
  assert.equal(response.status, 201, `create role: ${text}`)
  const body = JSON.parse(text) as { id?: string }
  assert.ok(typeof body.id === "string" && body.id !== "", "role id missing")
  return body.id
}

function seedFocuses(db: Parameters<typeof createActorFocus>[0], root: string, workspace: string, roleId: string): void {
  const base = Date.UTC(2026, 11, 27, 12, 0, 0)
  for (let index = 0; index < TOTAL; index += 1) {
    const id = `foc-role-detail-${String(index).padStart(2, "0")}`
    const now = new Date(base - index * 3_600_000).toISOString()
    const title = index === 0 ? LONG_TITLE : index === TOTAL - 1 ? LAST_TITLE : `Focus 历史记录 ${index + 1} — ${"长标题验证".repeat(index % 5 + 1)}`
    const summary = index === 0 ? LONG_SUMMARY : `已完成第 ${index + 1} 条 Focus 的交付摘要，包含验证结果与证据记录。`
    createActorFocus(db, { id, title, goal: title, cwd: workspace, sessionDir: path.join(root, "focus", id), roleId, roleName: ROLE_NAME, now })
    updateActorFocusStatus(db, id, "running")
    if (index % 3 === 1) continue
    if (index % 3 === 0) updateActorFocusState(db, id, "done", { now, deliverable: summary })
    else updateActorFocusState(db, id, "dropped", { now, reason: summary })
  }
}

async function openRolePage(
  devtools: Devtools,
  baseUrl: string,
  roleId: string,
  viewport: Viewport,
  theme: "light" | "dark",
  locale: "zh-CN" | "en-US",
): Promise<PageContext> {
  await setServerSetting(baseUrl, { theme, language: locale })
  const page = await openPage(devtools, `${baseUrl}#/roles/${roleId}`, viewport, theme)
  await page.evaluate(`(() => {
    localStorage.setItem("ctrl-theme", ${JSON.stringify(theme)});
    localStorage.setItem("ctrl-locale", ${JSON.stringify(locale)});
    location.reload();
    return true
  })()`)
  await page.waitFor(
    `Boolean(document.getElementById("timeline") && !document.getElementById("timeline").classList.contains("is-booting")) && document.documentElement.lang === ${JSON.stringify(locale)} && document.documentElement.getAttribute("data-theme") === ${JSON.stringify(theme)}`,
    25_000,
  )
  await page.waitFor(
    `document.getElementById('roles-detail') && !document.getElementById('roles-detail').hidden && Boolean(document.querySelector('#roles-detail .role-config')) && Boolean(document.querySelector('#roles-detail .role-recent')) && document.querySelectorAll('#roles-detail .role-recent-skeleton').length === 0 && document.querySelectorAll('#roles-detail .role-focus-link').length === 3`,
    25_000,
  )
  await page.evaluate(`(() => { const d = document.getElementById('roles-detail'); d.scrollTop = 0; return true })()`)
  await sleep(250)
  return page
}

async function orderFacts(page: PageContext): Promise<any> {
  return page.evaluate(`(() => {
    const detail = document.getElementById('roles-detail')
    const body = detail.querySelector('.role-form-body')
    const config = body.querySelector('.role-config')
    const recent = body.querySelector('.role-recent')
    const children = [...body.children]
    const configBox = config.getBoundingClientRect()
    const recentBox = recent.getBoundingClientRect()
    const detailBox = detail.getBoundingClientRect()
    const title = config.querySelector('.role-config-title')
    const titleBox = title.getBoundingClientRect()
    return {
      children: children.map((node) => node.className),
      configIndex: children.indexOf(config),
      recentIndex: children.indexOf(recent),
      configBeforeRecent: Boolean(config.compareDocumentPosition(recent) & Node.DOCUMENT_POSITION_FOLLOWING),
      configTitle: title.textContent.trim(),
      headings: [...config.querySelectorAll('h3')].map((node) => node.textContent.trim()),
      hasName: Boolean(config.querySelector('input[name="name"]')),
      hasDescription: Boolean(config.querySelector('input[name="description"]')),
      hasWorkdir: Boolean(config.querySelector('input[name="workdir"]')),
      hasPrompt: Boolean(config.querySelector('textarea[name="systemPrompt"]')),
      groups: config.querySelectorAll('.role-group').length,
      policies: config.querySelectorAll('.role-policy-section').length,
      policyTitles: [...config.querySelectorAll('.role-policy-section h3')].map((node) => node.textContent.trim()),
      legacyPolicyControls: config.querySelectorAll('.role-tool-check,.role-tool-approval,.role-policy-mode,.role-policy-tags-input,.role-machine-default,.role-policy-summary,.role-policy-json').length,
      hasToolsCopy: /工具与权限|Tools & permissions/.test(config.innerText),
      recentInputs: recent.querySelectorAll('input,textarea,select').length,
      configTop: configBox.top,
      configBottom: configBox.bottom,
      recentTop: recentBox.top,
      detailTop: detailBox.top,
      detailBottom: detailBox.bottom,
      titleTop: titleBox.top,
      scrollTop: detail.scrollTop,
      scrollHeight: detail.scrollHeight,
      clientHeight: detail.clientHeight,
      workName: document.getElementById('work-name')?.textContent?.trim() || '',
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      detailOverflow: detail.scrollWidth - detail.clientWidth,
    }
  })()`)
}

function recentOverflowFacts(page: PageContext): Promise<any> {
  return page.evaluate(`(() => {
    const recent = document.querySelector('#roles-detail .role-recent')
    const cards = [...recent.querySelectorAll('.role-focus-link')]
    const cardsOverflow = cards.filter((card) => card.scrollWidth > card.clientWidth + 1).length
    const titleOverflow = cards.filter((card) => {
      const title = card.querySelector('.role-focus-title')
      const link = card.getBoundingClientRect(), t = title.getBoundingClientRect()
      return t.right > link.right + 0.5 || t.left < link.left - 0.5
    }).length
    const wide = [...recent.querySelectorAll('*')].filter((node) => {
      const r = node.getBoundingClientRect(), d = recent.getBoundingClientRect()
      return r.right > d.right + 0.5 || node.scrollWidth > node.clientWidth + 0.5
    }).slice(0, 8).map((node) => node.tagName + '.' + String(node.className) + ':' + Math.round(node.getBoundingClientRect().left) + '-' + Math.round(node.getBoundingClientRect().right) + '/' + node.clientWidth + '+' + (node.scrollWidth - node.clientWidth))
    return { cardsOverflow, titleOverflow, wide }
  })()`)
}

async function listFacts(page: PageContext): Promise<any> {
  const base = await page.evaluate<any>(`(() => {
    const detail = document.getElementById('roles-detail'), recent = detail.querySelector('.role-recent')
    const cards = [...recent.querySelectorAll('.role-focus-link')], toggle = recent.querySelector('.role-recent-toggle')
    const first = cards[0], last = cards[cards.length - 1]
    const box = (node) => {
      if (!node) return null
      const r = node.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    const firstTitle = first?.querySelector('.role-focus-title'), firstSummary = first?.querySelector('.role-focus-summary')
    const firstState = first?.querySelector('.role-focus-state')
    const firstMeta = first?.querySelector('.role-focus-meta')
    const firstTime = first?.querySelector('.role-focus-time')
    const toggleBox = box(toggle), recentBox = box(recent)
    const ids = cards.map((card) => card.getAttribute('href')), list = recent.querySelector('.role-focus-list')
    return {
      cards: cards.length,
      uniqueHrefs: new Set(ids).size,
      hrefs: ids,
      titles: cards.map((card) => card.querySelector('.role-focus-title')?.textContent?.trim() || ''),
      stateWords: cards.map((card) => card.querySelector('.role-focus-state')?.textContent?.trim() || ''),
      stateInsideMeta: cards.every((card) => {
        const state = card.querySelector('.role-focus-state'), meta = card.querySelector('.role-focus-meta')
        return Boolean(state && meta && meta.contains(state))
      }),
      stateCountPerCard: cards.map((card) => card.querySelectorAll('.role-focus-state').length),
      roleTags: recent.querySelectorAll('.focus-role').length,
      unreadFlags: recent.querySelectorAll('.focus-unread-flag').length,
      idNodes: recent.querySelectorAll('.role-focus-id').length,
      workerRows: recent.querySelectorAll('.focus-workers,.focus-worker-row').length,
      answered: recent.querySelectorAll('.focus-card-answered').length,
      summaries: recent.querySelectorAll('.role-focus-summary').length,
      cardHeight: first ? first.getBoundingClientRect().height : 0,
      cardWidth: first ? first.getBoundingClientRect().width : 0,
      card: box(first),
      lastCard: box(last),
      title: box(firstTitle),
      titleText: firstTitle?.textContent?.trim() || '',
      titleClamp: firstTitle ? String(getComputedStyle(firstTitle).webkitLineClamp || getComputedStyle(firstTitle).getPropertyValue('-webkit-line-clamp') || '') : '',
      summaryClamp: firstSummary ? String(getComputedStyle(firstSummary).webkitLineClamp || getComputedStyle(firstSummary).getPropertyValue('-webkit-line-clamp') || '') : '',
      state: box(firstState),
      stateText: firstState?.textContent?.trim() || '',
      time: box(firstTime),
      timeText: firstTime?.textContent?.trim() || '',
      meta: box(firstMeta),
      metaChildren: firstMeta ? firstMeta.children.length : 0,
      titleFillsRow: Boolean(first && firstTitle) && Math.abs(firstTitle.getBoundingClientRect().width - (first.clientWidth - 32)) <= 1,
      countText: recent.querySelector('.role-recent-count')?.textContent?.trim() || '',
      recentTitle: recent.querySelector('.role-recent-title')?.textContent?.trim() || '',
      recentHeight: recentBox?.height || 0,
      recentBox,
      toggle: toggle ? {
        tag: toggle.tagName,
        type: toggle.type,
        text: toggle.textContent.trim(),
        expanded: toggle.getAttribute('aria-expanded'),
        controls: toggle.getAttribute('aria-controls'),
        busy: toggle.getAttribute('aria-busy'),
        disabled: toggle.disabled,
        box: toggleBox,
      } : null,
      listId: list?.id || '',
      listIdExists: Boolean(list && list.id && recent.querySelector('#' + CSS.escape(list.id))),
      activeIsToggle: Boolean(toggle && document.activeElement === toggle),
      toggleCount: recent.querySelectorAll('.role-recent-toggle').length,
      recentText: recent.innerText || '',
      detailOverflow: detail.scrollWidth - detail.clientWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      detailScrollTop: detail.scrollTop,
      detailScrollHeight: detail.scrollHeight,
      detailClientHeight: detail.clientHeight,
    }
  })()`)
  const overflow = await recentOverflowFacts(page)
  return { ...base, ...overflow }
}

function assertOrder(facts: any, copy: Copy, label: string): void {
  assert.deepEqual(facts.children, ["role-config", "role-recent"], `${label}: form body has config then recent`)
  assert.equal(facts.configIndex, 0, `${label}: config is first`)
  assert.equal(facts.recentIndex, 1, `${label}: recent focus follows config`)
  assert.equal(facts.configBeforeRecent, true, `${label}: config precedes recent in DOM`)
  assert.equal(facts.configTitle, copy.config, `${label}: config heading`)
  assert.equal(facts.headings[0], copy.config, `${label}: config heading leads the config section`)
  assert.equal(facts.headings.includes(copy.config), true, `${label}: config section names itself`)
  assert.equal(facts.hasName && facts.hasDescription && facts.hasWorkdir && facts.hasPrompt, true, `${label}: all main config fields stay visible`)
  assert.equal(facts.groups, 3, `${label}: capability groups stay visible`)
  assert.equal(facts.policies, 1, `${label}: working machine section stays visible`)
  assert.deepEqual(facts.policyTitles, [copy.machine], `${label}: working machine heading`)
  assert.equal(facts.legacyPolicyControls, 0, `${label}: retired policy controls stay gone`)
  assert.equal(facts.hasToolsCopy, false, `${label}: retired tools copy stays gone`)
  assert.equal(facts.recentInputs, 0, `${label}: recent section holds no config inputs`)
  assert.ok(facts.configTop < facts.recentTop, `${label}: config sits visually above recent focus`)
  assert.ok(facts.configBottom <= facts.recentTop + 0.5, `${label}: config and recent never overlap`)
  assert.ok(facts.titleTop >= facts.detailTop - 1 && facts.titleTop < facts.detailBottom, `${label}: initial viewport starts inside config`)
  assert.equal(facts.workName, ROLE_NAME, `${label}: long role name stays intact`)
  assert.equal(facts.scrollTop, 0, `${label}: role detail opens at the top`)
  assert.ok(facts.scrollHeight > facts.clientHeight, `${label}: role detail still scrolls`)
  assert.equal(facts.docOverflow, 0, `${label}: document has no horizontal overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label}: body has no horizontal overflow`)
  assert.equal(facts.detailOverflow, 0, `${label}: detail has no horizontal overflow`)
}

function assertDefaultList(facts: any, copy: Copy, label: string, mobile: boolean): void {
  assert.equal(facts.cards, DEFAULT_VISIBLE, `${label}: only ${DEFAULT_VISIBLE} recent focuses show by default`)
  assert.equal(facts.countText, copy.count, `${label}: header shows total count`)
  assert.equal(facts.recentTitle, copy.recent, `${label}: recent heading`)
  assert.equal(facts.toggle?.tag, "BUTTON", `${label}: show all is a button`)
  assert.equal(facts.toggle?.type, "button", `${label}: show all button type`)
  assert.equal(facts.toggle?.text, copy.showAll, `${label}: show all names total`)
  assert.equal(facts.toggle?.expanded, "false", `${label}: show all starts collapsed`)
  assert.equal(facts.toggle?.controls, facts.listId, `${label}: show all controls the list`)
  assert.equal(facts.toggle?.disabled, false, `${label}: show all stays focusable`)
  assert.equal(facts.listIdExists, true, `${label}: controlled list exists`)
  assert.equal(facts.toggleCount, 1, `${label}: one collapse control`)
  assert.ok(facts.toggle && facts.toggle.box.height >= (mobile ? 43.5 : 39.5), `${label}: show all keeps a tap target`)
  assert.deepEqual(facts.stateWords, copy.states, `${label}: first three states render in order`)
  assert.equal(facts.stateInsideMeta, true, `${label}: state chip sits in the bottom meta row`)
  assert.equal(facts.stateCountPerCard.every((count: number) => count === 1), true, `${label}: one state chip per card`)
  assert.equal(facts.roleTags, 0, `${label}: role is not repeated on the role page`)
  assert.equal(facts.unreadFlags, 0, `${label}: no duplicate unread flag`)
  assert.equal(facts.idNodes, 0, `${label}: compact card omits long ids`)
  assert.equal(facts.workerRows, 0, `${label}: no workers expand by default`)
  assert.equal(facts.answered, 0, `${label}: no answered details expand by default`)
  assert.ok(facts.summaries >= 1 && facts.summaries <= DEFAULT_VISIBLE, `${label}: summaries stay single-line`)
  assert.equal(facts.titleClamp, "1", `${label}: title stays on one line`)
  assert.equal(facts.summaryClamp, "1", `${label}: summary stays on one line`)
  assert.equal(facts.titleFillsRow, true, `${label}: title spans the whole card row`)
  assert.equal(facts.metaChildren, 2, `${label}: meta row holds state and time only`)
  assert.ok(facts.state && facts.title && facts.state.top >= facts.title.bottom - 1, `${label}: state drops below the title`)
  assert.ok(facts.state && facts.card && facts.state.left >= facts.card.left + 15.5, `${label}: state aligns to the card left inset`)
  assert.ok(facts.time && facts.state && Math.abs((facts.time.top + facts.time.bottom) / 2 - (facts.state.top + facts.state.bottom) / 2) <= 3, `${label}: time shares the state meta row`)
  assert.ok(facts.cardHeight <= 140, `${label}: compact focus card stays short at ${facts.cardHeight.toFixed(1)}px`)
  assert.ok(facts.recentHeight <= (mobile ? 600 : 560), `${label}: recent section stays compact at ${facts.recentHeight.toFixed(1)}px`)
  assert.equal(facts.cardsOverflow, 0, `${label}: cards never overflow horizontally`)
  assert.equal(facts.titleOverflow, 0, `${label}: titles stay inside cards`)
  assert.deepEqual(facts.wide, [], `${label}: recent descendants never overflow`)
  assert.equal(facts.docOverflow, 0, `${label}: document has no horizontal overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label}: body has no horizontal overflow`)
  assert.equal(facts.detailOverflow, 0, `${label}: detail has no horizontal overflow`)
}

function assertExpandedList(facts: any, copy: Copy, label: string, mobile: boolean): void {
  assert.equal(facts.cards, TOTAL, `${label}: all ${TOTAL} focuses are reachable`)
  assert.equal(facts.uniqueHrefs, TOTAL, `${label}: every expanded focus is distinct`)
  assert.equal(facts.titles.includes(LAST_TITLE), true, `${label}: last focus is present`)
  assert.equal(facts.toggle?.text, copy.collapse, `${label}: collapse label`)
  assert.equal(facts.toggle?.expanded, "true", `${label}: aria-expanded true`)
  assert.equal(facts.toggle?.controls, facts.listId, `${label}: collapse still controls the list`)
  assert.equal(facts.activeIsToggle, true, `${label}: focus stays on the toggle`)
  assert.ok(facts.toggle && facts.toggle.box.height >= (mobile ? 43.5 : 39.5), `${label}: collapse keeps a tap target`)
  assert.equal(facts.stateInsideMeta, true, `${label}: expanded rows keep state in meta`)
  assert.equal(facts.roleTags, 0, `${label}: expanded rows do not repeat role`)
  assert.equal(facts.unreadFlags, 0, `${label}: expanded rows keep unread deduped`)
  assert.equal(facts.workerRows, 0, `${label}: expanded rows keep workers out`)
  assert.equal(facts.answered, 0, `${label}: expanded rows keep answered details out`)
  assert.equal(facts.cardsOverflow, 0, `${label}: expanded cards never overflow`)
  assert.equal(facts.titleOverflow, 0, `${label}: expanded titles stay inside cards`)
  assert.deepEqual(facts.wide, [], `${label}: expanded descendants never overflow`)
  assert.equal(facts.docOverflow, 0, `${label}: expanded document has no horizontal overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label}: expanded body has no horizontal overflow`)
  assert.equal(facts.detailOverflow, 0, `${label}: expanded detail has no horizontal overflow`)
  assert.ok(facts.detailScrollHeight > facts.detailClientHeight, `${label}: expanded detail remains scrollable`)
}

async function pressKey(page: PageContext, key: string, code: string, keyCode: number): Promise<void> {
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
  const down = key === "Enter" || key === " " ? { ...base, type: "keyDown", text: key === "Enter" ? "\r" : " " } : { ...base, type: "keyDown" }
  await page.devtools.send("Input.dispatchKeyEvent", down, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, page.sessionId)
  await sleep(200)
}

async function verifyVariant(devtools: Devtools, baseUrl: string, roleId: string, viewport: Viewport, theme: "light" | "dark", locale: "zh-CN" | "en-US"): Promise<void> {
  const copy = COPY[locale]
  const label = `${viewport.width}px ${theme} ${locale}`
  const from = devtools.events.length
  const page = await openRolePage(devtools, baseUrl, roleId, viewport, theme, locale)
  try {
    const order = await orderFacts(page)
    assertOrder(order, copy, label)
    await page.waitFor(`Boolean(document.querySelector('#roles-detail .role-recent-toggle'))`, 10_000)
    const collapsed = await listFacts(page)
    assertDefaultList(collapsed, copy, label, viewport.mobile)
    await page.evaluate(`(() => { document.querySelector('#roles-detail .role-recent-toggle').focus(); return true })()`)
    await pressKey(page, "Enter", "Enter", 13)
    await page.waitFor(`document.querySelectorAll('#roles-detail .role-focus-link').length === ${TOTAL} && document.querySelector('#roles-detail .role-recent-toggle')?.getAttribute('aria-expanded') === 'true'`, 25_000)
    const expanded = await listFacts(page)
    assertExpandedList(expanded, copy, label, viewport.mobile)
    await page.evaluate(`(() => { const links = document.querySelectorAll('#roles-detail .role-focus-link'); links[links.length - 1].scrollIntoView({ block: 'center' }); return true })()`)
    await sleep(250)
    const scrolled = await page.evaluate<any>(`(() => {
      const detail = document.getElementById('roles-detail')
      const links = [...detail.querySelectorAll('.role-focus-link')]
      const last = links[links.length - 1]
      const r = last.getBoundingClientRect(), d = detail.getBoundingClientRect()
      return { scrollTop: detail.scrollTop, visible: r.top >= d.top - 1 && r.bottom <= d.bottom + 1, docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, bodyOverflow: document.body.scrollWidth - document.body.clientWidth }
    })()`)
    assert.ok(scrolled.scrollTop > 0, `${label}: expanded list scrolls to the last focus`)
    assert.equal(scrolled.visible, true, `${label}: last focus becomes visible after scrolling`)
    assert.equal(scrolled.docOverflow, 0, `${label}: scrolled document has no horizontal overflow`)
    assert.equal(scrolled.bodyOverflow, 0, `${label}: scrolled body has no horizontal overflow`)
    await pressKey(page, " ", "Space", 32)
    await page.waitFor(`document.querySelectorAll('#roles-detail .role-focus-link').length === ${DEFAULT_VISIBLE} && document.querySelector('#roles-detail .role-recent-toggle')?.getAttribute('aria-expanded') === 'false'`, 15_000)
    const folded = await listFacts(page)
    assertDefaultList(folded, copy, label, viewport.mobile)
    assert.ok(folded.hrefs[0].includes('foc-role-detail-00'), `${label}: first focus href points to focus detail`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label}: console has no errors`)
    if (theme === "light" && locale === "zh-CN") {
      await page.evaluate(`(() => { document.querySelector('#roles-detail .role-focus-link').click(); return true })()`)
      await page.waitFor(`!document.getElementById('focus-detail').hidden || location.hash.includes('foc-role-detail-00')`, 15_000)
      assert.equal(await page.evaluate<boolean>(`location.hash.includes('foc-role-detail-00') || !document.getElementById('focus-detail').hidden`), true, `${label}: focus link still opens detail`)
    }
  } finally {
    await page.close()
  }
}

test("role detail puts configuration before a compact recent Focus list with keyboard show all and collapse", { timeout: 240_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-role-detail-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-role-detail-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-role-detail-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let devtools: Devtools | null = null
  try {
    running = await startServer({ root, agent: "role-detail-layout-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const baseUrl = `http://127.0.0.1:${running.port}/`
    const roleId = await createRole(baseUrl, workspace)
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seedFocuses(db, root, workspace, roleId)
    devtools = await connect(await waitForSocket(port))
    const variants: Array<[Viewport, "light" | "dark", "zh-CN" | "en-US"]> = [
      [MOBILE, "light", "zh-CN"],
      [MOBILE, "dark", "zh-CN"],
      [MOBILE, "light", "en-US"],
      [MOBILE, "dark", "en-US"],
      [DESKTOP, "light", "zh-CN"],
      [DESKTOP, "dark", "zh-CN"],
      [DESKTOP, "light", "en-US"],
      [DESKTOP, "dark", "en-US"],
    ]
    for (const [viewport, theme, locale] of variants) await verifyVariant(devtools, baseUrl, roleId, viewport, theme, locale)
  } finally {
    try { devtools?.close() } catch {}
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
