import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createQuestion } from "../../src/memory/questions.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { markFocusDelivered } from "../../src/memory/focus-delivery.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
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
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const WAIT_ID = "foc-icon-wait"
const EXTRA_ID = "foc-icon-extra"
const UNREAD_PREFIX = "foc-icon-unread-"

interface Box {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

interface RailFacts {
  viewport: { width: number; height: number }
  aside: Box
  row: Box
  icon: Box
  marks: Box
  pill: Box
  dot: Box
  pillText: string
  pillHidden: boolean
  pillTitle: string | null
  pillCount: string
  pillBg: string
  pillColor: string
  pillRadius: string
  pillFont: string
  dotHidden: boolean
  dotBg: string
  dotShadow: string
  dotWidth: number
  dotHeight: number
  rowTitle: string | null
  rowLabel: string | null
  rowOverflow: number
  rootOverflow: number
  asideVisible: boolean
  asideRight: number
  asideLeft: number
  tipText: string
  tipHidden: boolean
  tip: Box
}

function readRail(page: PageContext): Promise<RailFacts> {
  return page.evaluate<RailFacts>(`(() => {
    const box = (el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
    }
    const row = document.getElementById("focus-entry")
    const icon = row.querySelector(".icon")
    const pill = document.getElementById("focus-unread-pill")
    const dot = document.getElementById("focus-dot")
    const marks = row.querySelector(".side-marks")
    const aside = document.getElementById("aside")
    const tip = document.getElementById("rail-tip")
    const asideStyle = getComputedStyle(aside)
    const pillStyle = getComputedStyle(pill)
    const dotStyle = getComputedStyle(dot)
    const asideBox = box(aside)
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      aside: asideBox,
      row: box(row),
      icon: box(icon),
      marks: box(marks),
      pill: box(pill),
      dot: box(dot),
      pillText: pill.textContent || "",
      pillHidden: pill.hidden,
      pillTitle: pill.getAttribute("title"),
      pillCount: pill.dataset.count || "",
      pillBg: pillStyle.backgroundColor,
      pillColor: pillStyle.color,
      pillRadius: pillStyle.borderRadius,
      pillFont: pillStyle.fontSize,
      dotHidden: dot.hidden,
      dotBg: dotStyle.backgroundColor,
      dotShadow: dotStyle.boxShadow,
      dotWidth: box(dot).width,
      dotHeight: box(dot).height,
      rowTitle: row.getAttribute("title"),
      rowLabel: row.getAttribute("aria-label"),
      rowOverflow: row.scrollWidth - row.clientWidth,
      rootOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      asideVisible: asideStyle.visibility !== "hidden" && asideBox.width > 1 && asideBox.right > 1,
      asideRight: asideBox.right,
      asideLeft: asideBox.left,
      tipText: tip.textContent || "",
      tipHidden: tip.hidden,
      tip: box(tip),
    }
  })()`)
}

function overlaps(a: Box, b: Box): boolean {
  return a.left < b.right - 0.01 && b.left < a.right - 0.01 && a.top < b.bottom - 0.01 && b.top < a.bottom - 0.01
}

function inside(inner: { left: number; top: number; right: number; bottom: number }, outer: { left: number; top: number; right: number; bottom: number }, slack = 0.01): boolean {
  return inner.left >= outer.left - slack && inner.right <= outer.right + slack && inner.top >= outer.top - slack && inner.bottom <= outer.bottom + slack
}

function assertLayout(f: RailFacts, label: string, expected: { count: string; pillColorCheck?: boolean }): void {
  assert.equal(f.pillHidden, false, `${label} unread capsule is visible`)
  assert.equal(f.pillText, expected.count, `${label} unread capsule carries the number`)
  assert.equal(f.dotHidden, false, `${label} wait dot is visible`)
  assert.equal(f.pillTitle, null, `${label} capsule has no native title`)
  assert.equal(f.rowTitle, null, `${label} row has no native title bubble`)
  assert.equal(f.rootOverflow, 0, `${label} document never overflows horizontally`)
  assert.ok(f.rowOverflow <= 1, `${label} row does not spill its marks (${f.rowOverflow}px)`)
  assert.ok(inside(f.pill, f.row, 1) || inside(f.pill, f.aside), `${label} capsule stays inside the rail`)
  assert.ok(inside(f.dot, f.row, 1) || inside(f.dot, f.aside), `${label} dot stays inside the rail`)
  assert.ok(inside(f.pill, { left: 0, top: 0, right: f.viewport.width, bottom: f.viewport.height }, 1), `${label} capsule stays inside the viewport: pill=${JSON.stringify(f.pill)} viewport=${JSON.stringify(f.viewport)} aside=${JSON.stringify(f.aside)} row=${JSON.stringify(f.row)}`)
  assert.ok(inside(f.dot, { left: 0, top: 0, right: f.viewport.width, bottom: f.viewport.height }, 1), `${label} dot stays inside the viewport: dot=${JSON.stringify(f.dot)} viewport=${JSON.stringify(f.viewport)}`)
  assert.equal(overlaps(f.pill, f.icon), false, `${label} hourglass/number capsule never covers the icon box`)
  assert.equal(overlaps(f.dot, f.icon), false, `${label} red wait dot never covers the icon box`)
  assert.equal(overlaps(f.pill, f.dot), false, `${label} capsule and dot never overlap each other`)
  assert.ok(f.dotWidth >= 5 && f.dotWidth <= 8.1, `${label} wait dot measures ${f.dotWidth}px`)
  assert.equal(f.dotWidth, f.dotHeight, `${label} dot is square`)
  const dark = f.pillColor === "rgb(13, 10, 10)"
  assert.equal(f.pillBg, dark ? "rgb(250, 246, 244)" : "rgb(27, 25, 34)", `${label} capsule uses the ink ground token`)
  assert.equal(f.pillColor, dark ? "rgb(13, 10, 10)" : "rgb(255, 252, 247)", `${label} capsule text is the ground token`)
  assert.equal(f.dotBg, dark ? "rgb(255, 122, 112)" : "rgb(201, 42, 42)", `${label} dot uses the --danger token`)
  assert.notEqual(f.dotShadow, "none", `${label} dot keeps a separation ring`)
  assert.ok(Number.parseFloat(f.pillRadius) >= 4, `${label} capsule keeps a rounded radius (${f.pillRadius})`)
  assert.equal(f.pillTitle, null)
}

async function expandDesktop(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { document.getElementById('rail-expand').click(); return true })()`)
  await page.waitFor(`document.documentElement.getAttribute('data-rail-open') === 'true' && Math.abs(document.getElementById('aside').getBoundingClientRect().width - 260) < 1`)
}

async function collapseDesktop(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { document.getElementById('rail-collapse').click(); return true })()`)
  await page.waitFor(`document.documentElement.getAttribute('data-rail-open') !== 'true' && Math.abs(document.getElementById('aside').getBoundingClientRect().width - 64) < 1`)
}

async function verifyDesktop(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, DESKTOP, theme)
  try {
    await page.waitFor(`document.getElementById('focus-unread-pill')?.textContent === "99" && !document.getElementById('focus-unread-pill').hidden && !document.getElementById('focus-dot').hidden`, 25_000)
    if (await page.evaluate(`document.documentElement.getAttribute('data-rail-open') === 'true'`)) await collapseDesktop(page)
    const collapsed = await readRail(page)
    assert.equal(Math.round(collapsed.aside.width), 64, `${theme} desktop opens collapsed to the 64px rail`)
    assertLayout(collapsed, `${theme} collapsed`, { count: "99" })
    assert.ok(collapsed.marks.top < collapsed.row.top + 1, `${theme} collapsed marks sit on the row's upper-right cap above the icon`)
    assert.ok(collapsed.marks.left >= collapsed.icon.left - 1, `${theme} collapsed marks stay in the icon's column, never in the left gutter`)
    assert.equal(collapsed.rowLabel, "focus · 99 条未读 · 1 项待处理")

    const target = { x: collapsed.row.left + collapsed.row.width / 2, y: collapsed.row.top + collapsed.row.height / 2 }
    await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: target.x, y: target.y }, page.sessionId)
    await page.waitFor(`!document.getElementById('rail-tip').hidden`)
    const hovered = await readRail(page)
    assert.equal(hovered.tipText, "focus · 99 条未读 · 1 项待处理")
    assert.ok(hovered.tip.left >= hovered.row.right, `tooltip starts ${hovered.tip.left}px, clear of the ${hovered.row.right}px row edge`)
    assert.equal(overlaps(hovered.tip, hovered.icon), false, "tooltip never covers the icon")
    assert.equal(overlaps(hovered.tip, hovered.pill), false, "tooltip never covers the unread capsule")
    assert.equal(overlaps(hovered.tip, hovered.dot), false, "tooltip never covers the wait dot")
    assert.ok(inside(hovered.tip, { left: 0, top: 0, right: 1280, bottom: 900 }, 1), "tooltip stays inside the viewport")

    await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 500 }, page.sessionId)
    await page.waitFor(`document.getElementById('rail-tip').hidden`)
    await page.evaluate(`(() => { document.getElementById('focus-entry').focus(); return true })()`)
    await page.waitFor(`!document.getElementById('rail-tip').hidden`)
    const focused = await readRail(page)
    assert.equal(focused.tipText, "focus · 99 条未读 · 1 项待处理")
    assert.equal(await page.evaluate(`document.getElementById('focus-entry').getAttribute('aria-describedby')`), "rail-tip")
    await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
    await page.waitFor(`document.getElementById('rail-tip').hidden`)
    await page.evaluate(`(() => { document.getElementById('focus-entry').focus(); document.dispatchEvent(new Event('scroll')); return true })()`)
    await page.waitFor(`document.getElementById('rail-tip').hidden`)

    await expandDesktop(page)
    const expanded = await readRail(page)
    assert.equal(Math.round(expanded.aside.width), 260, `${theme} expanded rail keeps its width`)
    assertLayout(expanded, `${theme} expanded`, { count: "99" })
    assert.ok(inside(expanded.marks, expanded.row, 1), `${theme} expanded marks sit inside the row`)
    assert.ok(expanded.pill.left > expanded.icon.right + 8, `${theme} expanded capsule sits well right of the icon along with the label`)
    await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: expanded.row.left + expanded.row.width / 2, y: expanded.row.top + expanded.row.height / 2 }, page.sessionId)
    await sleep(160)
    assert.equal((await readRail(page)).tipHidden, true, `${theme} expanded rail shows no duplicate tooltip`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${theme} desktop console has no errors`)
  } finally {
    await page.close()
  }
}

async function verifyMobile(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE, theme)
  try {
    await page.waitFor(`document.getElementById('focus-unread-pill')?.textContent === "99" && !document.getElementById('panel-dot').hidden`, 25_000)
    const closed = await page.evaluate<Record<string, any>>(`(() => {
      const dot = document.getElementById('panel-dot')
      const toggle = document.getElementById('panel-toggle')
      const box = dot.getBoundingClientRect()
      return {
        dotBg: getComputedStyle(dot).backgroundColor,
        dotW: box.width,
        dotH: box.height,
        label: toggle.getAttribute('aria-label'),
        waiting: toggle.classList.contains('is-waiting'),
      }
    })()`)
    assert.equal(closed.waiting, true, `${theme} phone hump is in waiting mode`)
    assert.equal(closed.label, "导航（1 项待处理）", `${theme} phone toggle names the wait count`)
    assert.equal(closed.dotW, 6, `${theme} phone hump dot is 6px`)
    assert.equal(closed.dotH, 6)
    assert.equal(closed.dotBg, theme === "dark" ? "rgb(255, 122, 112)" : "rgb(201, 42, 42)", `${theme} phone hump dot uses --danger`)

    await page.evaluate(`(() => { document.getElementById('panel-toggle').click(); return true })()`)
    await page.waitFor(`document.body.classList.contains('sheet-open')`, 10_000)
    await page.waitFor(`(() => {
      const box = document.getElementById('aside').getBoundingClientRect()
      return box.width > 200 && box.height > 100 && Math.abs(box.bottom - window.innerHeight) < 1 && box.top >= 0 && box.left >= -1 && box.right <= window.innerWidth + 1 && getComputedStyle(document.getElementById('aside')).visibility !== 'hidden'
    })()`, 10_000)
    const open = await readRail(page)
    assertLayout(open, `${theme} phone drawer`, { count: "99" })
    assert.equal(open.asideVisible, true, `${theme} phone drawer shows the focus entry`)
    assert.ok(open.marks.left >= open.row.left && open.marks.right <= open.row.right + 1, `${theme} phone drawer marks stay inside the focus row`)
    await page.evaluate(`(() => { document.getElementById('focus-entry').focus(); return true })()`)
    await sleep(120)
    assert.equal((await readRail(page)).tipHidden, true, `${theme} phone drawer shows no hover-only tooltip`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${theme} phone console has no errors`)
  } finally {
    await page.close()
  }
}

function seedFixtures(db: any, root: string, workspace: string): void {
  const make = (id: string, title: string, day: number): void => {
    createActorFocus(db, {
      id,
      title,
      goal: `${title} goal`,
      cwd: workspace,
      sessionDir: path.join(root, "focus", id),
      now: `2026-12-22T05:${String(day).padStart(2, "0")}:00.000Z`,
    })
  }
  for (let index = 0; index < 99; index += 1) {
    const id = `${UNREAD_PREFIX}${String(index).padStart(2, "0")}`
    make(id, `未读交付 ${index}`, index % 60)
    updateActorFocusStatus(db, id, "running")
    updateActorFocusState(db, id, "done", { now: `2026-12-22T06:${String(index % 60).padStart(2, "0")}:00.000Z`, deliverable: "已交付" })
    markFocusDelivered(db, {
      focusId: id,
      deliveredAt: `2026-12-22T06:${String(index % 60).padStart(2, "0")}:00.000Z`,
      noticeSeq: index + 1,
      noticeSummary: `交付 ${index}`,
    })
  }
  make(WAIT_ID, "需要人类确认", 5)
  const question = createQuestion(db, {
    text: "选哪个窗口？",
    focusId: WAIT_ID,
    options: ["现在", "稍后"],
    now: new Date("2026-12-22T05:05:00.000Z"),
  })
  updateActorFocusState(db, WAIT_ID, "waiting_human", {
    blockedBy: [{ kind: "user", id: question.id, note: question.text }],
    reason: question.text,
    why: question.text,
    now: "2026-12-22T05:05:00.000Z",
  })
  make(EXTRA_ID, "下一份交付", 6)
  updateActorFocusStatus(db, EXTRA_ID, "running")
  updateActorFocusState(db, EXTRA_ID, "done", { now: "2026-12-22T05:06:00.000Z", deliverable: "下一份" })
}

test("the focus rail renders a red wait dot and a separate 99+ unread capsule with a clean tooltip at 1280 and 390 in both themes", { timeout: 240_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-badge-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-badge-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-badge-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    running = await startServer({
      root,
      agent: "focus-badge-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
      focusRuntime: new FakeFocusActorRuntime(),
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    await sleep(300)
    seedFixtures(db, root, workspace)
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"] as const) await verifyDesktop(devtools, url, theme)
    for (const theme of ["light", "dark"] as const) await verifyMobile(devtools, url, theme)

    const from = devtools.events.length
    const page = await openPage(devtools, url, DESKTOP, "light")
    try {
      await page.waitFor(`document.getElementById('focus-unread-pill')?.textContent === "99" && !document.getElementById('focus-dot').hidden`, 25_000)
      if (await page.evaluate(`document.documentElement.getAttribute('data-rail-open') === 'true'`)) await collapseDesktop(page)
      markFocusDelivered(db, {
        focusId: EXTRA_ID,
        deliveredAt: "2026-12-22T07:00:00.000Z",
        noticeSeq: 500,
        noticeSummary: "下一份交付",
      })
      running.ctx.eventBus?.publish("focus.update", { id: EXTRA_ID, state: "done" })
      await page.waitFor(`document.getElementById('focus-unread-pill')?.textContent === "99+" && document.getElementById('focus-unread-pill').dataset.count === "100"`, 15_000)
      const capped = await readRail(page)
      assertLayout(capped, "live 99+", { count: "99+" })
      assert.equal(capped.rowLabel, "focus · 100 条未读 · 1 项待处理")

      updateActorFocusState(db, WAIT_ID, "done", { now: "2026-12-22T07:01:00.000Z", deliverable: "已处理" })
      running.ctx.eventBus?.publish("focus.update", { id: WAIT_ID, state: "done" })
      await page.waitFor(`document.getElementById('focus-dot').hidden && document.getElementById('panel-toggle').getAttribute('aria-label') === "导航"`, 15_000)
      const cleared = await readRail(page)
      assert.equal(cleared.dotHidden, true, "resolving the wait clears the red dot in real time")
      assert.equal(cleared.pillText, "99+", "the unread capsule is untouched by clearing the wait")
      assert.equal(cleared.rowLabel, "focus · 100 条未读")

      const ackStatus = await page.evaluate<number>(`fetch('/api/v1/focus/ack', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((response) => response.status)`)
      assert.equal(ackStatus, 200)
      await page.waitFor(`document.getElementById('focus-unread-pill').hidden`, 15_000)
      const acked = await readRail(page)
      assert.equal(acked.pillHidden, true, "acknowledging all deliveries hides the capsule")
      assert.equal(acked.pillText, "")
      assert.equal(acked.rowLabel, "focus")
      assert.deepEqual(consoleErrors(devtools.events, from), [], "live updates keep the console clean")
    } finally {
      await page.close()
    }
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
