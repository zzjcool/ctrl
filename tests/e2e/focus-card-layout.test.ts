import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { markFocusDelivered } from "../../src/memory/focus-delivery.ts"
import { transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import { createQuestion } from "../../src/memory/questions.ts"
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

const UNREAD_ID = "foc-layout-unread"
const LONG_ROLE_ID = "foc-layout-long-role"
const DOING_ID = "foc-layout-doing"
const DONE_ID = "foc-layout-done"
const FAILED_ID = "foc-layout-failed"
const WAIT_ID = "foc-layout-wait"
const LONG_ROLE = "超长角色名称-跨区域限流与故障隔离专项专家 MQTT Performance Isolation Specialist"
const LONG_TITLE = "rocketmq-mqtt Hazelcast 限流性能与故障隔离 —— 实测正常链路、限流兜底与长标题独占整行验证"
const UNREAD_NOTE = "已核对限流与故障隔离，交付说明与验证记录在详情中。"
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }

interface Expected {
  unread: string
  unreadWord: RegExp
  doing: string
  wait: string
  done: string
  failed: string
  chat: string
  gotIt: string
  viewChat: string
  details: string
}

const TEXT: Record<"zh-CN" | "en-US", Expected> = {
  "zh-CN": {
    unread: "刚交付 · 未读",
    unreadWord: /未读|Unread/gu,
    doing: "在跑",
    wait: "等你处理",
    done: "已完成",
    failed: "已失败",
    chat: "对话",
    gotIt: "知道了",
    viewChat: "看对话",
    details: "详情",
  },
  "en-US": {
    unread: "Just delivered · Unread",
    unreadWord: /未读|Unread/gu,
    doing: "Running",
    wait: "Waiting for you",
    done: "Done",
    failed: "Failed",
    chat: "Chat",
    gotIt: "Got it",
    viewChat: "View chat",
    details: "Details",
  },
}

function seed(db: Parameters<typeof upsertFocus>[0], root: string, workspace: string): void {
  const base = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id,
    title,
    goal: `${title} 的目标说明`,
    cwd: workspace,
    sessionDir: path.join(root, "focus", id),
    now: "2026-12-27T10:00:00.000Z",
    ...extra,
  })
  createActorFocus(db, base(UNREAD_ID, LONG_TITLE, {
    stages: ["定位", "修复", "验收"],
    stageCurrent: "验收",
    roleId: "role-mqtt",
    roleName: "MQTT 专家",
  }))
  updateActorFocusStatus(db, UNREAD_ID, "running")
  updateActorFocusState(db, UNREAD_ID, "done", { now: "2026-12-27T11:28:49.000Z", deliverable: "交付产物" })
  markFocusDelivered(db, { focusId: UNREAD_ID, deliveredAt: "2026-12-27T11:28:49.000Z", noticeSeq: 101, noticeSummary: UNREAD_NOTE })
  createActorFocus(db, base(LONG_ROLE_ID, "长角色名卡片标题必须保持独立一行", {
    stages: ["定位", "修复"],
    stageCurrent: "修复",
    roleId: "role-long",
    roleName: LONG_ROLE,
  }))
  updateActorFocusStatus(db, LONG_ROLE_ID, "running")
  updateActorFocusState(db, LONG_ROLE_ID, "done", { now: "2026-12-27T11:20:00.000Z", deliverable: "长角色交付" })
  markFocusDelivered(db, { focusId: LONG_ROLE_ID, deliveredAt: "2026-12-27T11:20:00.000Z", noticeSeq: 102, noticeSummary: "长角色名也收进底部左下的同一行元信息。" })
  createActorFocus(db, base(DOING_ID, "进行中卡片标题独立占满整行", {
    stages: ["调研", "实现", "验证", "回报"],
    stageCurrent: "验证",
    roleId: "role-ctrl",
    roleName: "CTRL 专家",
  }))
  updateActorFocusStatus(db, DOING_ID, "running")
  createActorFocus(db, base(DONE_ID, "已读交付卡片标题", { roleId: "role-mqtt", roleName: "MQTT 专家" }))
  updateActorFocusStatus(db, DONE_ID, "running")
  updateActorFocusState(db, DONE_ID, "done", { now: "2026-12-26T09:00:00.000Z", deliverable: "已读交付" })
  const waitNow = new Date("2026-12-26T07:00:00.000Z")
  const question = createQuestion(db, { text: "是否继续发布到生产？", focusId: WAIT_ID, options: ["发布", "暂停"] })
  upsertFocus(db, { id: WAIT_ID, title: "等待用户确认卡片标题", text: "等待用户确认", state: "open", accept: "确认", now: waitNow })
  transitionFocus(db, {
    id: WAIT_ID,
    state: "blocked",
    blockedBy: [{ kind: "user", id: question.id, note: "等待确认" }],
    system: true,
    systemKind: "internal-migration",
    systemReason: "e2e seed",
    now: waitNow,
  })
}

async function setServerSetting(baseUrl: string, values: Record<string, string>): Promise<void> {
  const response = await fetch(new URL("/api/v1/settings", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values }),
  })
  assert.equal(response.ok, true, `save ${JSON.stringify(values)}: HTTP ${response.status}`)
}

async function openConfigured(
  devtools: Devtools,
  url: string,
  viewport: Viewport,
  theme: "light" | "dark",
  locale: "zh-CN" | "en-US",
): Promise<PageContext> {
  await setServerSetting(url, { theme, language: locale })
  const page = await openPage(devtools, url, viewport, theme)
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
  return page
}

async function openFocusPanel(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { location.hash = '#/focus'; return true })()`)
  await page.waitFor(
    `!document.getElementById('focus-panel').hidden && Boolean(document.querySelector('#focus-unread .focus-item[data-focus-id="${UNREAD_ID}"]')) && Boolean(document.querySelector('#focus-run .focus-item[data-focus-id="${DOING_ID}"]')) && Boolean(document.querySelector('#focus-wait .focus-item[data-focus-id="${WAIT_ID}"]'))`,
    20_000,
  )
  await page.evaluate(`(() => { document.getElementById('focus-done-toggle').click(); return true })()`)
  await page.waitFor(`Boolean(document.querySelector('#focus-done-list .focus-item[data-focus-id="${DONE_ID}"]'))`, 15_000)
  await page.evaluate(`(async () => {
    const store = await import('/store.js')
    const focus = await import('/focus.js')
    const read = await import('/focus-read.js')
    const parsed = read.readFocus({ items: [{ id: ${JSON.stringify(FAILED_ID)}, title: "失败卡片标题", text: "失败状态卡片", state: "failed", updatedAt: "2026-12-26T08:00:00.000Z", unread: false }] })
    const failed = Array.isArray(parsed) ? parsed[0] : null
    const kept = (Array.isArray(store.state.focusDoneItems) ? store.state.focusDoneItems : []).filter((item) => item.id !== ${JSON.stringify(FAILED_ID)})
    store.state.focusDoneItems = failed === null ? kept : [...kept, failed]
    store.state.focusDoneOpen = true
    store.state.focusDoneLoaded = true
    store.state.focusDoneTotal = store.state.focusDoneItems.length
    focus.renderFocus()
    return true
  })()`)
  await page.waitFor(`Boolean(document.querySelector('#focus-done-list .focus-item[data-focus-id="${FAILED_ID}"]'))`, 15_000)
  await sleep(200)
}

interface CardFacts {
  id: string
  cardWidth: number
  cardHeight: number
  cardOverflow: number
  headOverflow: number
  tagsOverflow: number
  headTagChildren: number
  headOnlyTitle: boolean
  headWidth: number
  titleWidth: number
  titleClamp: string
  titleTagsOverlap: number
  tagsBeforeBand: boolean
  tagsGapToBand: number
  tagsLeftDelta: number
  tagsInsideCard: boolean
  tagOverlapArea: number
  tagsText: string
  roleText: string
  roleTruncated: boolean
  roleInsideCard: boolean
  stateText: string
  stateInsideTags: boolean
  stateTabIndex: number
  stateRole: string
  stateAria: string
  cardTabIndex: number
  titleTabIndex: number
  unreadFlags: number
  unreadOccurrences: number
  actions: Array<{ text: string; width: number; height: number; inside: boolean }>
  wide: string[]
  href: string
  docOverflow: number
  bodyOverflow: number
}

function readCardFacts(page: PageContext, id: string): Promise<CardFacts> {
  return page.evaluate<CardFacts>(`(() => {
    const card = document.querySelector('#focus-panel .focus-item[data-focus-id="${id}"]')
    if (!card) throw new Error('missing card ${id}')
    const rect = (node) => node.getBoundingClientRect()
    const cardBox = rect(card), head = card.querySelector('.focus-head'), headBox = rect(head), title = card.querySelector('.focus-title'), titleBox = rect(title)
    const tags = card.querySelector('.focus-head-tags'), tagsBox = rect(tags), band = card.querySelector('.focus-band'), bandBox = rect(band)
    const role = card.querySelector('.focus-role'), state = card.querySelector('.focus-state'), stateBox = rect(state)
    const childBoxes = Array.from(tags.children).map((node) => rect(node))
    let tagOverlapArea = 0
    for (let left = 0; left < childBoxes.length; left += 1) {
      for (let right = left + 1; right < childBoxes.length; right += 1) {
        const a = childBoxes[left], b = childBoxes[right]
        const overlapW = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
        const overlapH = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
        tagOverlapArea += overlapW * overlapH
      }
    }
    const headTagChildren = head.querySelectorAll('.focus-head-tags, .focus-role, .focus-state').length
    const actions = Array.from(card.querySelectorAll('.focus-actions > *')).map((node) => {
      const box = rect(node)
      return { text: node.textContent.trim(), width: box.width, height: box.height, inside: box.left >= cardBox.left - 0.5 && box.right <= cardBox.right + 0.5 && box.top >= cardBox.top - 0.5 && box.bottom <= cardBox.bottom + 0.5 }
    })
    const wide = Array.from(card.querySelectorAll('*')).filter((node) => {
      const box = rect(node)
      return box.right > cardBox.right + 0.5 || node.scrollWidth > node.clientWidth + 0.5
    }).slice(0, 12).map((node) => node.tagName + '.' + String(node.className) + ':' + Math.round(rect(node).left) + '-' + Math.round(rect(node).right) + '/' + node.clientWidth + '+' + (node.scrollWidth - node.clientWidth))
    const link = card.querySelector('.focus-agent-link')
    const style = getComputedStyle(title)
    const visibleText = card.innerText || card.textContent || ''
    return {
      id: "${id}",
      cardWidth: cardBox.width,
      cardHeight: cardBox.height,
      cardOverflow: card.scrollWidth - card.clientWidth,
      headOverflow: head.scrollWidth - head.clientWidth,
      tagsOverflow: tags.scrollWidth - tags.clientWidth,
      headTagChildren,
      headOnlyTitle: head.children.length === 1 && head.firstElementChild === title && headTagChildren === 0,
      headWidth: headBox.width,
      titleWidth: titleBox.width,
      titleClamp: String(style.webkitLineClamp || style.getPropertyValue('-webkit-line-clamp') || ''),
      titleTagsOverlap: Math.max(0, Math.min(titleBox.bottom, tagsBox.top) - Math.max(titleBox.top, tagsBox.bottom)) * Math.max(0, Math.min(titleBox.right, tagsBox.right) - Math.max(titleBox.left, tagsBox.left)),
      tagsBeforeBand: Boolean(tags.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING),
      tagsGapToBand: bandBox.top - tagsBox.bottom,
      tagsLeftDelta: Math.abs(tagsBox.left - (cardBox.left + 16)),
      tagsInsideCard: tagsBox.left >= cardBox.left - 0.5 && tagsBox.right <= cardBox.right - 16 + 0.5,
      tagOverlapArea,
      tagsText: tags.textContent.trim(),
      roleText: role ? role.textContent.trim() : '',
      roleTruncated: role ? role.scrollWidth > role.clientWidth : false,
      roleInsideCard: role ? rect(role).left >= cardBox.left - 0.5 && rect(role).right <= cardBox.right - 16 + 0.5 : true,
      stateText: state ? state.textContent.trim() : '',
      stateInsideTags: Boolean(state && tags.contains(state)),
      stateTabIndex: state ? state.tabIndex : -1,
      stateRole: state ? String(state.getAttribute('role') || '') : '',
      stateAria: state ? String(state.getAttribute('aria-label') || '') : '',
      cardTabIndex: card.tabIndex,
      titleTabIndex: title.tabIndex,
      unreadFlags: card.querySelectorAll('.focus-unread-flag').length,
      unreadOccurrences: (visibleText.match(/未读|Unread/gu) || []).length,
      actions,
      wide,
      href: link ? String(link.getAttribute('href') || '') : '',
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    }
  })()`)
}

async function verifyCard(
  page: PageContext,
  id: string,
  expectedState: string,
  unreadWord: RegExp | null,
  unreadCard: boolean,
  text: Expected,
  label: string,
  viewport: Viewport,
): Promise<void> {
  const facts = await readCardFacts(page, id)
  assert.equal(facts.headOnlyTitle, true, `${label} ${id}: head only holds the title`)
  assert.equal(facts.headTagChildren, 0, `${label} ${id}: no tags or state chip in the head`)
  assert.ok(facts.titleWidth >= facts.headWidth - 1, `${label} ${id}: title spans the full head row (${facts.titleWidth.toFixed(1)}/${facts.headWidth.toFixed(1)})`)
  assert.ok(facts.headWidth >= facts.cardWidth - 33, `${label} ${id}: head spans the full card inner width`)
  assert.equal(facts.titleClamp, "1", `${label} ${id}: long title ellipsizes on its own single line`)
  assert.equal(facts.titleTagsOverlap, 0, `${label} ${id}: title row never overlaps the bottom tags`)
  assert.equal(facts.tagsBeforeBand, true, `${label} ${id}: tags sit at the lower left above the band`)
  assert.equal(facts.tagsLeftDelta <= 1, true, `${label} ${id}: tags align to the card left inset (${facts.tagsLeftDelta.toFixed(2)}px)`)
  assert.equal(facts.tagsInsideCard, true, `${label} ${id}: tags stay inside the card`)
  assert.equal(facts.tagOverlapArea, 0, `${label} ${id}: tags never overlap one another`)
  assert.equal(facts.tagsGapToBand >= 7.5, true, `${label} ${id}: tags keep an 8px gap above the band`)
  assert.equal(facts.stateText, expectedState, `${label} ${id}: state chip names ${expectedState}`)
  assert.equal(facts.stateInsideTags, true, `${label} ${id}: state chip rides the unified bottom-left tags`)
  assert.equal(facts.unreadFlags, 0, `${label} ${id}: no separate unread capsule`)
  assert.equal(facts.unreadOccurrences, unreadCard ? 1 : 0, `${label} ${id}: unread appears once only when unread`)
  if (unreadWord !== null) {
    const matches = facts.tagsText.match(unreadWord) || []
    assert.equal(matches.length, 1, `${label} ${id}: one unread word in the tags`)
  }
  if (id === UNREAD_ID) assert.equal(facts.roleText, "MQTT 专家", `${label} ${id}: role stays beside the state`)
  if (id === LONG_ROLE_ID) {
    assert.equal(facts.roleText, LONG_ROLE, `${label} ${id}: long role preserved in DOM`)
    assert.equal(facts.roleTruncated, true, `${label} ${id}: long role ellipsizes instead of pushing the layout`)
  }
  assert.equal(facts.roleInsideCard, true, `${label} ${id}: role stays inside the card`)
  assert.equal(facts.cardOverflow <= 0, true, `${label} ${id}: card has no horizontal overflow (${facts.cardOverflow}) ${facts.wide.join(' | ')}`)
  assert.equal(facts.headOverflow <= 0, true, `${label} ${id}: head has no horizontal overflow (${facts.headOverflow})`)
  assert.equal(facts.tagsOverflow <= 0, true, `${label} ${id}: tags have no horizontal overflow (${facts.tagsOverflow})`)
  assert.equal(facts.docOverflow, 0, `${label} ${id}: document has no horizontal overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label} ${id}: body has no horizontal overflow`)
  assert.equal(facts.cardTabIndex, 0, `${label} ${id}: card stays keyboard reachable`)
  assert.equal(facts.titleTabIndex, 0, `${label} ${id}: title stays focusable`)
  assert.equal(facts.stateTabIndex, 0, `${label} ${id}: state chip stays focusable`)
  assert.equal(facts.stateRole, "button", `${label} ${id}: state chip keeps its button role`)
  assert.ok(facts.stateAria.length > 0, `${label} ${id}: state chip keeps an aria-label`)
  assert.equal(facts.href, `#/focus/${id}/agent`, `${label} ${id}: 对话 keeps its href`)
  const expectedActions = unreadCard ? [text.chat, text.gotIt, text.viewChat] : [text.chat, text.details]
  assert.deepEqual(facts.actions.map((action) => action.text), expectedActions, `${label} ${id}: actions stay in order`)
  for (const action of facts.actions) {
    assert.equal(action.inside, true, `${label} ${id}: ${action.text} stays inside the card`)
    if (viewport.mobile) assert.ok(action.width >= 43.5 && action.height >= 43.5, `${label} ${id}: ${action.text} keeps a 44px tap target`)
  }
}

async function verifyCards(page: PageContext, viewport: Viewport, locale: "zh-CN" | "en-US", label: string): Promise<void> {
  const text = TEXT[locale]
  const expectedStates: Array<[string, string, RegExp | null, boolean]> = [
    [UNREAD_ID, text.unread, /未读|Unread/gu, true],
    [LONG_ROLE_ID, text.unread, /未读|Unread/gu, true],
    [DOING_ID, text.doing, null, false],
    [WAIT_ID, text.wait, null, false],
    [DONE_ID, text.done, null, false],
    [FAILED_ID, text.failed, null, false],
  ]
  for (const [id, expectedState, unreadWord, unreadCard] of expectedStates) {
    await verifyCard(page, id, expectedState, unreadWord, unreadCard, text, label, viewport)
  }
  const unread = await readCardFacts(page, UNREAD_ID)
  assert.ok(unread.cardHeight <= (viewport.mobile ? 260 : 250), `${label} unread card stays compact at ${unread.cardHeight.toFixed(1)}px`)
  const focused = await page.evaluate<boolean>(`(() => {
    const state = document.querySelector('#focus-panel .focus-item[data-focus-id="${UNREAD_ID}"] .focus-state')
    const title = document.querySelector('#focus-panel .focus-item[data-focus-id="${UNREAD_ID}"] .focus-title')
    state.focus()
    const stateFocused = document.activeElement === state
    title.focus()
    return stateFocused && document.activeElement === title
  })()`)
  assert.equal(focused, true, `${label}: state chip and title remain keyboard focusable`)
}

async function verifyMotion(devtools: Devtools, page: PageContext, viewport: Viewport, theme: "light" | "dark", label: string): Promise<void> {
  await devtools.send("Emulation.setEmulatedMedia", {
    media: "",
    features: [
      { name: "prefers-color-scheme", value: theme },
      { name: "prefers-reduced-motion", value: "reduce" },
      { name: "hover", value: viewport.mobile ? "none" : "hover" },
      { name: "pointer", value: viewport.mobile ? "coarse" : "fine" },
    ],
  }, page.sessionId)
  await sleep(100)
  const motion = await page.evaluate<{ chipTransition: string; cardAnimation: string }>(`(() => {
    const card = document.querySelector('#focus-panel .focus-item[data-focus-id="${UNREAD_ID}"]')
    const chip = card.querySelector('.focus-state')
    return { chipTransition: getComputedStyle(chip).transitionDuration, cardAnimation: getComputedStyle(card).animationName }
  })()`)
  assert.equal(motion.chipTransition.split(",").every((part) => part.trim() === "0s"), true, `${label}: reduced motion removes chip transition (${motion.chipTransition})`)
  assert.equal(motion.cardAnimation, "none", `${label}: reduced motion keeps cards still`)
}

async function verifyDetailOpen(page: PageContext, label: string): Promise<void> {
  await page.evaluate(`(() => { document.querySelector('#focus-panel .focus-item[data-focus-id="${DOING_ID}"] .focus-detail-open').click(); return true })()`)
  await page.waitFor(`!document.getElementById('focus-detail').hidden && Boolean(document.getElementById('focus-detail-title')?.textContent)`, 15_000)
  assert.equal(await page.evaluate<string>(`document.getElementById('focus-detail-title').textContent`), "进行中卡片标题独立占满整行", `${label}: 详情 still opens the focus detail`)
  await page.evaluate(`(() => { location.hash = '#/focus'; return true })()`)
  await page.waitFor(`!document.getElementById('focus-panel').hidden && Boolean(document.querySelector('#focus-panel .focus-item[data-focus-id="${DOING_ID}"]'))`, 15_000)
}

async function verifyViewport(
  devtools: Devtools,
  url: string,
  viewport: Viewport,
  theme: "light" | "dark",
  locale: "zh-CN" | "en-US",
  reduceMotion: boolean,
): Promise<void> {
  const label = `${viewport.width}px ${theme} ${locale}`
  const from = devtools.events.length
  const page = await openConfigured(devtools, url, viewport, theme, locale)
  try {
    await openFocusPanel(page)
    await verifyCards(page, viewport, locale, label)
    if (reduceMotion) await verifyMotion(devtools, page, viewport, theme, label)
    if (viewport.mobile && theme === "light" && locale === "zh-CN") await verifyDetailOpen(page, label)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label}: console has no errors`)
  } finally {
    await page.close()
  }
}

test("focus cards give the title its own row and unify role, state and single unread at the lower left across themes locales and viewports", { timeout: 240_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-layout-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-layout-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-layout-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let devtools: Devtools | null = null
  try {
    running = await startServer({
      root,
      workspace,
      agent: "focus-layout-e2e",
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seed(db, root, workspace)
    devtools = await connect(await waitForSocket(port))
    const url = running.url
    const configs: Array<{ viewport: Viewport; theme: "light" | "dark"; locale: "zh-CN" | "en-US"; reduceMotion: boolean }> = [
      { viewport: MOBILE, theme: "light", locale: "zh-CN", reduceMotion: false },
      { viewport: MOBILE, theme: "dark", locale: "zh-CN", reduceMotion: false },
      { viewport: MOBILE, theme: "light", locale: "en-US", reduceMotion: false },
      { viewport: MOBILE, theme: "dark", locale: "en-US", reduceMotion: true },
      { viewport: DESKTOP, theme: "light", locale: "zh-CN", reduceMotion: false },
      { viewport: DESKTOP, theme: "dark", locale: "zh-CN", reduceMotion: false },
      { viewport: DESKTOP, theme: "light", locale: "en-US", reduceMotion: false },
      { viewport: DESKTOP, theme: "dark", locale: "en-US", reduceMotion: false },
    ]
    for (const config of configs) {
      await verifyViewport(devtools, url, config.viewport, config.theme, config.locale, config.reduceMotion)
    }
  } finally {
    try {
      devtools?.close()
    } catch {}
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
