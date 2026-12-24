import assert from "node:assert/strict"
import { createServer as createHttpServer, type Server } from "node:http"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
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

const FOCUS_ID = "foc-detail-overflow-e2e"
const FOCUS_TITLE = `详情页横向溢出回归 ${"very-long-title-".repeat(8)}`
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const WIDE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600"><rect width="1200" height="600" fill="#cc4444"/></svg>'

async function startImageServer(): Promise<{ server: Server; url: string }> {
  const port = await freePort()
  const server = createHttpServer((request, response) => {
    response.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" })
    response.end(WIDE_SVG)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => resolve())
  })
  return { server, url: `http://127.0.0.1:${port}/wide.svg` }
}

function richGoal(imageUrl: string): string {
  const columns = Array.from({ length: 12 }, (_, index) => `Column ${index + 1}`)
  const separator = columns.map(() => "---")
  const values = columns.map((_, index) => `value ${index + 1}`)
  return [
    "## 横向溢出验证夹具",
    "",
    `长 URL：https://example.com/${"segment-".repeat(24)}`,
    "",
    `长单词：${"unbreakable".repeat(18)}`,
    "",
    `![宽图](${imageUrl})`,
    "",
    `| ${columns.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    `| ${values.join(" | ")} |`,
    "",
    "```js",
    `const longLine = "${"x".repeat(600)}";`,
    "```",
  ].join("\n")
}

async function waitDetail(context: PageContext): Promise<void> {
  await context.waitFor(`(() => {
    const detail = document.getElementById('focus-detail')
    const image = detail && detail.querySelector('.focus-md img')
    return Boolean(detail && !detail.hidden && detail.querySelector('.focus-detail-sections') && image && image.complete && image.naturalWidth > 0)
  })()`, 20_000)
  await sleep(300)
}

async function overflowFacts(context: PageContext): Promise<Record<string, any>> {
  return await context.evaluate<Record<string, any>>(`(() => {
    const box = (node) => { const rect = node.getBoundingClientRect(); return { left: rect.left, right: rect.right, width: rect.width, height: rect.height, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth } }
    const style = (node) => getComputedStyle(node)
    const detail = document.getElementById('focus-detail')
    const image = detail.querySelector('.focus-md img')
    const pre = detail.querySelector('.fence pre')
    const tableWrap = detail.querySelector('.table-wrap')
    const table = tableWrap && tableWrap.querySelector('table')
    const title = document.getElementById('focus-detail-title')
    const scroll = document.querySelector('.aside-scroll')
    const stageTip = detail.querySelector('.focus-seg-tip')
    const root = document.documentElement
    return {
      doc: { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth },
      body: { scrollWidth: document.body.scrollWidth, clientWidth: document.body.clientWidth },
      detail: box(detail),
      detailStyle: { overflowX: style(detail).overflowX },
      title: box(title),
      image: { ...box(image), naturalWidth: image.naturalWidth, maxWidth: style(image).maxWidth, height: style(image).height },
      pre: { ...box(pre), overflowX: style(pre).overflowX },
      tableWrap: { ...box(tableWrap), overflowX: style(tableWrap).overflowX },
      table: { ...box(table), display: style(table).display },
      asideScroll: scroll ? { ...box(scroll), overflowX: style(scroll).overflowX } : null,
      stageTip: stageTip ? box(stageTip) : null,
      workParent: document.getElementById('work').parentElement?.id || document.getElementById('work').parentElement?.className || '',
    }
  })()`)
}

async function assertNoOverflow(context: PageContext, label: string, mobile: boolean): Promise<void> {
  const facts = await overflowFacts(context)
  assert.ok(facts.doc.scrollWidth <= facts.doc.clientWidth, `${label} document does not overflow: ${facts.doc.scrollWidth} > ${facts.doc.clientWidth}`)
  assert.ok(facts.body.scrollWidth <= facts.body.clientWidth, `${label} body does not overflow`)
  assert.ok(facts.detail.scrollWidth <= facts.detail.clientWidth, `${label} focus detail does not overflow: ${facts.detail.scrollWidth} > ${facts.detail.clientWidth}`)
  assert.ok(facts.title.right <= facts.detail.right + 0.5, `${label} long title stays inside detail`)
  assert.ok(facts.image.right <= facts.detail.right + 0.5, `${label} wide image stays inside detail`)
  assert.ok(facts.image.width <= facts.detail.width, `${label} wide image shrinks to the column`)
  assert.equal(facts.image.maxWidth, "100%")
  assert.ok(facts.pre.right <= facts.detail.right + 0.5, `${label} code fence stays inside detail`)
  assert.equal(facts.pre.overflowX, "auto")
  assert.ok(facts.pre.scrollWidth > facts.pre.clientWidth, `${label} long code line scrolls inside the pre`)
  assert.ok(facts.tableWrap.right <= facts.detail.right + 0.5, `${label} table wrapper stays inside detail`)
  if (mobile) {
    assert.equal(facts.table.display, "block", `${label} mobile tables stack into cards`)
    assert.equal(facts.tableWrap.overflowX, "visible", `${label} a stacked table needs no horizontal scroll`)
    assert.ok(facts.table.scrollWidth <= facts.tableWrap.clientWidth + 0.5, `${label} stacked table fits the column`)
    assert.equal(facts.workParent, "aside-scroll")
    assert.notEqual(facts.asideScroll, null)
    assert.ok(facts.asideScroll.scrollWidth <= facts.asideScroll.clientWidth, `${label} phone sheet scroll area does not overflow: ${facts.asideScroll.scrollWidth} > ${facts.asideScroll.clientWidth}`)
    assert.equal(facts.asideScroll.overflowX, "clip")
  } else {
    assert.equal(facts.tableWrap.overflowX, "auto", `${label} desktop keeps the table wrapper scroll`)
    assert.ok(facts.tableWrap.scrollWidth > facts.tableWrap.clientWidth, `${label} wide table scrolls inside its wrapper`)
  }
}

async function dragLeft(devtools: Devtools, context: PageContext): Promise<void> {
  await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 320, y: 520 }] }, context.sessionId)
  for (let step = 1; step <= 8; step += 1) {
    await devtools.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 320 - step * 30, y: 520 }] }, context.sessionId)
    await sleep(16)
  }
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, context.sessionId)
  await sleep(250)
}

async function checkViewport(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark", imageUrl: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, viewport, theme)
  const label = `${viewport.width}px ${theme}`
  try {
    await page.evaluate(`(() => { location.hash = '#/focus/${FOCUS_ID}'; return true })()`)
    await waitDetail(page)
    await assertNoOverflow(page, label, viewport.mobile)
    if (viewport.mobile) {
      await dragLeft(devtools, page)
      const afterDrag = await page.evaluate<Record<string, number>>(`({
        scrollX: window.scrollX,
        asideScrollLeft: document.querySelector('.aside-scroll').scrollLeft,
        detailScrollLeft: document.getElementById('focus-detail').scrollLeft,
      })`)
      assert.equal(afterDrag.scrollX, 0, `${label} horizontal touch drag does not move the page`)
      assert.equal(afterDrag.asideScrollLeft, 0, `${label} horizontal touch drag does not move the phone sheet`)
      assert.equal(afterDrag.detailScrollLeft, 0, `${label} horizontal touch drag does not move the detail`)
    }
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has errors`)
  } finally {
    await page.close()
  }
}

test("focus detail stays inside 390 and 1280 with wide images, tables, code and stage tooltips", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-detail-overflow-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-detail-overflow-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-detail-overflow-chrome-"))
  const images = await startImageServer()
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  try {
    running = await startServer({
      root,
      agent: "focus-detail-overflow-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    createActorFocus(db, {
      id: FOCUS_ID,
      title: FOCUS_TITLE,
      goal: richGoal(images.url),
      cwd: workspace,
      sessionDir: path.join(root, "focus", FOCUS_ID),
      stages: ["读源码", "定位溢出根因", "修样式与布局", "验证双视口亮暗", "测试上线7333", "写报告"],
      stageCurrent: "验证双视口亮暗",
    })
    updateActorFocusState(db, FOCUS_ID, "active", {
      deliverable: "横向溢出修复：图片、表格、代码块、长 URL 与阶段提示均已约束在 390 视口内。",
      evidence: ["390 与 1280 无横向溢出"],
    })
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"] as const) {
      for (const viewport of [MOBILE, DESKTOP]) {
        await checkViewport(devtools, url, viewport, theme, images.url)
      }
    }
    devtools.close()
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    images.server.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
