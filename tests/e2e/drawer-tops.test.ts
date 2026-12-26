import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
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

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const WORK_PAGES = [
  ["focus", "focus"],
  ["roles", "角色"],
  ["observe", "观测"],
  ["settings", "设置"],
  ["triggers", "触发器"],
  ["memory", "记忆"],
  ["capabilities", "能力"],
] as const
const DEMO_FILE = "drawer-demo.html"

interface Fixture {
  running: RunningServer
  devtools: Devtools
  url: string
  root: string
  workspace: string
  profile: string
  close: () => Promise<void>
}

let fixture: Fixture
let pausedDeferred: Array<{ requestId: string }> = []

async function buildFixture(): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-drawer-tops-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-drawer-tops-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-drawer-tops-profile-"))
  const builtRoot = path.join(root, "built")
  mkdirSync(builtRoot, { recursive: true })
  execFileSync(process.execPath, ["scripts/build-web.mjs"], {
    cwd: REPO,
    env: { ...process.env, CTRL_BUILD_OUTDIR: builtRoot },
    stdio: "pipe",
  })
  const running = await startServer({
    root,
    workspace,
    agent: "drawer-tops",
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    publicDir: path.join(builtRoot, "web", "public"),
    requireAuth: false,
  })
  let chrome: ReturnType<typeof spawnChrome> | null = null
  let devtools: Devtools | null = null
  try {
    const db = running.ctx.memory.handle()
    assert.ok(db)
    createActorFocus(db, {
      id: "foc-drawer-open",
      title: "抽屉顶栏验证",
      goal: "统一手机抽屉顶栏",
      cwd: workspace,
      sessionDir: path.join(root, "focus", "foc-drawer-open"),
      checks: [],
      deployRequired: false,
    })
    updateActorFocusState(db, "foc-drawer-open", "active", { deliverable: `产物：.previews/${DEMO_FILE}`, evidence: ["mock evidence"] })
    await mkdir(path.join(workspace, ".previews"), { recursive: true })
    await writeFile(path.join(workspace, ".previews", DEMO_FILE), "<!doctype html><html><body><h1>Drawer demo</h1></body></html>")
    const port = await freePort()
    chrome = spawnChrome(profile, port)
    devtools = await connect(await waitForSocket(port))
    devtools.on("Fetch.requestPaused", (params) => {
      if (String(params.requestId ?? "") !== "") pausedDeferred.push({ requestId: String(params.requestId) })
    })
    const url = `http://127.0.0.1:${running.port}/`
    const browser = chrome
    const tools = devtools
    fixture = {
      running,
      devtools: tools,
      url,
      root,
      workspace,
      profile,
      close: async () => {
        tools.close()
        await closeChrome(browser)
        await running.close()
        await rmTree(root)
        await rmTree(workspace)
        await rmTree(profile)
        fixture = null as unknown as Fixture
      },
    }
  } catch (error) {
    if (devtools) devtools.close()
    if (chrome) await closeChrome(chrome)
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
    throw error
  }
}

before(async () => {
  await buildFixture()
})

after(async () => {
  if (fixture) await fixture.close()
})

async function tapPoint(page: PageContext, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, page.sessionId)
  await sleep(30)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(150)
}

async function tapSelector(page: PageContext, selector: string): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) throw new Error("missing " + ${JSON.stringify(selector)})
    node.scrollIntoView({ block: "center", inline: "nearest" })
    const r = node.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 24) }
  })()`)
  await sleep(80)
  await tapPoint(page, point.x, point.y)
}

async function boot(page: PageContext): Promise<void> {
  await page.waitFor(`Boolean(document.getElementById("timeline") && !document.getElementById("timeline").classList.contains("is-booting"))`, 25_000)
  await sleep(350)
}

async function openRail(page: PageContext): Promise<void> {
  await tapSelector(page, "#panel-toggle")
  await page.waitFor(`document.body.classList.contains("panel-open") && document.getElementById("aside").dataset.view !== "work"`, 8_000)
  await sleep(250)
}

async function openWorkPage(page: PageContext, name: string): Promise<void> {
  if (!(await page.evaluate<boolean>(`document.body.classList.contains("panel-open")`))) await openRail(page)
  await tapSelector(page, `[data-work-open="${name}"]`)
  await page.waitFor(`document.getElementById("aside").dataset.view === "work" && !document.querySelector('[data-work-page="${name}"]').hidden`, 12_000)
  await sleep(250)
}

async function closeSheet(page: PageContext): Promise<void> {
  await tapSelector(page, "#side-close")
  await page.waitFor(`!document.body.classList.contains("panel-open") && document.getElementById("aside").dataset.view !== "work"`, 8_000)
  await sleep(150)
}

async function openFocusDetail(page: PageContext): Promise<void> {
  await openWorkPage(page, "focus")
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const row = Array.from(document.querySelectorAll("#focus-panel li.focus-item")).find((n) => n.getBoundingClientRect().height > 0)
    const title = row.querySelector(".focus-title")
    title.scrollIntoView({ block: "center", inline: "nearest" })
    const r = title.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 22) }
  })()`)
  await sleep(80)
  await tapPoint(page, point.x, point.y)
  await page.waitFor(`location.hash.startsWith("#/focus/") && !document.getElementById("focus-detail").hidden`, 12_000)
  await sleep(300)
}

async function openPreviewPanel(page: PageContext): Promise<void> {
  await page.evaluate(`(async () => {
    const mod = await import("/preview.js")
    const trigger = document.createElement("button")
    trigger.hidden = true
    trigger.id = "drawer-preview-trigger"
    document.body.appendChild(trigger)
    await mod.openPreview(${JSON.stringify(DEMO_FILE)}, trigger)
    return true
  })()`)
  await page.waitFor(`document.getElementById("preview-panel").classList.contains("is-open")`, 10_000)
  await sleep(250)
}

const MEASURE = `(selector) => {
  const panel = document.querySelector(selector)
  if (!panel) return { missing: selector }
  const vis = (n) => Boolean(n && n.getClientRects().length > 0 && getComputedStyle(n).display !== "none" && getComputedStyle(n).visibility !== "hidden")
  const box = (n) => { const r = n.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2) } }
  const textCy = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let sum = 0
    let count = 0
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (!String(node.textContent || "").trim()) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      for (const r of range.getClientRects()) if (r.width > 0.5 && r.height > 0.5) { sum += r.y + r.height / 2; count += 1 }
    }
    return count ? +(sum / count).toFixed(2) : null
  }
  const pr = panel.getBoundingClientRect()
  const pcs = getComputedStyle(panel)
  const head = panel.querySelector(".side-head") || panel.querySelector(".preview-panel-head") || panel.querySelector(".work-head")
  const workHead = panel.querySelector(".work-head")
  const grip = panel.querySelector(".sheet-grip")
  const close = panel.querySelector(selector === "#preview-panel" ? "#preview-back" : "#side-close")
  const back = panel.querySelector("#work-back")
  const title = [...panel.querySelectorAll(".work-name, .preview-panel-name, .side-brand")].find(vis)
  const page = [...panel.querySelectorAll(".work-page")].find((n) => !n.hidden && n.getBoundingClientRect().height > 0) || panel.querySelector(".preview-panel-body")
  const info = (n) => {
    if (!n) return null
    const r = n.getBoundingClientRect()
    const cs = getComputedStyle(n)
    return { ...box(n), display: cs.display, visibility: cs.visibility, opacity: cs.opacity, position: cs.position, top: cs.top, background: cs.backgroundColor, borderBottomWidth: parseFloat(cs.borderBottomWidth), borderBottomColor: cs.borderBottomColor, flexShrink: cs.flexShrink, paddingTop: cs.paddingTop, paddingRight: cs.paddingRight, paddingBottom: cs.paddingBottom, paddingLeft: cs.paddingLeft, fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight, zIndex: cs.zIndex, pointerEvents: cs.pointerEvents, overflow: n.scrollWidth - n.clientWidth }
  }
  const hcs = head ? getComputedStyle(head) : null
  const hr = head ? head.getBoundingClientRect() : null
  const padTop = hr ? parseFloat(hcs.paddingTop) : 0
  const bw = hr ? parseFloat(hcs.borderBottomWidth) : 0
  return {
    panel: { ...box(panel), radius: pcs.borderTopLeftRadius, radiusRight: pcs.borderTopRightRadius, bg: pcs.backgroundColor, borderTop: parseFloat(pcs.borderTopWidth), overflow: panel.scrollWidth - panel.clientWidth, docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, position: pcs.position, visibility: pcs.visibility, transform: pcs.transform },
    header: head ? { ...info(head), rowCenter: hr.top + padTop + (hr.height - padTop - bw) / 2 } : null,
    workHead: vis(workHead) ? info(workHead) : null,
    grip: grip ? { ...info(grip), cx: +(grip.getBoundingClientRect().left + grip.getBoundingClientRect().width / 2).toFixed(2), relTop: +(grip.getBoundingClientRect().top - pr.top).toFixed(2) } : null,
    close: close ? { ...box(close), cy: +(close.getBoundingClientRect().top + close.getBoundingClientRect().height / 2).toFixed(2), aria: close.getAttribute("aria-label") } : null,
    back: vis(back) ? { ...box(back), cy: +(back.getBoundingClientRect().top + back.getBoundingClientRect().height / 2).toFixed(2), aria: back.getAttribute("aria-label") } : null,
    title: vis(title) ? { ...box(title), text: String(title.textContent || "").trim(), cy: +(title.getBoundingClientRect().top + title.getBoundingClientRect().height / 2).toFixed(2), textCy: textCy(title), fontSize: getComputedStyle(title).fontSize, fontWeight: getComputedStyle(title).fontWeight, lineHeight: getComputedStyle(title).lineHeight, color: getComputedStyle(title).color } : null,
    pageTop: page ? +page.getBoundingClientRect().top.toFixed(2) : null,
    headerButtons: [...panel.querySelectorAll(".sheet-head button, .work-head button, .preview-panel-head button, .sheet-close")].filter(vis).map((n) => ({ w: +n.getBoundingClientRect().width.toFixed(2), h: +n.getBoundingClientRect().height.toFixed(2) })),
    deferredLoaded: Boolean(panel.ownerDocument.querySelector('link[rel="stylesheet"][href*="deferred.css"]')?.sheet),
  }
}`

async function measure(page: PageContext, selector: string): Promise<any> {
  return await page.evaluate<any>(`(${MEASURE})(${JSON.stringify(selector)})`)
}

function spread(values: number[]): number {
  return values.length < 2 ? 0 : Math.max(...values) - Math.min(...values)
}

function assertSheetTopbar(facts: any, label: string, kind: "rail" | "work" | "preview"): void {
  assert.ok(facts && !facts.missing, `${label} surface exists`)
  const p = facts.panel
  const h = facts.header
  const g = facts.grip
  const c = facts.close
  assert.ok(p.w === 390 && Math.abs(p.bottom - 844) <= 1, `${label} sheet stays full width on the bottom edge`)
  assert.ok(p.radius === "20px" && p.radiusRight === "20px", `${label} sheet top corners share 20px radius`)
  assert.ok(p.position === "fixed" && p.visibility === "visible" && p.transform === "none", `${label} sheet is painted in place`)
  assert.ok(p.overflow <= 1 && p.docOverflow <= 1, `${label} sheet has no horizontal overflow`)
  assert.equal(p.borderTop, 1, `${label} sheet keeps its top hairline`)
  assert.ok(g && g.visibility === "visible" && g.opacity === "1" && g.display !== "none", `${label} grip is visible`)
  assert.ok(Math.abs(g.w - 36) <= 0.5 && Math.abs(g.h - 4) <= 0.5, `${label} grip is 36x4`)
  assert.ok(Math.abs(g.cx - (p.x + p.w / 2)) <= 0.5, `${label} grip is horizontally centred`)
  assert.ok(Math.abs(g.relTop - (p.borderTop + 16)) <= 0.75, `${label} grip sits 16px below the sheet top`)
  assert.ok(g.pointerEvents === "none" && Number(g.zIndex) > (facts.workHead ? Number(facts.workHead.zIndex) : 0), `${label} grip stays above the work row`)
  assert.ok(h && Math.abs(h.h - 72) <= 1, `${label} header is the shared 72px handle row`)
  assert.ok(h.paddingTop === "24px" && h.paddingRight === "16px" && h.paddingBottom === "0px" && h.paddingLeft === "16px", `${label} header keeps 24px handle band and 16px inset`)
  assert.equal(h.borderBottomWidth, 1, `${label} header paints one hairline`)
  assert.ok(Math.abs(h.x - p.x) <= 0.5 && Math.abs(h.w - p.w) <= 0.5, `${label} hairline spans the full sheet width`)
  assert.ok(h.flexShrink === "0", `${label} header cannot collapse in the sheet column`)
  assert.ok(c && Math.abs(c.w - 44) <= 0.5 && Math.abs(c.h - 44) <= 0.5, `${label} close target is 44x44`)
  assert.ok(Math.abs(c.right - (p.right - 16)) <= 0.75, `${label} close keeps the 16px right edge`)
  assert.ok(Math.abs(c.cy - h.rowCenter) <= 0.75, `${label} close centres on the header row`)
  assert.ok(facts.title, `${label} title is visible`)
  if (kind !== "rail") {
    assert.ok(facts.title.fontSize === "14px" && facts.title.fontWeight === "600", `${label} title uses the shared 14px/600 face`)
    assert.ok(Math.abs((facts.title.textCy ?? facts.title.cy) - h.rowCenter) <= 1, `${label} title baseline centres on the header row`)
  } else {
    assert.ok(Math.abs(facts.title.cy - h.rowCenter) <= 1, `${label} brand centres on the header row`)
  }
  assert.ok(facts.headerButtons.every((b: any) => Math.abs(b.w - 44) <= 0.5 && Math.abs(b.h - 44) <= 0.5), `${label} every header control reaches 44px`)
  if (kind === "work") {
    const w = facts.workHead
    const b = facts.back
    assert.ok(w, `${label} work row exists`)
    assert.ok(Math.abs(w.y - (p.y + p.borderTop + 24)) <= 0.75 && Math.abs(w.h - 47) <= 0.5, `${label} work row sits inside the shared 48px band`)
    assert.ok(w.position === "absolute" && w.background === "rgba(0, 0, 0, 0)" && w.borderBottomWidth === 0, `${label} work row stays transparent and never covers the grip or rule`)
    assert.ok(w.bottom <= h.bottom - 0.5, `${label} work row ends before the full-width hairline`)
    assert.ok(facts.pageTop !== null && facts.pageTop >= h.bottom - 0.5, `${label} page starts below the header hairline`)
    assert.ok(b && Math.abs(b.w - 44) <= 0.5 && Math.abs(b.h - 44) <= 0.5, `${label} back target is 44x44`)
    assert.ok(Math.abs(b.x - (p.x + 16)) <= 0.75, `${label} back keeps the 16px left edge`)
    assert.ok(Math.abs(b.cy - h.rowCenter) <= 0.75, `${label} back centres on the header row`)
    assert.ok(b.right <= facts.title.x + 0.5, `${label} back never overlaps the title`)
    assert.ok(facts.title.right <= c.x + 0.5, `${label} title never overlaps the close target`)
  }
  if (kind === "preview") assert.ok(Math.abs(h.right - p.right) <= 0.5, `${label} preview head shares the full width`)
}

function assertUniform(factsList: Array<{ facts: any; kind: string }>, label: string): void {
  const headers = factsList.map((entry) => entry.facts.header)
  const grips = factsList.map((entry) => entry.facts.grip)
  const closes = factsList.map((entry) => entry.facts.close)
  const titles = factsList.filter((entry) => entry.kind !== "rail").map((entry) => entry.facts.title)
  assert.ok(spread(headers.map((h) => h.h)) <= 1, `${label} all drawer heads share one height: ${headers.map((h) => h.h)}`)
  assert.equal(new Set(headers.map((h) => h.background)).size, 1, `${label} all drawer heads share one ground`)
  assert.ok(spread(grips.map((g) => g.w)) <= 0.5 && spread(grips.map((g) => g.h)) <= 0.5, `${label} all grips share one size`)
  assert.ok(spread(grips.map((g) => g.relTop)) <= 0.75, `${label} all grips share one inset`)
  assert.ok(spread(closes.map((c) => c.w)) <= 0.5 && spread(closes.map((c) => c.h)) <= 0.5, `${label} all close targets share one size`)
  assert.ok(spread(titles.map((t) => Number.parseFloat(t.fontSize))) <= 0.1, `${label} all drawer titles share one size`)
  assert.ok(spread(titles.map((t) => Number.parseFloat(t.fontWeight))) <= 1, `${label} all drawer titles share one weight`)
  assert.ok(spread(titles.map((t) => Number.parseFloat(t.lineHeight))) <= 0.1, `${label} all drawer titles share one line height`)
  const panelBgs = new Set(factsList.map((entry) => entry.facts.panel.bg))
  assert.equal(panelBgs.size, 1, `${label} all sheets share one panel ground: ${[...panelBgs]}`)
}

async function collectMobile(page: PageContext, theme: string): Promise<Array<{ name: string; facts: any; kind: string }>> {
  const collected: Array<{ name: string; facts: any; kind: string }> = []
  const add = async (name: string, selector: string, kind: string) => {
    const facts = await measure(page, selector)
    assertSheetTopbar(facts, `${theme} ${name}`, kind as "rail" | "work" | "preview")
    collected.push({ name, facts, kind })
  }
  await openRail(page)
  await add("rail", "#aside", "rail")
  for (const [name] of WORK_PAGES) {
    await openWorkPage(page, name)
    await add(name, "#aside", "work")
    await closeSheet(page)
  }
  await openFocusDetail(page)
  await add("focus-detail", "#aside", "work")
  assert.equal(collected.at(-1)?.facts.title.text, "Focus 详情")
  await closeSheet(page)
  await openPreviewPanel(page)
  await add("preview", "#preview-panel", "preview")
  await page.evaluate(`(async () => { const mod = await import("/preview.js"); mod.closePreviewNow(); return true })()`)
  await page.waitFor(`document.getElementById("preview-panel").hidden`, 5_000)
  await sleep(120)
  assertUniform(collected, theme)
  return collected
}

async function holdDeferred(page: PageContext): Promise<void> {
  pausedDeferred = []
  await page.devtools.send("Network.setCacheDisabled", { cacheDisabled: true }, page.sessionId)
  await page.devtools.send("Fetch.enable", { patterns: [{ urlPattern: "*/deferred.css*", requestStage: "Request" }] }, page.sessionId)
  await page.devtools.send("Page.navigate", { url: fixture.url }, page.sessionId)
}

async function releaseDeferred(page: PageContext): Promise<void> {
  for (const item of pausedDeferred.splice(0)) await page.devtools.send("Fetch.continueRequest", { requestId: item.requestId }, page.sessionId)
  await page.devtools.send("Fetch.disable", {}, page.sessionId)
  await page.devtools.send("Network.setCacheDisabled", { cacheDisabled: false }, page.sessionId)
  await page.waitFor(`Boolean(document.querySelector('link[rel="stylesheet"][href*="deferred.css"]')?.sheet)`, 8_000)
  await sleep(300)
}

async function mobileTheme(theme: "light" | "dark"): Promise<void> {
  const page = await openPage(fixture.devtools, fixture.url, MOBILE, theme)
  try {
    await boot(page)
    const collected = await collectMobile(page, theme)
    assert.equal(collected.length, 10)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [])
  } finally {
    await page.close()
  }
}

async function firstFrame(theme: "light" | "dark"): Promise<void> {
  const page = await openPage(fixture.devtools, fixture.url, MOBILE, theme)
  try {
    await holdDeferred(page)
    await boot(page)
    assert.ok(pausedDeferred.length >= 1, `${theme} deferred css is held for the first drawer frame`)
    await openRail(page)
    const rail = await measure(page, "#aside")
    assertSheetTopbar(rail, `${theme} held rail`, "rail")
    await openWorkPage(page, "roles")
    const roles = await measure(page, "#aside")
    assertSheetTopbar(roles, `${theme} held roles`, "work")
    assert.equal(roles.deferredLoaded, false, `${theme} roles opens before deferred css arrives`)
    await closeSheet(page)
    await openWorkPage(page, "observe")
    const observe = await measure(page, "#aside")
    assertSheetTopbar(observe, `${theme} held observe`, "work")
    await closeSheet(page)
    await openWorkPage(page, "focus")
    const focus = await measure(page, "#aside")
    assertSheetTopbar(focus, `${theme} held focus`, "work")
    await releaseDeferred(page)
    await sleep(300)
    const after = await measure(page, "#aside")
    assertSheetTopbar(after, `${theme} released focus`, "work")
    assert.deepEqual(after.header, focus.header, `${theme} deferred css does not reshape the header`)
    assert.deepEqual({ ...after.grip, background: "" }, { ...focus.grip, background: "" }, `${theme} deferred css does not move the grip`)
    assert.deepEqual(after.panel, focus.panel, `${theme} deferred css does not reshape the sheet`)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [])
  } finally {
    await page.close()
  }
}

async function desktopTheme(theme: "light" | "dark"): Promise<void> {
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, theme)
  try {
    await boot(page)
    const heads: any[] = []
    for (const [name] of WORK_PAGES) {
      await page.evaluate(`document.querySelector('[data-work-open="${name}"]').click(); true`)
      await page.waitFor(`!document.getElementById("work").hidden && !document.querySelector('[data-work-page="${name}"]').hidden`, 12_000)
      await sleep(220)
      const facts = await measure(page, "#work")
      const side = await measure(page, "#aside")
      const head = facts.header
      const back = facts.back
      assert.ok(Math.abs(head.h - 48) <= 0.5, `${theme} desktop ${name} head is 48px`)
      assert.ok(Math.abs(side.header.h - 48) <= 0.5, `${theme} desktop ${name} rail head is 48px`)
      assert.ok(head.paddingTop === "0px" && head.paddingRight === "16px" && head.paddingLeft === "16px", `${theme} desktop ${name} head keeps 16px inset`)
      assert.equal(head.borderBottomWidth, 1, `${theme} desktop ${name} head paints one rule`)
      assert.equal(head.background, side.header.background, `${theme} desktop ${name} rail and work heads share one ground`)
      assert.ok(back && Math.abs(back.w - 40) <= 0.5 && Math.abs(back.h - 40) <= 0.5, `${theme} desktop ${name} back target is 40x40`)
      assert.ok(facts.title.fontSize === "14px" && facts.title.fontWeight === "600", `${theme} desktop ${name} title face matches`)
      heads.push({ head, title: facts.title, bg: facts.panel.bg })
    }
    assert.ok(spread(heads.map((h) => h.head.h)) <= 0.5, `${theme} desktop work heads share one height`)
    assert.equal(new Set(heads.map((h) => h.head.background)).size, 1, `${theme} desktop work heads share one ground`)
    await openPreviewPanel(page)
    const preview = await measure(page, "#preview-panel")
    assert.ok(Math.abs(preview.header.h - 48) <= 0.5 && preview.header.paddingRight === "16px", `${theme} desktop preview head matches the 48px row`)
    assert.ok(preview.title.fontSize === "14px" && preview.title.fontWeight === "600", `${theme} desktop preview title face matches`)
    assert.ok(Math.abs(preview.close.w - 40) <= 0.5 && Math.abs(preview.close.h - 40) <= 0.5, `${theme} desktop preview close target is 40x40`)
    assert.equal(preview.header.background, heads[0].head.background, `${theme} desktop preview and work heads share one ground`)
    assert.equal(preview.header.borderBottomWidth, 1, `${theme} desktop preview head paints one rule`)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [])
  } finally {
    await page.close()
  }
}

test("built phone sheet drawers share one grip, 72px head, title face, 44px controls and full-width rule in light and dark", async () => {
  await mobileTheme("light")
  await mobileTheme("dark")
})

test("built drawers paint the shared topbar before deferred css arrives and deferred css never reshapes it", async () => {
  await firstFrame("light")
  await firstFrame("dark")
})

test("built desktop work and preview heads share one 48px row, title face and 40px controls in light and dark", async () => {
  await desktopTheme("light")
  await desktopTheme("dark")
})
