import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { recordLlmRequest } from "../../src/memory/llm-requests.ts"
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

const RUN_ID = "foc-tags-run"
const LONG_ID = "foc-tags-long"
const TIP_ID = "focus-card-tag-tip"
const STATS_TIP_ID = "focus-card-stats-tip"
const TITLE_TIP_ID = "focus-card-title-tip"
const SHOOT_DIR = "/tmp/ctrl-focus-card-icons"
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const LONG_ROLE = "远程基础设施自动化专家"
const LONG_MACHINE = "gpu-devcloud-very-long-machine-name"
const LONG_CWD = "/srv/workspaces/team/project/subdir/very/long/path/with/many/segments"

const COPY = {
  "zh-CN": {
    role: { title: "角色：CTRL 专家", desc: "负责执行此 Focus 的角色" },
    machine: { title: "运行机器：GPU", desc: "此 Focus 的执行机器" },
    cwd: { title: "工作目录：/root", desc: "Focus 默认执行目录" },
    state: { title: "状态：在跑", desc: "Focus 正在运行" },
    aria: {
      role: "角色：CTRL 专家",
      machine: "运行机器：GPU",
      cwd: "工作目录：/root",
      state: "状态：在跑 · 查看实时数据",
    },
  },
  "en-US": {
    role: { title: "Role: CTRL 专家", desc: "The role that runs this Focus" },
    machine: { title: "Machine: GPU", desc: "The machine this Focus runs on" },
    cwd: { title: "Working directory: /root", desc: "Default working directory for this Focus" },
    state: { title: "Status: Running", desc: "Focus is running" },
    aria: {
      role: "Role: CTRL 专家",
      machine: "Machine: GPU",
      cwd: "Working directory: /root",
      state: "Status: Running · View Live data",
    },
  },
}

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
}

interface TagRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

interface IconFacts {
  exists: boolean
  ariaHidden: string
  width: number
  height: number
  color: string
  contrast: number
  strokeWidth: string
  viewBox: string
  currentColor: boolean
}

interface TagFacts {
  kind: string
  text: string
  ariaLabel: string
  role: string
  tabIndex: number
  titleAttr: string | null
  describedBy: string
  rect: TagRect
  icon: IconFacts
  iconInside: boolean
  iconClearOfText: boolean
  dotDisplay: string
}

interface LayoutFacts {
  tags: TagFacts[]
  card: TagRect & { scrollWidth: number; clientWidth: number }
  tagsRow: TagRect
  docOverflow: number
  bodyOverflow: number
  viewportWidth: number
  viewportHeight: number
  detailHidden: boolean
  quoteHidden: boolean
}

interface TipFacts {
  exists: boolean
  hidden: boolean
  visible: boolean
  title: string
  desc: string
  role: string
  pointerEvents: string
  zIndex: number
  rect: TagRect
  count: number
  titleContrast: number
  descContrast: number
  viewportWidth: number
  viewportHeight: number
  docOverflow: number
  bodyOverflow: number
  titleTipVisible: boolean
  textTipVisible: boolean
  statsVisible: boolean
}

interface InteractionFacts {
  activeKind: string
  activeCard: string
  activeClass: string
  activeFocusVisible: boolean
  outlineStyle: string
  outlineWidth: number
  roleDescribedBy: string
  stateDescribedBy: string
  detailHidden: boolean
  quoteHidden: boolean
  statsVisible: boolean
  statsRows: number
  statsDescribedBy: string
  titleTipVisible: boolean
  tagTipVisible: boolean
  tagTipTitle: string
  tagTipDesc: string
  tagTipRole: string
  tagTipPointerEvents: string
  tagTipZIndex: number
  tagTipInside: boolean
  tagTipClearOfRow: boolean
  tagTipText: string
  docOverflow: number
  bodyOverflow: number
  tagTipCount: number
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
    localStorage.removeItem("ctrl-focus-machine-filter");
    location.reload();
    return true
  })()`)
  await page.waitFor(
    `Boolean(document.getElementById("timeline") && !document.getElementById("timeline").classList.contains("is-booting")) && document.documentElement.lang === ${JSON.stringify(locale)} && document.documentElement.getAttribute("data-theme") === ${JSON.stringify(theme)}`,
    25_000,
  )
  await page.evaluate(`(() => {
    const style = document.createElement("style")
    style.textContent = "*{scroll-behavior:auto !important}"
    document.head.appendChild(style)
    return true
  })()`)
  await page.evaluate(`(() => { location.hash = "#/focus"; return true })()`)
  await page.waitFor(
    `!document.getElementById("focus-panel").hidden && Boolean(document.querySelector('#focus-panel .focus-item[data-focus-id="${RUN_ID}"]')) && Boolean(document.querySelector('#focus-panel .focus-item[data-focus-id="${LONG_ID}"]'))`,
    20_000,
  )
  await sleep(360)
  return page
}

async function pointOf(page: PageContext, selector: string, xRatio = 0.5, yRatio = 0.5, scroll = false): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(async () => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return null
    if (${scroll ? "true" : "false"} && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "center", behavior: "instant" })
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { x: Math.round(rect.left + rect.width * ${xRatio}), y: Math.round(rect.top + rect.height * ${yRatio}) }
  })()`)
  assert.ok(point, `missing visible element for ${selector}`)
  return point
}

async function cardTagPoint(page: PageContext, cardId: string, kind: string): Promise<{ x: number; y: number }> {
  return await pointOf(page, `#focus-panel .focus-item[data-focus-id="${cardId}"] .focus-head-tags [data-tag-kind="${kind}"]`, 0.5, 0.5, true)
}

async function cardTitlePoint(page: PageContext, cardId: string): Promise<{ x: number; y: number }> {
  return await pointOf(page, `#focus-panel .focus-item[data-focus-id="${cardId}"] .focus-title`, 0.4, 0.5, true)
}

async function outsidePoint(page: PageContext): Promise<{ x: number; y: number }> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const info = await page.evaluate<{ x: number; y: number; safe: boolean; hit: string } | null>(`(() => {
      const head = document.querySelector("#focus-run-head")
      if (!head || head.hidden) return null
      if (typeof head.scrollIntoView === "function") head.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
      const rect = head.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return null
      const x = Math.round(rect.left + 12)
      const y = Math.round(rect.top + rect.height / 2)
      const hit = document.elementFromPoint(x, y)
      const blocked = hit ? hit.closest("[data-tag-kind], li.focus-item, button, a, input, select, textarea, [role=button]") : null
      return { x, y, safe: Boolean(hit && !blocked && (hit === head || head.contains(hit))), hit: hit ? hit.tagName + "." + String(hit.className || "") : "none" }
    })()`)
    assert.ok(info, "outside point: visible focus run heading")
    if (info.safe) return { x: info.x, y: info.y }
    await sleep(140)
  }
  assert.fail("outside point never hit the non-interactive focus run heading")
}

async function blankPoint(page: PageContext, cardId: string): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const card = document.querySelector('#focus-panel .focus-item[data-focus-id="${cardId}"]')
    if (!card) return null
    const rect = card.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { x: Math.round(rect.left + 6), y: Math.round(rect.top + 6) }
  })()`)
  assert.ok(point, `missing blank card point for ${cardId}`)
  return point
}

const PAGE_COLOR_JS = `
    const parse = (value) => {
      const match = /rgba?\\(([^)]+)\\)/u.exec(String(value || ""))
      if (!match) return [0, 0, 0, 1]
      const parts = match[1].split(",").map((part) => Number.parseFloat(part.trim()))
      return [parts[0] || 0, parts[1] || 0, parts[2] || 0, parts.length > 3 ? parts[3] : 1]
    }
    const luminance = (rgb) => {
      const values = rgb.slice(0, 3).map((part) => {
        const channel = part / 255
        return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4)
      })
      return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722
    }
    const contrast = (a, b) => {
      const first = luminance(parse(a))
      const second = luminance(parse(b))
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
    }
    const backgroundOf = (node) => {
      let current = node
      while (current) {
        const value = getComputedStyle(current).backgroundColor
        if (parse(value)[3] > 0.95) return value
        current = current.parentElement
      }
      return "rgb(255, 255, 255)"
    }
`
const PAGE_BOX_JS = `
    const box = (node) => {
      const rect = node.getBoundingClientRect()
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
    }
    const textBox = (node) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      const range = document.createRange()
      let boxed = null
      let text = walker.nextNode()
      while (text) {
        if (String(text.textContent || "").trim() !== "") {
          range.selectNodeContents(text)
          for (const rect of Array.from(range.getClientRects())) {
            if (rect.width <= 0 || rect.height <= 0) continue
            if (boxed === null) boxed = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
            else {
              boxed.left = Math.min(boxed.left, rect.left)
              boxed.top = Math.min(boxed.top, rect.top)
              boxed.right = Math.max(boxed.right, rect.right)
              boxed.bottom = Math.max(boxed.bottom, rect.bottom)
            }
          }
        }
        text = walker.nextNode()
      }
      return boxed
    }
`

function layoutFacts(page: PageContext, cardId: string): Promise<LayoutFacts> {
  return page.evaluate<LayoutFacts>(`(() => {
    ${PAGE_COLOR_JS}
    ${PAGE_BOX_JS}
    const card = document.querySelector('#focus-panel .focus-item[data-focus-id="${cardId}"]')
    if (!card) return null
    const cardBg = backgroundOf(card)
    const tagsRowNode = card.querySelector(".focus-head-tags")
    const tags = Array.from(card.querySelectorAll(".focus-head-tags > [data-tag-kind]")).map((node) => {
      const iconNode = node.querySelector(".focus-tag-icon")
      const svg = iconNode ? iconNode.querySelector("svg") : null
      const shape = svg ? svg.querySelector("path, circle, rect, polyline") : null
      const iconBox = iconNode ? box(iconNode) : null
      const tagBox = box(node)
      const iconColor = iconNode ? getComputedStyle(iconNode).color : "rgb(0, 0, 0)"
      const textRect = textBox(node)
      return {
        kind: String(node.dataset.tagKind || ""),
        text: String(node.textContent || "").trim(),
        ariaLabel: String(node.getAttribute("aria-label") || ""),
        role: String(node.getAttribute("role") || ""),
        tabIndex: Number(node.tabIndex),
        titleAttr: node.getAttribute("title"),
        describedBy: String(node.getAttribute("aria-describedby") || ""),
        rect: tagBox,
        icon: {
          exists: Boolean(iconNode && svg),
          ariaHidden: iconNode ? String(iconNode.getAttribute("aria-hidden") || "") : "",
          width: iconBox ? iconBox.width : 0,
          height: iconBox ? iconBox.height : 0,
          color: iconColor,
          contrast: contrast(iconColor, cardBg),
          strokeWidth: shape ? String(shape.getAttribute("stroke-width") || "") : "",
          viewBox: svg ? String(svg.getAttribute("viewBox") || "") : "",
          currentColor: shape ? /currentColor/u.test(String(shape.getAttribute("stroke") || shape.getAttribute("fill") || "")) : false,
        },
        iconInside: Boolean(iconBox && iconBox.left >= tagBox.left - 0.5 && iconBox.right <= tagBox.right + 0.5 && iconBox.top >= tagBox.top - 0.5 && iconBox.bottom <= tagBox.bottom + 0.5),
        iconClearOfText: Boolean(iconBox && textRect && iconBox.right <= textRect.left + 1.5),
        dotDisplay: getComputedStyle(node, "::before").display,
      }
    })
    const quote = document.getElementById("quote-menu")
    return {
      tags,
      card: { ...box(card), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth },
      tagsRow: tagsRowNode ? box(tagsRowNode) : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      detailHidden: document.getElementById("focus-detail").hidden,
      quoteHidden: !quote || quote.hidden,
    }
  })()`)
}

function tipFacts(page: PageContext): Promise<TipFacts> {
  return page.evaluate<TipFacts>(`(() => {
    ${PAGE_COLOR_JS}
    const node = document.getElementById(${JSON.stringify(TIP_ID)})
    const facts = (id) => {
      const item = document.getElementById(id)
      if (!item) return false
      const rect = item.getBoundingClientRect()
      return !item.hidden && rect.width > 0 && rect.height > 0
    }
    if (!node) {
      return {
        exists: false,
        hidden: true,
        visible: false,
        title: "",
        desc: "",
        role: "",
        pointerEvents: "",
        zIndex: 0,
        rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
        count: 0,
        titleContrast: 0,
        descContrast: 0,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
        titleTipVisible: facts(${JSON.stringify(TITLE_TIP_ID)}),
        textTipVisible: facts("focus-card-text-tip"),
        statsVisible: facts(${JSON.stringify(STATS_TIP_ID)}),
      }
    }
    const rect = node.getBoundingClientRect()
    const style = getComputedStyle(node)
    const titleNode = node.querySelector(".focus-tag-tip-title")
    const descNode = node.querySelector(".focus-tag-tip-desc")
    const background = style.backgroundColor
    return {
      exists: true,
      hidden: node.hidden,
      visible: !node.hidden && rect.width > 0 && rect.height > 0,
      title: titleNode ? String(titleNode.textContent || "") : "",
      desc: descNode ? String(descNode.textContent || "") : "",
      role: String(node.getAttribute("role") || ""),
      pointerEvents: style.pointerEvents,
      zIndex: Number(style.zIndex),
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      count: document.querySelectorAll("#${TIP_ID}").length,
      titleContrast: titleNode ? contrast(getComputedStyle(titleNode).color, background) : 0,
      descContrast: descNode ? contrast(getComputedStyle(descNode).color, background) : 0,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      titleTipVisible: facts(${JSON.stringify(TITLE_TIP_ID)}),
      textTipVisible: facts("focus-card-text-tip"),
      statsVisible: facts(${JSON.stringify(STATS_TIP_ID)}),
    }
  })()`)
}

function interactionFacts(page: PageContext, cardId: string): Promise<InteractionFacts> {
  return page.evaluate<InteractionFacts>(`(() => {
    const card = document.querySelector('#focus-panel .focus-item[data-focus-id="${cardId}"]')
    const active = document.activeElement
    const tip = document.getElementById(${JSON.stringify(TIP_ID)})
    const titleTip = document.getElementById(${JSON.stringify(TITLE_TIP_ID)})
    const stats = document.getElementById(${JSON.stringify(STATS_TIP_ID)})
    const quote = document.getElementById("quote-menu")
    const visible = (node) => {
      if (!node) return false
      const rect = node.getBoundingClientRect()
      return !node.hidden && rect.width > 0 && rect.height > 0
    }
    const rectOf = (node) => {
      if (!node) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
      const rect = node.getBoundingClientRect()
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
    }
    const tipRect = rectOf(tip)
    const rowRect = rectOf(card ? card.querySelector(".focus-head-tags") : null)
    const tipStyle = tip ? getComputedStyle(tip) : null
    const activeStyle = active ? getComputedStyle(active) : null
    const tagOf = (kind) => card ? card.querySelector('.focus-head-tags [data-tag-kind="' + kind + '"]') : null
    return {
      activeKind: active && active.dataset ? String(active.dataset.tagKind || "") : "",
      activeCard: active && active.closest ? String(active.closest("li.focus-item")?.dataset.focusId || "") : "",
      activeClass: active ? String(active.className || "") : "",
      activeFocusVisible: Boolean(active && typeof active.matches === "function" && active.matches(":focus-visible")),
      outlineStyle: activeStyle ? activeStyle.outlineStyle : "",
      outlineWidth: activeStyle ? Number.parseFloat(activeStyle.outlineWidth) || 0 : 0,
      roleDescribedBy: String(tagOf("role")?.getAttribute("aria-describedby") || ""),
      stateDescribedBy: String(tagOf("state")?.getAttribute("aria-describedby") || ""),
      detailHidden: document.getElementById("focus-detail").hidden,
      quoteHidden: !quote || quote.hidden,
      statsVisible: visible(stats),
      statsRows: stats ? stats.querySelectorAll(".focus-stats-row").length : 0,
      statsDescribedBy: String(tagOf("state")?.getAttribute("aria-describedby") || ""),
      titleTipVisible: visible(titleTip),
      tagTipVisible: visible(tip),
      tagTipTitle: tip?.querySelector(".focus-tag-tip-title")?.textContent || "",
      tagTipDesc: tip?.querySelector(".focus-tag-tip-desc")?.textContent || "",
      tagTipRole: tip ? String(tip.getAttribute("role") || "") : "",
      tagTipPointerEvents: tipStyle ? tipStyle.pointerEvents : "",
      tagTipZIndex: tipStyle ? Number(tipStyle.zIndex) : 0,
      tagTipInside: tipRect.left >= 7.5 && tipRect.right <= window.innerWidth - 7.5 && tipRect.top >= 7.5 && tipRect.bottom <= window.innerHeight - 7.5,
      tagTipClearOfRow: tipRect.bottom <= rowRect.top + 1 || tipRect.top >= rowRect.bottom - 1,
      tagTipText: tip ? String(tip.textContent || "") : "",
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      tagTipCount: document.querySelectorAll("#${TIP_ID}").length,
    }
  })()`)
}

async function waitTagTip(page: PageContext, expected: { title: string; desc: string }, timeoutMs = 3000): Promise<TipFacts> {
  const deadline = Date.now() + timeoutMs
  let last: TipFacts | null = null
  while (Date.now() < deadline) {
    last = await tipFacts(page)
    if (last.visible && last.title === expected.title && last.desc === expected.desc) return last
    await sleep(70)
  }
  assert.fail(`tag tooltip never showed ${JSON.stringify(expected)}: ${JSON.stringify(last)}`)
}

async function waitTagTipHidden(page: PageContext, timeoutMs = 1800): Promise<TipFacts> {
  const deadline = Date.now() + timeoutMs
  let last: TipFacts | null = null
  while (Date.now() < deadline) {
    last = await tipFacts(page)
    if (!last.visible && last.hidden) return last
    await sleep(70)
  }
  assert.fail(`tag tooltip never hid: ${JSON.stringify(last)}`)
}

function assertTipBox(tip: TipFacts, label: string): void {
  assert.equal(tip.exists, true, `${label}: tag tooltip exists`)
  assert.equal(tip.count, 1, `${label}: one global tag tooltip singleton`)
  assert.equal(tip.visible, true, `${label}: tag tooltip is visible`)
  assert.equal(tip.role, "tooltip", `${label}: tag tooltip has role tooltip`)
  assert.equal(tip.pointerEvents, "none", `${label}: tag tooltip never blocks pointer`)
  assert.ok(tip.zIndex > 0 && tip.zIndex < 60, `${label}: tag tooltip sits below quote menu`)
  assert.ok(tip.rect.width > 0 && tip.rect.height > 0, `${label}: tag tooltip has real size`)
  assert.ok(tip.rect.width <= Math.min(320, tip.viewportWidth - 16) + 0.5, `${label}: tag tooltip respects max width (${tip.rect.width})`)
  assert.ok(tip.rect.left >= 7.5 && tip.rect.right <= tip.viewportWidth - 7.5, `${label}: tag tooltip stays horizontally inside viewport`)
  assert.ok(tip.rect.top >= 7.5 && tip.rect.bottom <= tip.viewportHeight - 7.5, `${label}: tag tooltip stays vertically inside viewport`)
  assert.equal(tip.docOverflow, 0, `${label}: tag tooltip adds no document overflow`)
  assert.equal(tip.bodyOverflow, 0, `${label}: tag tooltip adds no body overflow`)
  assert.ok(tip.titleContrast >= 3, `${label}: tag tooltip title contrast (${tip.titleContrast.toFixed(2)})`)
  assert.ok(tip.descContrast >= 3, `${label}: tag tooltip description contrast (${tip.descContrast.toFixed(2)})`)
  assert.equal(tip.titleTipVisible, false, `${label}: tag tooltip hides title tooltip`)
  assert.equal(tip.textTipVisible, false, `${label}: tag tooltip hides content tooltip`)
  assert.equal(tip.statsVisible, false, `${label}: tag tooltip shows no stats popover`)
}

function assertLayout(layout: LayoutFacts, locale: "zh-CN" | "en-US", label: string, full: boolean): void {
  const kinds = layout.tags.map((tag) => tag.kind)
  if (full) assert.deepEqual(kinds, ["role", "machine", "cwd", "state"], `${label}: all four card tags are present`)
  else assert.ok(kinds.includes("role") && kinds.includes("state"), `${label}: role and state tags are present`)
  assert.equal(layout.docOverflow, 0, `${label}: no document horizontal overflow`)
  assert.equal(layout.bodyOverflow, 0, `${label}: no body horizontal overflow`)
  assert.ok(layout.card.left >= -0.5 && layout.card.right <= layout.viewportWidth + 0.5, `${label}: card stays inside viewport`)
  assert.ok(layout.card.scrollWidth <= layout.card.clientWidth + 1, `${label}: card has no horizontal clipping overflow`)
  assert.equal(layout.card.scrollWidth <= layout.card.clientWidth + 1, true, `${label}: card scroll width stays within width`)
  for (const tag of layout.tags) {
    assert.ok(tag.rect.width > 0 && tag.rect.right <= layout.card.right + 0.5, `${label} ${tag.kind}: tag inside card`)
    assert.ok(tag.rect.left >= layout.card.left - 0.5, `${label} ${tag.kind}: tag starts inside card`)
    assert.ok(tag.rect.height >= 22 && tag.rect.height <= 26, `${label} ${tag.kind}: tag keeps compact 24px height (${tag.rect.height})`)
    assert.ok(tag.text !== "", `${label} ${tag.kind}: tag keeps its text`)
    assert.equal(tag.titleAttr, null, `${label} ${tag.kind}: tag has no native title`)
    assert.equal(tag.role, "button", `${label} ${tag.kind}: tag exposes button semantics`)
    assert.equal(tag.tabIndex, 0, `${label} ${tag.kind}: tag is keyboard focusable`)
    assert.equal(tag.icon.exists, true, `${label} ${tag.kind}: tag icon exists`)
    assert.equal(tag.icon.ariaHidden, "true", `${label} ${tag.kind}: icon is aria-hidden`)
    assert.equal(tag.icon.viewBox, "0 0 24 24", `${label} ${tag.kind}: icon uses the shared 24px viewBox`)
    assert.equal(tag.icon.currentColor, true, `${label} ${tag.kind}: icon uses currentColor`)
    assert.equal(tag.icon.strokeWidth, "1.5", `${label} ${tag.kind}: icon uses a 1.5px stroke`)
    assert.ok(tag.icon.width >= 15.5 && tag.icon.width <= 16.5, `${label} ${tag.kind}: icon is 16px wide (${tag.icon.width})`)
    assert.ok(tag.icon.height >= 15.5 && tag.icon.height <= 16.5, `${label} ${tag.kind}: icon is 16px tall (${tag.icon.height})`)
    assert.ok(tag.icon.contrast >= 3, `${label} ${tag.kind}: icon contrast (${tag.icon.contrast.toFixed(2)})`)
    assert.equal(tag.iconInside, true, `${label} ${tag.kind}: icon fits inside tag`)
    assert.equal(tag.iconClearOfText, true, `${label} ${tag.kind}: icon does not overlap label text`)
    if (tag.kind === "state") assert.equal(tag.dotDisplay, "none", `${label} ${tag.kind}: state dot is replaced by the icon`)
    if (full && locale === "zh-CN" && tag.kind !== "state") {
      assert.equal(tag.ariaLabel, COPY[locale].aria[tag.kind as keyof typeof COPY["zh-CN"]["aria"]], `${label} ${tag.kind}: zh aria-label`)
    }
    if (full && locale === "en-US" && tag.kind !== "state") {
      assert.equal(tag.ariaLabel, COPY[locale].aria[tag.kind as keyof typeof COPY["en-US"]["aria"]], `${label} ${tag.kind}: en aria-label`)
    }
  }
  if (full) {
    const role = layout.tags.find((tag) => tag.kind === "role")
    const state = layout.tags.find((tag) => tag.kind === "state")
    assert.equal(role?.ariaLabel, COPY[locale].aria.role, `${label}: role aria-label matches locale`)
    assert.equal(state?.ariaLabel, COPY[locale].aria.state, `${label}: state aria-label matches locale`)
    assert.equal(role?.icon.exists, true, `${label}: role icon`)
    assert.equal(layout.detailHidden, true, `${label}: card stays closed`)
    assert.equal(layout.quoteHidden, true, `${label}: quote menu stays hidden`)
    assert.ok(state?.rect.right <= layout.card.right + 0.5, `${label}: state chip inside card`)
  }
  const long = full ? { role: layout.tags.find((tag) => tag.kind === "role"), machine: layout.tags.find((tag) => tag.kind === "machine"), cwd: layout.tags.find((tag) => tag.kind === "cwd") } : null
  if (long) {
    assert.equal(long.role?.icon.exists, true, `${label}: long role keeps icon`)
    assert.equal(long.machine?.icon.exists, true, `${label}: long machine keeps icon`)
    assert.equal(long.cwd?.icon.exists, true, `${label}: long cwd keeps icon`)
  }
}

async function mouseMove(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, page.sessionId)
}

async function leftClick(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await mouseMove(devtools, page, point)
  await sleep(30)
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(180)
}

async function touchStart(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
}

async function touchEnd(devtools: Devtools, page: PageContext): Promise<void> {
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(150)
}

async function tap(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await touchStart(devtools, page, point)
  await sleep(60)
  await touchEnd(devtools, page)
}

async function pressKey(devtools: Devtools, page: PageContext, key: string, code: string, keyCode: number, type = "rawKeyDown"): Promise<void> {
  await devtools.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, page.sessionId)
  await sleep(100)
}

async function pressEnter(devtools: Devtools, page: PageContext): Promise<void> {
  await pressKey(devtools, page, "Enter", "Enter", 13)
}

async function pressEscape(devtools: Devtools, page: PageContext): Promise<void> {
  await pressKey(devtools, page, "Escape", "Escape", 27)
}

async function pressTab(devtools: Devtools, page: PageContext): Promise<void> {
  await pressKey(devtools, page, "Tab", "Tab", 9, "keyDown")
}

async function hoverTag(devtools: Devtools, page: PageContext, cardId: string, kind: "role" | "machine" | "cwd" | "state", copy: { title: string; desc: string }, label: string): Promise<void> {
  const point = await cardTagPoint(page, cardId, kind)
  await mouseMove(devtools, page, point)
  const tip = await waitTagTip(page, copy)
  assertTipBox(tip, label)
  const layout = await layoutFacts(page, cardId)
  const tag = layout.tags.find((item) => item.kind === kind)
  assert.ok(tag, `${label}: hovered tag exists`)
  const row = layout.tagsRow
  assert.ok(tip.rect.bottom <= row.top + 1 || tip.rect.top >= row.bottom - 1, `${label}: tooltip clears the tag row`)
  assert.ok(tip.rect.bottom <= tag.rect.top + 1 || tip.rect.top >= tag.rect.bottom - 1 || tip.rect.left >= tag.rect.right - 1 || tip.rect.right <= tag.rect.left + 1, `${label}: tooltip never covers its tag`)
  const described = await page.evaluate<string>(`document.querySelector('#focus-panel .focus-item[data-focus-id="${cardId}"] .focus-head-tags [data-tag-kind="${kind}"]').getAttribute("aria-describedby") || ""`)
  assert.equal(described, TIP_ID, `${label}: hovered tag points aria-describedby at the tag tooltip`)
  const facts = await interactionFacts(page, cardId)
  assert.equal(facts.tagTipCount, 1, `${label}: single tag tooltip`)
  assert.equal(facts.docOverflow, 0, `${label}: no overflow while tooltip is open`)
  assert.equal(facts.bodyOverflow, 0, `${label}: no body overflow while tooltip is open`)
}

function assertLongTags(layout: LayoutFacts, label: string): void {
  assert.equal(layout.docOverflow, 0, `${label}: long tags cause no document overflow`)
  assert.equal(layout.bodyOverflow, 0, `${label}: long tags cause no body overflow`)
  for (const tag of layout.tags) {
    assert.equal(tag.icon.exists, true, `${label} long ${tag.kind}: keeps icon`)
    assert.ok(tag.icon.width >= 15.5 && tag.icon.width <= 16.5, `${label} long ${tag.kind}: icon not squeezed`)
    assert.ok(tag.rect.right <= layout.card.right + 0.5, `${label} long ${tag.kind}: tag stays inside card`)
    assert.ok(tag.iconClearOfText, `${label} long ${tag.kind}: icon clears text`)
  }
}

async function verifyDesktopLayout(page: PageContext, locale: "zh-CN" | "en-US", label: string): Promise<LayoutFacts> {
  const layout = await layoutFacts(page, RUN_ID)
  assertLayout(layout, locale, label, true)
  assertLongTags(await layoutFacts(page, LONG_ID), label)
  return layout
}

async function verifyDesktopHover(devtools: Devtools, page: PageContext, theme: "light" | "dark", locale: "zh-CN" | "en-US", label: string, shots: string[]): Promise<void> {
  const copy = COPY[locale]
  await hoverTag(devtools, page, RUN_ID, "role", copy.role, `${label} role`)
  const roleShot = path.join(SHOOT_DIR, `desktop-1280-${theme}-${locale}-role-tip.png`)
  await page.screenshot(roleShot)
  shots.push(roleShot)
  await hoverTag(devtools, page, RUN_ID, "machine", copy.machine, `${label} machine`)
  await hoverTag(devtools, page, RUN_ID, "cwd", copy.cwd, `${label} cwd`)
  await hoverTag(devtools, page, RUN_ID, "state", copy.state, `${label} state`)
  const stateShot = path.join(SHOOT_DIR, `desktop-1280-${theme}-${locale}-state-tip.png`)
  await page.screenshot(stateShot)
  shots.push(stateShot)
  await mouseMove(devtools, page, await blankPoint(page, RUN_ID))
  await waitTagTipHidden(page)
  const cleared = await page.evaluate<string>(`document.querySelector('#focus-panel .focus-item[data-focus-id="${RUN_ID}"] .focus-head-tags [data-tag-kind="state"]').getAttribute("aria-describedby") || ""`)
  assert.equal(cleared, "", `${label}: leaving tag clears aria-describedby`)
  await hoverTag(devtools, page, RUN_ID, "role", copy.role, `${label} second role`)
  await mouseMove(devtools, page, await cardTitlePoint(page, RUN_ID))
  await page.waitFor(`(() => { const tip = document.getElementById(${JSON.stringify(TITLE_TIP_ID)}); return Boolean(tip && !tip.hidden && tip.getBoundingClientRect().width > 0) })()`, 2500)
  const titleOpen = await tipFacts(page)
  assert.equal(titleOpen.visible, false, `${label}: title tooltip hides tag tooltip`)
  await pressEscape(devtools, page)
  await waitTagTipHidden(page)
}

async function verifyDesktopClick(devtools: Devtools, page: PageContext, copy: { role: { title: string } }, label: string): Promise<void> {
  await leftClick(devtools, page, await cardTagPoint(page, RUN_ID, "role"))
  const clicked = await interactionFacts(page, RUN_ID)
  assert.equal(clicked.tagTipVisible, true, `${label}: clicking a tag pins its explanation`)
  assert.equal(clicked.tagTipTitle, copy.role.title, `${label}: click pins role tooltip copy`)
  assert.equal(clicked.detailHidden, true, `${label}: clicking role tag never opens detail`)
  assert.equal(clicked.quoteHidden, true, `${label}: clicking role tag never opens quote menu`)
  assert.equal(clicked.docOverflow, 0, `${label}: pinned tooltip causes no overflow`)
  await leftClick(devtools, page, await outsidePoint(page))
  await waitTagTipHidden(page)
  const afterOutside = await interactionFacts(page, RUN_ID)
  assert.equal(afterOutside.roleDescribedBy, "", `${label}: outside click closes pinned tooltip`)
  assert.equal(afterOutside.detailHidden, true, `${label}: outside click keeps detail closed`)
}

async function verifyDesktopKeyboard(devtools: Devtools, page: PageContext, copy: { role: { title: string; desc: string } }, label: string): Promise<void> {
  await sleep(500)
  await page.evaluate(`document.querySelector('#focus-panel .focus-item[data-focus-id="${RUN_ID}"] .focus-title').focus()`)
  let active = await interactionFacts(page, RUN_ID)
  const trace = [active.activeClass]
  for (let index = 0; index < 8 && !(active.activeKind === "role" && active.activeCard === RUN_ID); index += 1) {
    await pressTab(devtools, page)
    active = await interactionFacts(page, RUN_ID)
    trace.push(active.activeClass)
  }
  assert.equal(active.activeKind, "role", `${label}: Tab reaches the role tag (${trace.join(" -> ")})`)
  assert.equal(active.activeCard, RUN_ID, `${label}: focus stays on the running card role tag`)
  assert.equal(active.activeFocusVisible, true, `${label}: keyboard focus shows focus-visible`)
  assert.ok(active.outlineStyle !== "none" && active.outlineWidth >= 1.5, `${label}: focused tag shows an outline`)
  const keyboardTip = await waitTagTip(page, copy.role)
  assertTipBox(keyboardTip, `${label} keyboard role`)
  assert.equal(active.roleDescribedBy, TIP_ID, `${label}: keyboard focus links role to tooltip`)
  await pressEscape(devtools, page)
  await waitTagTipHidden(page)
  assert.equal((await interactionFacts(page, RUN_ID)).roleDescribedBy, "", `${label}: Escape clears role aria-describedby`)
  await pressEnter(devtools, page)
  const pinned = await waitTagTip(page, copy.role)
  assertTipBox(pinned, `${label} Enter role`)
  await pressEscape(devtools, page)
  await waitTagTipHidden(page)
}

async function verifyDesktopStats(devtools: Devtools, page: PageContext, label: string): Promise<void> {
  await leftClick(devtools, page, await cardTagPoint(page, RUN_ID, "state"))
  await page.waitFor(`(() => { const tip = document.getElementById(${JSON.stringify(STATS_TIP_ID)}); return Boolean(tip && !tip.hidden && tip.getBoundingClientRect().width > 0) })()`, 2500)
  const stats = await interactionFacts(page, RUN_ID)
  assert.equal(stats.statsVisible, true, `${label}: state click still opens live stats`)
  assert.equal(stats.statsRows, 3, `${label}: state click keeps three live stat rows`)
  assert.equal(stats.statsDescribedBy, STATS_TIP_ID, `${label}: state click links stats tooltip`)
  assert.equal(stats.tagTipVisible, false, `${label}: state click hides tag tooltip`)
  assert.equal(stats.detailHidden, true, `${label}: state click never opens detail`)
  await leftClick(devtools, page, await outsidePoint(page))
  await page.waitFor(`(() => { const tip = document.getElementById(${JSON.stringify(STATS_TIP_ID)}); return Boolean(tip && tip.hidden) })()`, 2000)
}

async function verifyDesktopDetail(devtools: Devtools, page: PageContext, theme: "light" | "dark", locale: "zh-CN" | "en-US", label: string, shots: string[]): Promise<void> {
  const copy = COPY[locale]
  await page.evaluate(`(() => { document.querySelector('#focus-panel .focus-item[data-focus-id="${RUN_ID}"] .focus-detail-open').click(); return true })()`)
  await page.waitFor(`!document.getElementById("focus-detail").hidden && Boolean(document.querySelector("#focus-detail [data-tag-kind]"))`, 10_000)
  const detail = await page.evaluate<{ kinds: string[]; icons: number; overflow: number; badge: string; role: string }>(`(() => ({
    kinds: Array.from(document.querySelectorAll('#focus-detail [data-tag-kind]')).map((node) => String(node.dataset.tagKind || "")),
    icons: document.querySelectorAll('#focus-detail .focus-tag-icon').length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    badge: String(document.getElementById("focus-detail-badge")?.textContent || ""),
    role: String(document.querySelector("#focus-detail .focus-detail-role")?.textContent || ""),
  }))()`)
  assert.ok(detail.kinds.includes("role") && detail.kinds.includes("machine") && detail.kinds.includes("cwd"), `${label}: detail header tags reuse icons`)
  assert.equal(detail.icons, detail.kinds.length, `${label}: every detail header tag has an icon`)
  assert.equal(detail.overflow, 0, `${label}: detail header has no overflow`)
  assert.equal(detail.badge, locale === "zh-CN" ? "在跑" : "Running", `${label}: detail badge keeps its label`)
  assert.equal(detail.role, "CTRL 专家", `${label}: detail role keeps its label`)
  await mouseMove(devtools, page, await pointOf(page, "#focus-detail .focus-detail-role", 0.5, 0.5, false))
  const detailTip = await waitTagTip(page, copy.role)
  assertTipBox(detailTip, `${label} detail role`)
  const detailShot = path.join(SHOOT_DIR, `desktop-1280-${theme}-${locale}-detail-tip.png`)
  await page.screenshot(detailShot)
  shots.push(detailShot)
  await pressEscape(devtools, page)
  await waitTagTipHidden(page)
  await page.evaluate(`history.back()`)
  await page.waitFor(`Boolean(document.querySelector('#focus-panel .focus-item[data-focus-id="${RUN_ID}"]')) && document.getElementById("focus-detail").hidden`, 6000)
  await sleep(200)
}

async function verifyDesktopConfig(devtools: Devtools, url: string, theme: "light" | "dark", locale: "zh-CN" | "en-US"): Promise<string> {
  const label = `desktop 1280 ${theme} ${locale}`
  const from = devtools.events.length
  const page = await openConfigured(devtools, url, DESKTOP, theme, locale)
  const shots: string[] = []
  try {
    const layout = await verifyDesktopLayout(page, locale, label)
    await verifyDesktopHover(devtools, page, theme, locale, label, shots)
    if (theme === "light" && locale === "zh-CN") {
      const copy = COPY[locale]
      await verifyDesktopClick(devtools, page, copy, label)
      await verifyDesktopKeyboard(devtools, page, copy, label)
      await verifyDesktopStats(devtools, page, label)
      await verifyDesktopDetail(devtools, page, theme, locale, label, shots)
    }
    await page.screenshot(path.join(SHOOT_DIR, `desktop-1280-${theme}-${locale}.png`))
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label}: console has no errors`)
    return `${label}: ${layout.tags.length} tags, all icons 16px, tooltips pass`
  } finally {
    await page.close()
  }
}

async function verifyMobileConfig(devtools: Devtools, url: string, theme: "light" | "dark", locale: "zh-CN" | "en-US"): Promise<string> {
  const label = `mobile 390 ${theme} ${locale}`
  const from = devtools.events.length
  const page = await openConfigured(devtools, url, MOBILE, theme, locale)
  try {
    const layout = await layoutFacts(page, RUN_ID)
    assertLayout(layout, locale, label, true)
    assert.equal(layout.viewportWidth, 390, `${label}: viewport stays 390px`)
    const longLayout = await layoutFacts(page, LONG_ID)
    assert.equal(longLayout.docOverflow, 0, `${label}: long tags cause no mobile overflow`)
    for (const tag of longLayout.tags) {
      assert.equal(tag.icon.exists, true, `${label} long ${tag.kind}: icon exists`)
      assert.ok(tag.icon.width >= 15.5 && tag.icon.width <= 16.5, `${label} long ${tag.kind}: icon not squeezed on mobile`)
      assert.ok(tag.rect.right <= longLayout.card.right + 0.5, `${label} long ${tag.kind}: long tag stays inside card`)
      assert.ok(tag.iconClearOfText, `${label} long ${tag.kind}: long tag icon clears text`)
    }
    const copy = COPY[locale]
    const rolePoint = await cardTagPoint(page, RUN_ID, "role")
    await tap(devtools, page, rolePoint)
    const roleTip = await waitTagTip(page, copy.role)
    assertTipBox(roleTip, `${label} tap role`)
    const roleFacts = await interactionFacts(page, RUN_ID)
    assert.equal(roleFacts.roleDescribedBy, TIP_ID, `${label}: tap role sets aria-describedby`)
    assert.equal(roleFacts.tagTipClearOfRow, true, `${label}: role tooltip clears tag row`)
    assert.equal(roleFacts.detailHidden, true, `${label}: tap role never opens detail`)
    assert.equal(roleFacts.quoteHidden, true, `${label}: tap role never opens quote menu`)
    const tapShot = path.join(SHOOT_DIR, `mobile-390-${theme}-${locale}-role-tip.png`)
    await page.screenshot(tapShot)
    const outside = await outsidePoint(page)
    await tap(devtools, page, outside)
    await waitTagTipHidden(page)
    assert.equal((await interactionFacts(page, RUN_ID)).roleDescribedBy, "", `${label}: outside tap clears role aria-describedby`)
    assert.equal((await interactionFacts(page, RUN_ID)).detailHidden, true, `${label}: outside tap keeps detail closed`)
    const machinePoint = await cardTagPoint(page, RUN_ID, "machine")
    await touchStart(devtools, page, machinePoint)
    await sleep(650)
    const longTip = await waitTagTip(page, copy.machine)
    assertTipBox(longTip, `${label} long press machine`)
    const held = await interactionFacts(page, RUN_ID)
    assert.equal(held.tagTipTitle, copy.machine.title, `${label}: long press shows machine hint`)
    assert.equal(held.detailHidden, true, `${label}: long press never opens detail`)
    assert.equal(held.quoteHidden, true, `${label}: long press tag never opens quote menu`)
    const holdShot = path.join(SHOOT_DIR, `mobile-390-${theme}-${locale}-machine-longpress.png`)
    await page.screenshot(holdShot)
    await touchEnd(devtools, page)
    await sleep(180)
    const afterRelease = await interactionFacts(page, RUN_ID)
    assert.equal(afterRelease.tagTipVisible, true, `${label}: long press hint stays after release`)
    assert.equal(afterRelease.detailHidden, true, `${label}: long press release click never opens detail`)
    await tap(devtools, page, await outsidePoint(page))
    await waitTagTipHidden(page)
    const statePoint = await cardTagPoint(page, RUN_ID, "state")
    await tap(devtools, page, statePoint)
    await page.waitFor(`(() => { const tip = document.getElementById(${JSON.stringify(STATS_TIP_ID)}); return Boolean(tip && !tip.hidden && tip.getBoundingClientRect().width > 0) })()`, 2500)
    const stats = await interactionFacts(page, RUN_ID)
    assert.equal(stats.statsVisible, true, `${label}: tap state still opens live stats`)
    assert.equal(stats.statsRows, 3, `${label}: mobile state tap keeps three stat rows`)
    assert.equal(stats.statsDescribedBy, STATS_TIP_ID, `${label}: mobile state tap links stats`)
    assert.equal(stats.tagTipVisible, false, `${label}: mobile state tap hides tag tooltip`)
    assert.equal(stats.detailHidden, true, `${label}: mobile state tap never opens detail`)
    await tap(devtools, page, await outsidePoint(page))
    await page.waitFor(`(() => { const tip = document.getElementById(${JSON.stringify(STATS_TIP_ID)}); return Boolean(tip && tip.hidden) })()`, 2000)
    await page.evaluate(`(() => { const state = document.querySelector('#focus-panel .focus-item[data-focus-id="${RUN_ID}"] .focus-state'); state.focus(); return true })()`)
    await sleep(120)
    const focusedState = await tipFacts(page)
    assert.equal(focusedState.visible, false, `${label}: mobile state tap leaves no stuck tooltip`)
    await page.screenshot(path.join(SHOOT_DIR, `mobile-390-${theme}-${locale}.png`))
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label}: console has no errors`)
    return `${label}: 390x844 DPR3, 4 tags, tap/longpress tooltips pass`
  } finally {
    await page.close()
  }
}

function seedFocusRows(fixture: Fixture): void {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db)
  const now = Date.now()
  createActorFocus(db, {
    id: RUN_ID,
    title: "检查 Focus 卡片标签图标与悬浮提示",
    goal: "验证角色、机器、工作目录和状态标签都带图标，悬浮、键盘聚焦和触摸长按能解释含义。",
    cwd: "/root",
    sessionDir: path.join(fixture.root, "focus", RUN_ID),
    stages: ["查卡片标签与提示组件", "加图标与悬浮含义提示", "双端无障碍实测", "门禁验收并交付"],
    stageCurrent: "加图标与悬浮含义提示",
    roleId: "ctrl-expert",
    roleName: "CTRL 专家",
    machineId: "gpu-mach-1",
    machineName: "GPU",
    now: new Date(now - 374_000).toISOString(),
  })
  updateActorFocusStatus(db, RUN_ID, "running")
  createActorFocus(db, {
    id: LONG_ID,
    title: "长机器名与长工作目录也不能挤压标签图标",
    goal: "验证长角色、机器名和路径在 390 宽度下仍保持图标和省略截断，不产生水平溢出。",
    cwd: LONG_CWD,
    sessionDir: path.join(fixture.root, "focus", LONG_ID),
    stages: ["验证布局"],
    stageCurrent: "验证布局",
    roleId: "remote-infra-expert",
    roleName: LONG_ROLE,
    machineId: "gpu-mach-long-1",
    machineName: LONG_MACHINE,
    now: new Date(now - 120_000).toISOString(),
  })
  updateActorFocusStatus(db, LONG_ID, "running")
  recordLlmRequest(db, {
    id: `tags-${RUN_ID}`,
    ts: new Date().toISOString(),
    kind: "focus_actor",
    agentKind: "focus",
    focusId: RUN_ID,
    inputTokens: 12000,
    outputTokens: 345,
    totalTokens: 12345,
    durationMs: 374000,
    ok: true,
  })
}

test("focus card tags add icons and accessible hover focus and touch hints across themes locales and viewports", { timeout: 300_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-tag-tips-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-tag-tips-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-tag-tips-chrome-"))
  const running = await startServer({
    root,
    agent: "focus-tag-tips-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    focusRuntime: new FakeFocusActorRuntime(),
  })
  const port = await freePort()
  await mkdir(SHOOT_DIR, { recursive: true })
  const chrome = spawnChrome(profile, port, [
    "--hide-scrollbars",
    "--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4",
  ])
  let devtools: Devtools | null = null
  try {
    const fixture: Fixture = { root, workspace, profile, running }
    seedFocusRows(fixture)
    devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    const results: string[] = []
    for (const theme of ["light", "dark"] as const) {
      for (const locale of ["zh-CN", "en-US"] as const) {
        results.push(await verifyDesktopConfig(devtools, url, theme, locale))
      }
    }
    for (const theme of ["light", "dark"] as const) {
      for (const locale of ["zh-CN", "en-US"] as const) {
        results.push(await verifyMobileConfig(devtools, url, theme, locale))
      }
    }
    assert.equal(results.length, 8, "all desktop and mobile theme locale combinations passed")
  } finally {
    try {
      devtools?.close()
    } catch {}
    await closeChrome(chrome)
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
