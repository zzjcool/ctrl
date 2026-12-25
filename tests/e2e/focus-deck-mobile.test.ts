import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { markFocusDelivered } from "../../src/memory/focus-delivery.ts"
import { writeJobMeta } from "../../src/jobs/store.ts"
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

const RUN_ID = "foc-c3-mobile-run"
const DONE_ID = "foc-c3-mobile-done"
const BLOCKED_ID = "foc-c3-mobile-blocked"
const DROPPED_ID = "foc-c3-mobile-dropped"
const RUN_TITLE = "ctrl 手机端 Focus 详情复用公用抽屉框架并统一按钮体系与细节打磨，覆盖长标题、安全区与多状态回归"
const RUN_GOAL = "用户原话：手机上为什么不是公用抽屉的那个框架，里面的按钮样式有点问题，细节还需要仔细打磨。\n\n需要覆盖长文本折叠、触控 44、横向无溢出、亮暗对比、多 Tab 与字段抽屉。".repeat(4)
const STAGES = ["查现状", "落抽屉", "统按钮", "磨细节", "验四端", "上线"]
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

function parseRgb(color: string): [number, number, number] {
  const parts = (String(color).match(/[0-9.]+/g) ?? []).map(Number)
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0]
}

function luminance(color: string): number {
  const values = parseRgb(color).map((value) => {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]
}

function contrast(left: string, right: string): number {
  const a = luminance(left)
  const b = luminance(right)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

async function emulatePhone(devtools: Devtools, page: PageContext): Promise<void> {
  await devtools.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, page.sessionId)
  await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
}

async function openFocus(page: PageContext, id: string): Promise<void> {
  await page.evaluate(`(() => { location.hash = "#/focus/${id}"; return true })()`)
  await page.waitFor(`(() => { const d = document.getElementById("focus-detail"); return Boolean(d && !d.hidden && d.querySelector(".focus-deck") && !d.querySelector(".focus-detail-section-skeleton")) })()`, 20_000)
  await sleep(650)
}

async function pressEscape(page: PageContext): Promise<void> {
  const base = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown" }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, page.sessionId)
  await sleep(220)
}

interface ShellFacts {
  aside: { x: number; y: number; w: number; h: number; bottom: number; radius: string; position: string; paddingBottom: number }
  grip: { w: number; h: number; display: string }
  sideHead: { display: string; h: number }
  sideClose: { w: number; h: number; display: string }
  workHead: { display: string; y: number; h: number }
  workBack: { w: number; h: number; display: string }
  workName: string
  detailParent: string
  detailBack: string
  scroll: { x: number; y: number; w: number; h: number; bottom: number; scrollWidth: number; clientWidth: number; top: number }
  detail: { x: number; y: number; w: number; h: number; right: number; paddingBottom: number; overflowX: number }
  layout: string
  tab: string
  titleText: string
  titleClipped: boolean
  chipHeights: number[]
  chipRadii: string[]
  primaries: number
  buttonHeights: number[]
  buttonRadii: string[]
  buttonNonUnified: string[]
  smallControls: string[]
  clippedText: string[]
  overflow: { doc: number; body: number; detail: number; scroll: number }
  tabsBelowTopbar: boolean
  topbarPinned: boolean
  lastBottom: number
}

async function readShell(page: PageContext): Promise<ShellFacts> {
  return await page.evaluate<ShellFacts>(`(() => {
    const q = (s) => document.querySelector(s)
    const rect = (el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, bottom: b.bottom, right: b.right } }
    const css = (el) => getComputedStyle(el)
    const aside = q("#aside")
    const scroll = q(".aside-scroll")
    const detail = q("#focus-detail")
    const workHead = q(".work-head")
    const sideHead = q(".side-head")
    const grip = q(".sheet-grip")
    const sideClose = q("#side-close")
    const workBack = q("#work-back")
    const ab = rect(aside)
    const sb = rect(scroll)
    const db = rect(detail)
    const vb = rect(workBack)
    const visible = (el) => { const s = css(el); const b = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && b.width > 0 && b.height > 0 && el.getClientRects().length > 0 }
    const controls = [...detail.querySelectorAll("button, a[href], input, summary")].filter((el) => visible(el) && !el.closest(".focus-md"))
    const buttons = controls.filter((el) => el.tagName === "BUTTON")
    const nonUnified = buttons.filter((el) => !el.classList.contains("focus-deck-tab") && !el.classList.contains("focus-stage-seg") && !el.classList.contains("focus-worker-row") && !el.classList.contains("c-btn")).map((el) => String(el.className))
    const small = controls.filter((el) => { const b = el.getBoundingClientRect(); return b.height < 43.5 || (b.width < 43.5 && el.tagName !== "SUMMARY" && el.tagName !== "INPUT") }).map((el) => ({ cls: String(el.className).slice(0, 40), text: String(el.textContent || "").trim().slice(0, 16), w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) }))
    const clipped = [...detail.querySelectorAll("*")].filter((el) => {
      if (["IMG", "SVG", "CANVAS", "INPUT", "TEXTAREA", "SUMMARY"].includes(el.tagName)) return false
      if (!visible(el)) return false
      const s = css(el)
      if (s.overflowX === "auto" || s.overflowX === "scroll") return false
      return el.scrollWidth > el.clientWidth + 1 && String(el.textContent || "").trim() !== ""
    }).map((el) => ({ cls: String(el.className || "").slice(0, 45), text: String(el.textContent || "").trim().slice(0, 26) })).slice(0, 10)
    const title = q("#focus-detail-title")
    const chipHeights = [...detail.querySelectorAll(".focus-detail-badge, .focus-detail-role")].map((el) => Math.round(el.getBoundingClientRect().height))
    const chipRadii = [...detail.querySelectorAll(".focus-detail-badge, .focus-detail-role")].map((el) => css(el).borderRadius)
    const btnList = buttons.filter((el) => el.classList.contains("c-btn"))
    const topbar = q("#focus-deck-top")
    const tabs = q(".focus-deck-tabs")
    const topbarRect = topbar ? rect(topbar) : null
    const tabsRect = tabs ? rect(tabs) : null
    const last = [...detail.querySelectorAll(".fd-receipt, .focus-detail-progress, .fd-controls, .fd-talk")].pop()
    return {
      aside: { ...ab, radius: css(aside).borderTopLeftRadius, position: css(aside).position, paddingBottom: parseFloat(css(aside).paddingBottom || "0") },
      grip: { w: grip ? grip.getBoundingClientRect().width : 0, h: grip ? grip.getBoundingClientRect().height : 0, display: grip ? css(grip).display : "none" },
      sideHead: { display: css(sideHead).display, h: sideHead.getBoundingClientRect().height },
      sideClose: { ...rect(sideClose), display: css(sideClose).display },
      workHead: { display: css(workHead).display, y: workHead.getBoundingClientRect().y, h: workHead.getBoundingClientRect().height },
      workBack: { ...vb, display: css(workBack).display },
      workName: String(q("#work-name")?.textContent || ""),
      detailParent: detail.parentElement?.parentElement?.parentElement?.parentElement?.parentElement?.className || "",
      detailBack: css(q(".focus-deck-back")).display,
      scroll: { ...sb, scrollWidth: scroll.scrollWidth, clientWidth: scroll.clientWidth, top: scroll.scrollTop },
      detail: { ...db, paddingBottom: parseFloat(css(detail).paddingBottom || "0"), overflowX: css(detail).overflowX },
      layout: detail.dataset.layout || "",
      tab: detail.dataset.tab || "",
      titleText: String(title?.textContent || ""),
      titleClipped: title ? title.scrollWidth > title.clientWidth + 1 : true,
      chipHeights,
      chipRadii,
      primaries: [...detail.querySelectorAll(".c-btn.is-primary")].filter(visible).length,
      buttonHeights: btnList.map((el) => Math.round(el.getBoundingClientRect().height)),
      buttonRadii: [...new Set(btnList.map((el) => css(el).borderRadius))],
      buttonNonUnified: nonUnified,
      smallControls: small,
      clippedText: clipped,
      overflow: {
        doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        body: document.body.scrollWidth - document.body.clientWidth,
        detail: detail.scrollWidth - detail.clientWidth,
        scroll: scroll.scrollWidth - scroll.clientWidth,
      },
      tabsBelowTopbar: Boolean(topbarRect && tabsRect && tabsRect.y >= topbarRect.bottom - 1.5),
      topbarPinned: Boolean(topbarRect && Math.abs(topbarRect.y - sb.y) <= 1.5),
      lastBottom: last ? last.getBoundingClientRect().bottom : 0,
    }
  })()`)
}

async function readLayoutHygiene(page: PageContext): Promise<any> {
  return await page.evaluate<any>(`(() => {
    const detail = document.getElementById("focus-detail")
    const css = (el) => getComputedStyle(el)
    const visible = (el) => { const s = css(el); const r = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0 && el.getClientRects().length > 0 }
    const rect = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) } }
    const isCard = (el) => {
      if (!visible(el)) return false
      if (["BUTTON", "A", "INPUT", "TEXTAREA", "SELECT", "SUMMARY", "LABEL", "IMG", "SVG"].includes(el.tagName)) return false
      if (String(el.className || "").match(/badge|chip|role|skeleton|worker-dot|c-btn|focus-deck-tab|focus-stage-seg/)) return false
      const s = css(el); const r = el.getBoundingClientRect()
      if (r.height < 20 || r.width < 20) return false
      const rad = parseFloat(s.borderTopLeftRadius); const bw = parseFloat(s.borderTopWidth)
      const opaque = s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent"
      return (bw > 0 && rad >= 6) || (opaque && rad >= 6)
    }
    const cards = [...detail.querySelectorAll("*")].filter(isCard)
    const nested = cards.filter((el) => { let p = el.parentElement; while (p && p !== detail) { if (isCard(p)) return true; p = p.parentElement } return false }).map((el) => String(el.className || el.tagName))
    const blank = cards.filter((el) => String(el.textContent || "").trim() === "").map((el) => String(el.className || el.tagName))
    const underlines = [...detail.querySelectorAll("button")].filter(visible).filter((el) => el.classList.contains("c-btn") && css(el).textDecorationLine !== "none").map((el) => String(el.className))
    const stats = [...detail.querySelectorAll(".fd-stat")].filter(visible).map((el) => ({ bg: css(el).backgroundColor, radius: css(el).borderTopLeftRadius, borderLeft: css(el).borderLeftWidth }))
    const workers = detail.querySelector(".focus-detail-workers")
    const slot = workers ? workers.closest(".fd-workers-slot") : null
    const rows = [...detail.querySelectorAll(".focus-worker-row")].filter(visible).map((row) => ({
      rect: rect(row), columns: css(row).gridTemplateColumns, align: css(row).alignItems, gap: css(row).columnGap,
      kids: [...row.children].map((child) => ({ cls: String(child.className), rect: rect(child), line: css(child).lineHeight, font: css(child).fontSize, radius: css(child).borderTopLeftRadius })),
    }))
    const rowList = detail.querySelector(".focus-worker-rows")
    const scroll = document.querySelector(".aside-scroll")
    return {
      nested, blank, underlines,
      statsFlat: stats.every((s) => s.bg === "rgba(0, 0, 0, 0)" && s.radius === "0px"),
      worker: workers && visible(workers) ? { border: css(workers).borderTopWidth, padding: css(workers).paddingTop, radius: css(workers).borderTopLeftRadius, slotBorder: slot ? css(slot).borderTopWidth : null, slotRadius: slot ? css(slot).borderTopLeftRadius : null, listRail: rowList ? css(rowList).borderLeftWidth : null } : null,
      rows,
      scrollbar: scroll ? css(scroll).scrollbarWidth : null,
      detailPadBottom: parseFloat(css(detail).paddingBottom || "0"),
    }
  })()`)
}

function assertCardHygiene(clean: any, label: string): void {
  assert.deepEqual(clean.nested, [], `${label} has no nested card frames: ${JSON.stringify(clean.nested)}`)
  assert.deepEqual(clean.blank, [], `${label} has no blank frames: ${JSON.stringify(clean.blank)}`)
  assert.deepEqual(clean.underlines, [], `${label} buttons have no legacy underlines: ${JSON.stringify(clean.underlines)}`)
  assert.equal(clean.statsFlat, true, `${label} telemetry stats are a flat hairline grid`)
  assert.ok(clean.detailPadBottom >= 16, `${label} detail keeps bottom safe breathing room`)
}

function assertWorkerAlignment(clean: any, label: string): void {
  assert.ok(clean.worker, `${label} shows the worker panel`)
  assert.equal(clean.worker.border, "0px", `${label} worker section has no nested border`)
  assert.equal(clean.worker.padding, "0px", `${label} worker section has no nested padding`)
  assert.equal(clean.worker.radius, "0px", `${label} worker section has no nested radius`)
  assert.equal(clean.worker.slotBorder, "1px", `${label} worker slot keeps the single outer frame`)
  assert.equal(clean.worker.slotRadius, "16px", `${label} worker slot keeps the 16px card radius`)
  assert.equal(clean.worker.listRail, "0px", `${label} worker list has no vertical rail`)
  assert.ok(clean.rows.length >= 4, `${label} renders seeded worker rows, got ${clean.rows.length}`)
  const columns = clean.rows[0].columns
  assert.ok(columns.startsWith("8px 48px 60px"), `${label} worker columns are fixed: ${columns}`)
  const xs = { id: new Set<number>(), state: new Set<number>(), task: new Set<number>() }
  let wrapped = false
  for (const row of clean.rows) {
    assert.equal(row.columns, columns, `${label} all worker rows share column widths`)
    assert.equal(row.align, "start", `${label} worker row aligns children to the first line`)
    assert.ok(row.rect.h >= 44, `${label} worker row reaches 44px`)
    assert.equal(row.kids.length, 4, `${label} worker row has dot/id/state/task`)
    const [dot, id, state, task] = row.kids
    assert.ok(id.cls.includes("focus-worker-id") && state.cls.includes("focus-worker-state") && task.cls.includes("focus-worker-task"), `${label} worker child roles stay stable`)
    for (const cell of [id, state, task]) {
      assert.equal(cell.line, "20px", `${label} worker text shares a 20px line box`)
      assert.ok(Math.abs(cell.rect.y - id.rect.y) <= 0.75, `${label} worker first lines share y (${JSON.stringify(cell.rect)} vs ${JSON.stringify(id.rect)})`)
    }
    assert.ok(Math.abs((dot.rect.y + dot.rect.h / 2) - (id.rect.y + 10)) <= 2.5, `${label} dot centers on the first text line`)
    assert.ok(task.rect.h > 20, `${label} long worker task wraps to multiple lines`)
    wrapped = true
    xs.id.add(id.rect.x)
    xs.state.add(state.rect.x)
    xs.task.add(task.rect.x)
    assert.ok(task.rect.right <= row.rect.right + 1, `${label} worker task stays inside the row`)
  }
  assert.ok(wrapped, `${label} worker rows include a wrapped long task`)
  assert.equal(xs.id.size, 1, `${label} worker id x is identical across rows: ${[...xs.id]}`)
  assert.equal(xs.state.size, 1, `${label} worker state x is identical across rows: ${[...xs.state]}`)
  assert.equal(xs.task.size, 1, `${label} worker task x is identical across rows: ${[...xs.task]}`)
}

async function readContrast(page: PageContext): Promise<Array<{ label: string; ratio: number }>> {
  return await page.evaluate<Array<{ label: string; ratio: number }>>(`(() => {
    const parse = (value) => { const m = String(value).match(/[0-9.]+/g); return (m || []).map(Number) }
    const lum = (rgb) => { const v = rgb.slice(0, 3).map((n) => { const c = n / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4) }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2] }
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
    const bgOf = (el) => {
      let node = el
      while (node) {
        const c = parse(getComputedStyle(node).backgroundColor)
        if (c.length >= 3 && (c.length === 3 || (c[3] ?? 1) > 0.5)) return c
        node = node.parentElement
      }
      return [255, 255, 255]
    }
    const samples = [
      ["title", "#focus-detail-title"],
      ["primary", ".focus-deck-primary"],
      ["secondary", ".focus-deck-actions .c-btn.is-secondary, .fd-receipt-btn"],
      ["quiet", ".focus-deck-top .c-btn.is-quiet"],
      ["tab", ".focus-deck-tab[aria-selected='true']"],
      ["tab-idle", ".focus-deck-tab[aria-selected='false']"],
      ["chip", ".focus-detail-badge"],
      ["meta", ".focus-deck-meta-key"],
    ]
    const out = []
    for (const [label, selector] of samples) {
      const el = document.querySelector(selector)
      if (!el) continue
      const visible = getComputedStyle(el).display !== "none" && el.getClientRects().length > 0
      if (!visible) continue
      const fg = parse(getComputedStyle(el).color)
      out.push({ label, ratio: ratio(fg, bgOf(el)) })
    }
    return out
  })()`)
}

async function auditTabs(page: PageContext, label: string): Promise<void> {
  for (const tab of ["deliver", "evidence", "talk", "run"]) {
    await page.evaluate(`document.querySelector(".focus-deck-tab[data-tab='${tab}']").click(); true`)
    await sleep(220)
    const facts = await readShell(page)
    assert.deepEqual(facts.overflow, { doc: 0, body: 0, detail: 0, scroll: 0 }, `${label} ${tab} has no horizontal overflow: ${JSON.stringify(facts.overflow)}`)
    assert.equal(facts.titleClipped, false, `${label} ${tab} title is not clipped`)
    assert.deepEqual(facts.buttonNonUnified, [], `${label} ${tab} buttons use the shared c-btn system: ${JSON.stringify(facts.buttonNonUnified)}`)
    assert.deepEqual(facts.smallControls, [], `${label} ${tab} touch controls reach 44px: ${JSON.stringify(facts.smallControls)}`)
    assert.deepEqual(facts.clippedText, [], `${label} ${tab} text is not clipped: ${JSON.stringify(facts.clippedText)}`)
    assert.ok(facts.primaries <= 1, `${label} ${tab} shows at most one primary action, got ${facts.primaries}`)
    assert.ok(facts.buttonRadii.every((value) => value === "8px"), `${label} ${tab} buttons share the 8px radius: ${JSON.stringify(facts.buttonRadii)}`)
    assert.ok(facts.buttonHeights.every((value) => value >= 44), `${label} ${tab} buttons meet 44px touch height: ${JSON.stringify(facts.buttonHeights)}`)
    const clean = await readLayoutHygiene(page)
    assertCardHygiene(clean, `${label} ${tab}`)
    if (tab === "run" && clean.rows.length > 0) assertWorkerAlignment(clean, `${label} ${tab}`)
  }
}

function assertPhoneShell(initial: ShellFacts, label: string): void {
  assert.equal(initial.aside.position, "fixed", `${label} uses the shared fixed sheet`)
  assert.equal(Math.round(initial.aside.bottom), 844, `${label} sheet sits on the bottom edge`)
  assert.ok(initial.aside.y > 80, `${label} sheet is not a full-screen page: y=${initial.aside.y}`)
  assert.ok(initial.aside.h < 844, `${label} sheet keeps the shared 80dvh height: h=${initial.aside.h}`)
  assert.equal(initial.aside.radius, "20px", `${label} sheet keeps the shared top radius`)
  assert.ok(initial.aside.paddingBottom >= 4, `${label} sheet keeps safe-area bottom padding`)
  assert.ok(initial.grip.w > 20 && initial.grip.h > 0 && initial.grip.display !== "none", `${label} shared sheet grip is visible`)
  assert.equal(initial.sideHead.display, "flex", `${label} shared side head is visible`)
  assert.ok(initial.sideClose.w >= 44 && initial.sideClose.h >= 44 && initial.sideClose.display !== "none", `${label} shared close button is visible and 44px`)
  assert.equal(initial.workHead.display, "flex", `${label} shared work head is visible`)
  assert.ok(initial.workBack.w >= 44 && initial.workBack.h >= 44 && initial.workBack.display !== "none", `${label} shared back button is visible and 44px`)
  assert.equal(initial.workName, "Focus 详情", `${label} shared work head names Focus detail`)
  assert.equal(initial.detailBack, "none", `${label} detail topbar does not duplicate the back button`)
  assert.equal(initial.layout, "narrow", `${label} detail uses narrow layout`)
  assert.equal(initial.tab, "deliver", `${label} deep link starts on deliver tab`)
  assert.deepEqual(initial.overflow, { doc: 0, body: 0, detail: 0, scroll: 0 }, `${label} overflow stays zero: ${JSON.stringify(initial.overflow)}`)
  assert.equal(initial.titleClipped, false, `${label} long title is not clipped`)
  assert.ok(initial.chipHeights.every((value) => value === 24), `${label} status and role chips keep 24px height: ${JSON.stringify(initial.chipHeights)}`)
  assert.ok(initial.chipRadii.every((value) => value === "8px"), `${label} chips are not pills: ${JSON.stringify(initial.chipRadii)}`)
  assert.ok(initial.detail.paddingBottom >= 16, `${label} detail keeps bottom breathing room`)
}

function assertContrastSamples(samples: Array<{ label: string; ratio: number }>, label: string, requirePrimary: boolean): void {
  if (requirePrimary) assert.ok(samples.some((sample) => sample.label === "primary"), `${label} contrast includes the primary action`)
  assert.ok(samples.length >= 3, `${label} contrast samples were collected`)
  for (const sample of samples) assert.ok(sample.ratio >= 4.5, `${label} ${sample.label} contrast ${sample.ratio.toFixed(2)} >= 4.5`)
}

function phoneDrawerFacts(page: PageContext): Promise<any> {
  return page.evaluate<any>(`(() => {
    const d = document.querySelector(".fd-drawer")
    const panel = document.getElementById("page")
    const b = d.getBoundingClientRect()
    const close = d.querySelector(".fd-drawer-close")
    const input = d.querySelector(".fd-search-input")
    const visible = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0 && el.getClientRects().length > 0 }
    const buttons = [...d.querySelectorAll("button")].filter(visible)
    const clipped = [...d.querySelectorAll("*")].filter((el) => {
      if (["IMG", "SVG", "CANVAS", "INPUT", "SUMMARY"].includes(el.tagName)) return false
      if (!visible(el)) return false
      const s = getComputedStyle(el)
      if (s.overflowX === "auto" || s.overflowX === "scroll") return false
      return el.scrollWidth > el.clientWidth + 1 && String(el.textContent || "").trim() !== ""
    }).map((el) => String(el.className || "")).slice(0, 8)
    return {
      x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height),
      role: d.getAttribute("role"), modal: d.getAttribute("aria-modal"), labelled: d.getAttribute("aria-labelledby"),
      titleExists: Boolean(document.getElementById(d.getAttribute("aria-labelledby") || "")),
      fields: d.querySelectorAll(".fd-field[data-field]").length,
      extras: d.querySelectorAll(".fd-field").length - d.querySelectorAll(".fd-field[data-field]").length,
      pageInert: panel.inert === true,
      closeW: Math.round(close.getBoundingClientRect().width), closeH: Math.round(close.getBoundingClientRect().height),
      inputH: Math.round(input.getBoundingClientRect().height), inputFont: parseFloat(getComputedStyle(input).fontSize),
      nonUnified: buttons.filter((el) => !el.classList.contains("c-btn")).map((el) => String(el.className)),
      small: buttons.filter((el) => el.getBoundingClientRect().height < 43.5 || el.getBoundingClientRect().width < 43.5).map((el) => String(el.className)),
      radii: [...new Set(buttons.filter((el) => el.classList.contains("c-btn")).map((el) => getComputedStyle(el).borderRadius))],
      clipped,
      overflow: d.scrollWidth - d.clientWidth,
    }
  })()`)
}

async function verifyPhoneDrawer(devtools: Devtools, page: PageContext, label: string, from: number): Promise<void> {
  await page.evaluate(`document.querySelector(".focus-deck-tab[data-tab='deliver']").click(); true`)
  await sleep(200)
  await page.evaluate(`(() => { const b = [...document.querySelectorAll(".focus-deck-fields-open")].find((n) => n.getClientRects().length > 0); b.click(); return true })()`)
  await page.waitFor(`Boolean(document.querySelector(".fd-drawer"))`, 5_000)
  await sleep(260)
  const drawer = await phoneDrawerFacts(page)
  assert.equal(drawer.role, "dialog", `${label} fields drawer is a dialog`)
  assert.equal(drawer.modal, "true", `${label} fields drawer is modal`)
  assert.equal(drawer.titleExists, true, `${label} fields drawer has a label`)
  assert.equal(drawer.fields, 64, `${label} fields drawer keeps all 64 canonical fields`)
  assert.equal(drawer.extras, 10, `${label} fields drawer keeps the extra rows`)
  assert.equal(drawer.pageInert, true, `${label} background page is inert behind the drawer`)
  assert.equal(drawer.x, 0, `${label} drawer fills the phone width from the left`)
  assert.equal(drawer.w, 390, `${label} drawer covers 390px`)
  assert.equal(drawer.h, 844, `${label} drawer covers the full viewport height`)
  assert.ok(drawer.closeW >= 44 && drawer.closeH >= 44, `${label} drawer close is 44px`)
  assert.ok(drawer.inputH >= 44 && drawer.inputFont >= 16, `${label} drawer search is touch-safe and zoom-safe`)
  assert.deepEqual(drawer.nonUnified, [], `${label} drawer buttons use c-btn: ${JSON.stringify(drawer.nonUnified)}`)
  assert.deepEqual(drawer.small, [], `${label} drawer buttons reach 44px: ${JSON.stringify(drawer.small)}`)
  assert.ok(drawer.radii.every((value: string) => value === "8px"), `${label} drawer buttons share 8px radius: ${JSON.stringify(drawer.radii)}`)
  assert.deepEqual(drawer.clipped, [], `${label} drawer fields are not clipped: ${JSON.stringify(drawer.clipped)}`)
  assert.equal(drawer.overflow, 0, `${label} drawer does not overflow horizontally`)
  await page.evaluate(`(() => { const input = document.querySelector(".fd-search-input"); input.value = "goal"; input.dispatchEvent(new Event("input", { bubbles: true })); return true })()`)
  await sleep(180)
  const filtered = await page.evaluate<number>(`[...document.querySelectorAll(".fd-drawer .fd-field")].filter((el) => el.getClientRects().length > 0).length`)
  assert.ok(filtered > 0 && filtered < 64, `${label} drawer search filters fields, got ${filtered}`)
  await pressEscape(page)
  await page.waitFor(`!document.querySelector(".fd-drawer")`, 5_000)
  const closed = await page.evaluate<any>(`({ inert: document.getElementById("page").inert, active: String(document.activeElement?.className || ""), detailHidden: document.getElementById("focus-detail").hidden, expanded: document.querySelector(".focus-deck-fields-open:not([hidden])")?.getAttribute("aria-expanded") })`)
  assert.equal(closed.inert, false, `${label} closing drawer restores page interactivity`)
  assert.equal(closed.detailHidden, false, `${label} closing drawer keeps the focus detail open`)
  assert.ok(closed.active.includes("focus-deck-fields-open"), `${label} closing drawer returns focus to fields trigger: ${closed.active}`)
  assert.equal(closed.expanded, "false", `${label} fields trigger resets aria-expanded`)
  await page.evaluate(`document.getElementById("work-back").click(); true`)
  await page.waitFor(`document.getElementById("focus-detail").hidden === true`, 5_000)
  await sleep(200)
  const listShown = await page.evaluate<any>(`({ list: !document.getElementById("focus-panel").hidden, hash: location.hash })`)
  assert.equal(listShown.list, true, `${label} shared back button returns to the focus list`)
  assert.ok(String(listShown.hash).startsWith("#/focus"), `${label} back restores the focus list address`)
  assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
}

async function verifyPhone(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const label = `phone ${theme}`
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE, theme)
  try {
    await emulatePhone(devtools, page)
    await openFocus(page, RUN_ID)
    assertPhoneShell(await readShell(page), label)
    assertContrastSamples(await readContrast(page), `${label} deliver`, true)
    await auditTabs(page, label)
    await page.evaluate(`document.querySelector(".focus-deck-tab[data-tab='run']").click(); true`)
    await sleep(220)
    await page.evaluate(`(() => { const sc = document.querySelector(".aside-scroll"); sc.scrollTop = 300; return true })()`)
    await sleep(260)
    const sticky = await readShell(page)
    assert.equal(sticky.topbarPinned, true, `${label} detail topbar stays pinned inside the shared sheet`)
    assert.equal(sticky.tabsBelowTopbar, true, `${label} tab strip stays below the pinned topbar`)
    const clean = await readLayoutHygiene(page)
    assert.equal(clean.scrollbar, "none", `${label} hides the mobile sheet scrollbar`)
    assertCardHygiene(clean, `${label} run`)
    await page.evaluate(`(() => { const sc = document.querySelector(".aside-scroll"); sc.scrollTop = sc.scrollHeight; return true })()`)
    await sleep(260)
    const bottom = await readShell(page)
    assert.ok(bottom.lastBottom <= bottom.scroll.bottom + 1, `${label} last card clears the sheet bottom: ${bottom.lastBottom} > ${bottom.scroll.bottom}`)
    assertContrastSamples(await readContrast(page), `${label} run`, false)
    await verifyPhoneDrawer(devtools, page, label, from)
  } finally {
    await page.close()
  }
}

async function verifyStates(devtools: Devtools, url: string): Promise<void> {
  for (const [id, label] of [[DONE_ID, "done"], [BLOCKED_ID, "blocked"], [DROPPED_ID, "dropped"]] as const) {
    const page = await openPage(devtools, url, MOBILE, "light")
    try {
      await emulatePhone(devtools, page)
      await openFocus(page, id)
      const facts = await readShell(page)
      assert.equal(facts.aside.position, "fixed", `${label} uses the shared sheet`)
      assert.ok(facts.aside.y > 80 && facts.aside.h < 844, `${label} keeps the shared sheet height`)
      assert.equal(facts.workHead.display, "flex", `${label} shows the shared work head`)
      assert.equal(facts.detailBack, "none", `${label} hides the duplicate detail back`)
      assert.deepEqual(facts.overflow, { doc: 0, body: 0, detail: 0, scroll: 0 }, `${label} has no overflow`)
      await auditTabs(page, label)
    } finally {
      await page.close()
    }
  }
}

async function verifyListRestore(devtools: Devtools, url: string): Promise<void> {
  const label = "phone list restore"
  const page = await openPage(devtools, `${url}#/focus`, MOBILE, "light")
  try {
    await emulatePhone(devtools, page)
    await page.waitFor(`Boolean(document.querySelector("#focus-panel li.focus-item[data-id='${RUN_ID}']") || document.querySelector(".focus-item"))`, 20_000)
    await sleep(500)
    const listBefore = await page.evaluate<any>(`(() => { const sc = document.querySelector(".aside-scroll"); return { scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight, detailHidden: document.getElementById("focus-detail").hidden } })()`)
    assert.equal(listBefore.detailHidden, true, `${label} starts on the list`)
    assert.ok(listBefore.scrollHeight > listBefore.clientHeight + 60, `${label} list is scrollable: ${listBefore.scrollHeight}/${listBefore.clientHeight}`)
    const target = await page.evaluate<any>(`(() => {
      const sc = document.querySelector(".aside-scroll")
      sc.scrollTop = 80
      const row = document.querySelector("#focus-panel li.focus-item[data-id='${RUN_ID}']") || document.querySelector("#focus-panel li.focus-item")
      return { top: sc.scrollTop, clicked: Boolean(row), id: row ? row.dataset.id : "" }
    })()`)
    assert.equal(target.clicked, true, `${label} list row exists`)
    assert.equal(target.id, RUN_ID, `${label} running focus row exists`)
    await page.evaluate(`(() => { const row = document.querySelector("#focus-panel li.focus-item[data-id='${RUN_ID}']"); row.click(); return true })()`)
    await page.waitFor(`(() => { const d = document.getElementById("focus-detail"); return Boolean(d && !d.hidden && d.querySelector(".focus-deck")) })()`, 20_000)
    await sleep(450)
    const opened = await page.evaluate<any>(`(() => { const sc = document.querySelector(".aside-scroll"); return { top: sc.scrollTop, layout: document.getElementById("focus-detail").dataset.layout, backDisplay: getComputedStyle(document.querySelector(".focus-deck-back")).display } })()`)
    assert.equal(opened.layout, "narrow", `${label} detail uses narrow layout`)
    assert.equal(opened.backDisplay, "none", `${label} detail relies on the shared back`)
    assert.ok(opened.top <= 1, `${label} detail opens at the top, got ${opened.top}`)
    await page.evaluate(`document.querySelector(".focus-deck-tab[data-tab='run']").click(); true`)
    await sleep(200)
    await page.evaluate(`(() => { const sc = document.querySelector(".aside-scroll"); sc.scrollTop = 160; sc.dispatchEvent(new Event("scroll")); return true })()`)
    await sleep(200)
    await page.evaluate(`document.getElementById("work-back").click(); true`)
    await page.waitFor(`document.getElementById("focus-detail").hidden === true`, 5_000)
    await sleep(300)
    const returned = await page.evaluate<any>(`(() => { const sc = document.querySelector(".aside-scroll"); return { top: sc.scrollTop, list: !document.getElementById("focus-panel").hidden, hash: location.hash } })()`)
    assert.equal(returned.list, true, `${label} back shows the list again`)
    assert.ok(Math.abs(returned.top - 80) <= 2, `${label} back restores the list scroll (${returned.top})`)
    assert.ok(String(returned.hash).startsWith("#/focus"), `${label} back restores the list hash (${returned.hash})`)
    await page.evaluate(`(() => { const row = document.querySelector("#focus-panel li.focus-item[data-id='${RUN_ID}']"); row.click(); return true })()`)
    await page.waitFor(`(() => { const d = document.getElementById("focus-detail"); return Boolean(d && !d.hidden && d.querySelector(".focus-deck")) })()`, 20_000)
    await sleep(420)
    const reopened = await page.evaluate<any>(`(() => { const d = document.getElementById("focus-detail"); const sc = document.querySelector(".aside-scroll"); return { tab: d.dataset.tab, top: sc.scrollTop, selected: d.querySelector(".focus-deck-tab[aria-selected='true']")?.dataset.tab || "" } })()`)
    assert.equal(reopened.tab, "run", `${label} reopening remembers the selected tab`)
    assert.equal(reopened.selected, "run", `${label} tab strip matches the remembered tab`)
    assert.ok(Math.abs(reopened.top - 160) <= 2, `${label} reopening restores the detail scroll (${reopened.top})`)
  } finally {
    await page.close()
  }
}

async function verifyDesktop(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const label = `desktop ${theme}`
  const from = devtools.events.length
  const page = await openPage(devtools, `${url}#/focus/${RUN_ID}`, DESKTOP, theme)
  try {
    await page.waitFor(`(() => { const d = document.getElementById("focus-detail"); return Boolean(d && !d.hidden && d.querySelector(".focus-deck")) })()`, 20_000)
    await sleep(700)
    const facts = await page.evaluate<any>(`(() => {
      const q = (s) => document.querySelector(s)
      const css = (el) => getComputedStyle(el)
      const detail = q("#focus-detail")
      const visible = (el) => { const s = css(el); const b = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && b.width > 0 && b.height > 0 && el.getClientRects().length > 0 }
      const buttons = [...detail.querySelectorAll("button")].filter(visible)
      const nonUnified = buttons.filter((el) => !el.classList.contains("focus-deck-tab") && !el.classList.contains("focus-stage-seg") && !el.classList.contains("focus-worker-row") && !el.classList.contains("c-btn")).map((el) => String(el.className))
      const cbtns = buttons.filter((el) => el.classList.contains("c-btn"))
      return {
        workHead: css(q(".work-head")).display,
        detailBack: css(q(".focus-deck-back")).display,
        asidePosition: css(q("#aside")).position,
        ribbon: Boolean(q(".focus-ribbon")),
        tabs: document.querySelectorAll(".focus-deck-tab").length,
        fields: document.querySelectorAll(".fd-field").length,
        primaries: [...detail.querySelectorAll(".c-btn.is-primary")].filter(visible).length,
        nonUnified,
        heights: cbtns.map((el) => Math.round(el.getBoundingClientRect().height)),
        radii: [...new Set(cbtns.map((el) => css(el).borderRadius))],
        shadow: [...new Set(cbtns.map((el) => css(el).boxShadow))],
        gradients: [...new Set(cbtns.map((el) => css(el).backgroundImage))],
        overflow: {
          doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          body: document.body.scrollWidth - document.body.clientWidth,
          detail: detail.scrollWidth - detail.clientWidth,
        },
        detailWidth: Math.round(detail.getBoundingClientRect().width),
        titleClipped: q("#focus-detail-title").scrollWidth > q("#focus-detail-title").clientWidth + 1,
      }
    })()`)
    assert.equal(facts.workHead, "none", `${label} desktop hides the phone work head`)
    assert.notEqual(facts.detailBack, "none", `${label} desktop shows the detail back button`)
    assert.notEqual(facts.asidePosition, "fixed", `${label} desktop keeps the sidebar in flow`)
    assert.equal(facts.ribbon, true, `${label} keeps the ribbon`)
    assert.equal(facts.tabs, 4, `${label} keeps the four detail tabs`)
    assert.equal(facts.primaries, 1, `${label} shows one primary action`)
    assert.deepEqual(facts.nonUnified, [], `${label} desktop buttons use c-btn: ${JSON.stringify(facts.nonUnified)}`)
    assert.ok(facts.heights.every((value: number) => [32, 36, 44].includes(value)), `${label} desktop controls use 32/36/44 sizes: ${JSON.stringify(facts.heights)}`)
    assert.deepEqual(facts.radii, ["8px"], `${label} desktop controls share 8px radius`)
    assert.deepEqual(facts.shadow, ["none"], `${label} desktop controls have no shadows`)
    assert.deepEqual(facts.gradients, ["none"], `${label} desktop controls have no gradients`)
    assert.equal(facts.overflow.doc, 0, `${label} document does not overflow`)
    assert.equal(facts.overflow.body, 0, `${label} body does not overflow`)
    assert.equal(facts.overflow.detail, 0, `${label} detail does not overflow`)
    assert.equal(facts.titleClipped, false, `${label} long title is not clipped`)
    assert.ok(facts.detailWidth <= 440, `${label} keeps the shared work column width`)
    await page.evaluate(`document.querySelector(".focus-deck-tab[data-tab='run']").click(); true`)
    await sleep(220)
    const runClean = await readLayoutHygiene(page)
    assertCardHygiene(runClean, `${label} run`)
    assertWorkerAlignment(runClean, `${label} run`)
    await page.evaluate(`document.querySelector(".focus-deck-tab[data-tab='deliver']").click(); true`)
    await sleep(160)
    await page.evaluate(`(() => { const b = [...document.querySelectorAll(".focus-deck-fields-open")].find((n) => n.getClientRects().length > 0); b.click(); return true })()`)
    await page.waitFor(`Boolean(document.querySelector(".fd-drawer"))`, 5_000)
    await sleep(240)
    const drawer = await page.evaluate<any>(`(() => { const d = document.querySelector(".fd-drawer"); const b = d.getBoundingClientRect(); const close = d.querySelector(".fd-drawer-close"); return { x: Math.round(b.x), w: Math.round(b.width), h: Math.round(b.height), fields: d.querySelectorAll(".fd-field[data-field]").length, extras: d.querySelectorAll(".fd-field").length - d.querySelectorAll(".fd-field[data-field]").length, closeH: Math.round(close.getBoundingClientRect().height), inert: document.getElementById("page").inert } })()`)
    assert.equal(drawer.w, 760, `${label} desktop fields drawer uses 760px`)
    assert.equal(drawer.h, 900, `${label} desktop fields drawer fills height`)
    assert.equal(drawer.x, 520, `${label} desktop fields drawer docks right`)
    assert.equal(drawer.fields, 64, `${label} desktop drawer keeps 64 canonical fields`)
    assert.equal(drawer.extras, 10, `${label} desktop drawer keeps the extra rows`)
    assert.equal(drawer.closeH, 36, `${label} desktop drawer close uses the 36px size`)
    assert.equal(drawer.inert, true, `${label} desktop drawer marks the page inert`)
    await pressEscape(page)
    await page.waitFor(`!document.querySelector(".fd-drawer")`, 5_000)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

async function verifyDeepLink(devtools: Devtools, url: string): Promise<void> {
  const label = "phone deep link"
  const page = await openPage(devtools, `${url}#/focus/${RUN_ID}`, MOBILE, "light")
  try {
    await emulatePhone(devtools, page)
    await page.waitFor(`(() => { const d = document.getElementById("focus-detail"); return Boolean(d && !d.hidden && d.querySelector(".focus-deck")) })()`, 20_000)
    await sleep(650)
    const facts = await readShell(page)
    assert.equal(facts.aside.position, "fixed", `${label} opens inside the shared sheet`)
    assert.ok(facts.aside.y > 80 && facts.aside.h < 844, `${label} keeps the shared sheet height`)
    assert.equal(facts.workHead.display, "flex", `${label} shows the shared work head`)
    assert.equal(facts.detailBack, "none", `${label} hides the duplicate topbar back`)
    assert.equal(facts.layout, "narrow", `${label} uses narrow layout`)
    assert.equal(facts.tab, "deliver", `${label} deep link opens deliver`)
    assert.equal(facts.overflow.detail, 0, `${label} deep link does not overflow`)
  } finally {
    await page.close()
  }
}

function seedWorkerJobs(agentHome: string, workspace: string): void {
  const specs = [
    ["20261220T020000Z-wk0001", "只读侦察：/root/code/ctrl-wt/foc-trigger-mvp/src/web/public/focus-deck.css 检查对齐与框线"],
    ["20261220T020001Z-wk0002", "实现：/root/code/ctrl-wt/foc-trigger-mvp/src/server/focus-routes.ts 触发器运行接口"],
    ["20261220T020002Z-wk0003", "实现：/root/code/ctrl-wt/foc-trigger-mvp/src/web/public/focus-deck.js 运行视图"],
    ["20261220T020003Z-wk0004", "验收：/root/code/ctrl-wt/foc-trigger-mvp 四端亮暗截图与长路径换行"],
  ] as const
  for (const [id, task] of specs) {
    writeJobMeta(agentHome, {
      id,
      task,
      cwd: workspace,
      model: "",
      thinking: "",
      startedAt: "2026-12-20T02:00:00.000Z",
      pid: process.pid,
      focusId: RUN_ID,
    })
  }
}

function seedFixtures(db: any, root: string, workspace: string): void {
  for (const [id, title, goal, stages, current, now] of [
    [RUN_ID, RUN_TITLE, RUN_GOAL, STAGES, STAGES[2], "2026-12-20T02:00:00.000Z"],
    [DONE_ID, "ctrl 输入框粘贴长文本自动折叠成块并验证亮暗与 390 宽度", "粘贴长文本自动折叠成块。", ["调研", "实现", "验收", "上线", "回报"], "回报", "2026-12-20T01:00:00.000Z"],
    [BLOCKED_ID, "等待人工确认的阻塞状态回归", "阻塞态仍需复用共用抽屉并保持按钮统一。", ["复现", "修复", "验收"], "修复", "2026-12-20T03:00:00.000Z"],
    [DROPPED_ID, "已放弃状态回归", "放弃态仍需保持布局整齐。", ["复现", "修复"], "复现", "2026-12-20T03:10:00.000Z"],
  ] as const) {
    createActorFocus(db, {
      id,
      title,
      goal,
      cwd: workspace,
      sessionDir: path.join(root, "focus", id),
      stages: [...stages],
      stageCurrent: current,
      roleId: id === RUN_ID ? "role-ctrl" : undefined,
      roleName: id === RUN_ID ? "CTRL 专家" : undefined,
      actorState: id === BLOCKED_ID ? "waiting_human" : "active",
      now,
    })
  }
  updateActorFocusStatus(db, RUN_ID, "running")
  updateActorFocusState(db, DONE_ID, "done", {
    now: "2026-12-20T04:00:00.000Z",
    deliverable: "已实现粘贴长文本折叠成块。\n\n- 块展示、展开、删除\n- 发送还原\n- 亮暗与 390 验证",
    evidence: ["证据一", "证据二", "证据三", "证据四", "证据五", "证据六"],
  })
  markFocusDelivered(db, { focusId: DONE_ID, deliveredAt: "2026-12-20T04:00:00.000Z", noticeSeq: 4242, noticeSummary: "粘贴块已上线" })
  updateActorFocusState(db, DROPPED_ID, "dropped", { now: "2026-12-20T03:20:00.000Z", reason: "重复任务" })
  for (let index = 0; index < 10; index += 1) {
    const id = `foc-c3-list-${index}`
    createActorFocus(db, {
      id,
      title: `列表滚动保留夹具 ${index} ${"长标题".repeat(6)}`,
      goal: "列表滚动保留。",
      cwd: workspace,
      sessionDir: path.join(root, "focus", id),
      stages: ["调研", "实现", "验收"],
      stageCurrent: "实现",
      now: `2026-12-19T0${index}:00:00.000Z`,
    })
    updateActorFocusState(db, id, "done", {
      now: `2026-12-20T0${index}:10:00.000Z`,
      deliverable: `列表项 ${index} 已交付。`,
      evidence: [`列表项 ${index} 证据`],
    })
  }
}

test("phone Focus detail reuses the shared sheet, unified buttons and safe-area layout across themes and states", { timeout: 240_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-c3-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-c3-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-c3-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  try {
    running = await startServer({ root, agent: "focus-deck-mobile-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seedFixtures(db, root, workspace)
    seedWorkerJobs(running.ctx.agentHome, workspace)
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"] as const) await verifyPhone(devtools, url, theme)
    await verifyStates(devtools, url)
    await verifyListRestore(devtools, url)
    await verifyDeepLink(devtools, url)
    for (const theme of ["light", "dark"] as const) await verifyDesktop(devtools, url, theme)
    devtools.close()
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
