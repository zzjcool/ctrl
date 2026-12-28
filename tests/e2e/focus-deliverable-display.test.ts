import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { markFocusDelivered } from "../../src/memory/focus-delivery.ts"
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

const LONG_ID = "foc-deliverable-long-e2e"
const HUGE_ID = "foc-deliverable-huge-e2e"
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const TAIL_LONG = "TAIL-DELIVERABLE-4KB（完整显示，不得省略）"
const TAIL_HUGE = "TAIL-HUGE-32KB（完整显示）"
const TASK_TAIL = "TASK-TAIL-完整任务尾部"

function longDeliverable(): string {
  const lines = [
    "调研结论：HKV（HorizonKV）的“数百倍压缩”主要是 GPU 活跃工作集口径，实际落盘压缩约 1.7–2.3×。",
    "",
    "特殊字符安全：<script>window.__xss=1</script> & < > \" ' 均为文本；[bad](javascript:alert(1)) 不得成为链接；`inline-code` 保持渲染。",
    `长 URL：https://example.com/${"segment-".repeat(28)}`,
  ]
  for (let index = 1; index <= 34; index += 1) {
    lines.push("", `### 小节 ${index}：机制与边界`, `- 冷 KV 使用 int8+fp16 scale 分块（有损 2×），GPU 只保留 sink+hot+检索窗；第 ${index} 段说明 ${"很长的技术说明文字与实测数字。".repeat(6)}`)
  }
  lines.push("", `交付尾部：${TAIL_LONG}`)
  return lines.join("\n")
}

function hugeDeliverable(): string {
  const lines = ["超大交付产物开始：验证超过 32KB 的正文仍能完整展示与复制。"]
  for (let index = 1; index <= 285; index += 1) {
    lines.push("", `## 章节 ${index}`, `- 第 ${index} 节内容：${"这是超过三十二 KB 的完整交付正文，包含换行、列表、代码与长文本。".repeat(3)}`)
  }
  lines.push("", `超大交付尾部：${TAIL_HUGE}`)
  return lines.join("\n")
}

function longEvidence(): string[] {
  return Array.from({ length: 7 }, (_, index) => {
    const n = index + 1
    return `证据 ${n}：${"一手源码路径 palimpsest/mlx_x0/qwen4_hkv.py:1187-1206 与实测记录 ".repeat(3)}证据尾部 EVIDENCE-${n}-TAIL-完整`
  })
}

function longTask(): string {
  return `任务第一行：完整调研并复现。\n${"任务正文说明。".repeat(40)}\n${TASK_TAIL}`
}

interface Fixture {
  running: RunningServer
  devtools: Devtools
  chrome: ReturnType<typeof spawnChrome>
  url: string
  root: string
  workspace: string
  profile: string
  close: () => Promise<void>
}

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-deliverable-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-deliverable-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-deliverable-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  let devtools: Devtools | null = null
  try {
    running = await startServer({ root, workspace, agent: "deliverable-e2e", port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    const long = longDeliverable()
    const huge = hugeDeliverable()
    assert.ok(Array.from(long).length >= 4500, "long fixture exceeds 4.5KB")
    assert.ok(Array.from(huge).length > 32768, "huge fixture exceeds 32KB")
    const seed = (id: string, title: string, deliverable: string, evidence: string[], task: string) => {
      createActorFocus(db, {
        id,
        title,
        goal: task,
        cwd: workspace,
        sessionDir: path.join(root, "focus", id),
        stages: ["核实", "修复", "验证"],
        stageCurrent: "验证",
        now: "2026-12-27T13:00:00.000Z",
      })
      updateActorFocusState(db, id, "done", { deliverable, evidence, now: "2026-12-27T13:50:50.206Z" })
      markFocusDelivered(db, { focusId: id, deliveredAt: "2026-12-27T13:51:00.000Z" })
    }
    seed(LONG_ID, "长交付产物完整显示", long, longEvidence(), longTask())
    seed(HUGE_ID, "超大交付产物完整显示", huge, ["超大交付的证据一", "超大交付的证据二"], `超大任务 ${"任务内容。".repeat(80)} HUGE-TASK-TAIL`)
    devtools = await connect(await waitForSocket(port))
    const url = running.url
    await devtools.send("Browser.grantPermissions", { origin: url, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] })
    const closedChrome = chrome
    const closedDevtools = devtools
    const closedRunning = running
    return {
      running,
      devtools,
      chrome,
      url,
      root,
      workspace,
      profile,
      close: async () => {
        closedDevtools.close()
        await closeChrome(closedChrome)
        await closedRunning.close()
        await rmTree(root)
        await rmTree(workspace)
        await rmTree(profile)
      },
    }
  } catch (error) {
    if (devtools) devtools.close()
    await closeChrome(chrome)
    if (running) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
    throw error
  }
}

async function useLanguage(baseUrl: string, locale: "zh-CN" | "en-US"): Promise<void> {
  const response = await fetch(`${baseUrl}/api/v1/settings`, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": locale },
    body: JSON.stringify({ values: { language: locale } }),
  })
  assert.equal(response.ok, true, `server language set to ${locale}`)
}

async function openDetail(devtools: Devtools, baseUrl: string, locale: "zh-CN" | "en-US", theme: "light" | "dark", viewport: Viewport, id: string, tail: string): Promise<{ page: PageContext; from: number }> {
  await useLanguage(baseUrl, locale)
  const from = devtools.events.length
  const page = await openPage(devtools, baseUrl, viewport, theme)
  await page.evaluate(`(() => { localStorage.setItem('ctrl-locale', ${JSON.stringify(locale)}); return true })()`)
  await devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && document.documentElement.lang === ${JSON.stringify(locale)})`, 25_000)
  await page.evaluate(`(() => { location.hash = '#/focus/${id}'; return true })()`)
  await page.waitFor(`(() => {
    const detail = document.getElementById('focus-detail')
    const block = detail && !detail.hidden && detail.querySelector('.focus-detail-section[data-section="deliverable"] .focus-detail-deliverable')
    return Boolean(block && block.innerText.includes(${JSON.stringify(tail)}))
  })()`, 25_000)
  return { page, from }
}

async function detailFacts(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const detail = document.getElementById('focus-detail')
    const section = detail.querySelector('.focus-detail-section[data-section="deliverable"]')
    const block = section.querySelector('.focus-detail-deliverable')
    const evidence = detail.querySelector('.focus-detail-section[data-section="evidence"]')
    const rows = evidence ? Array.from(evidence.querySelectorAll('.focus-detail-evidence')) : []
    const toggle = evidence ? evidence.querySelector('.fd-evidence-more') : null
    const fold = detail.querySelector('.focus-detail-fold')
    const scroll = document.querySelector('.aside-scroll')
    const rect = (node) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height } }
    return {
      lang: document.documentElement.lang,
      heading: section.querySelector('.focus-detail-heading')?.textContent || '',
      text: block.innerText,
      html: block.innerHTML,
      copyLabel: section.querySelector('.fd-section-copy')?.getAttribute('aria-label') || '',
      copyText: section.querySelector('.fd-section-copy')?.textContent || '',
      evidenceHeading: evidence?.querySelector('.focus-detail-heading')?.textContent || '',
      evidenceRows: rows.length,
      evidenceFirst: rows[0]?.innerText || '',
      evidenceLastHidden: rows.length > 6 ? rows[6].hidden : null,
      evidenceToggle: toggle ? { tag: toggle.tagName, expanded: toggle.getAttribute('aria-expanded'), controls: toggle.getAttribute('aria-controls'), text: toggle.textContent } : null,
      evidenceListId: evidence?.querySelector('.focus-detail-list')?.id || '',
      foldSummary: fold?.querySelector('summary')?.textContent || '',
      foldOpen: fold ? Boolean(fold.open) : null,
      foldText: fold?.querySelector('.ui-fold-body')?.innerText || '',
      xss: typeof window.__xss === 'undefined' ? null : window.__xss,
      scriptCount: detail.querySelectorAll('script').length,
      links: Array.from(detail.querySelectorAll('a')).map((a) => a.getAttribute('href') || ''),
      overflow: {
        doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        body: document.body.scrollWidth - document.body.clientWidth,
        detail: detail.scrollWidth - detail.clientWidth,
        aside: scroll ? scroll.scrollWidth - scroll.clientWidth : 0,
        block: block.scrollWidth - block.clientWidth,
        blockRight: rect(block).right - rect(detail).right,
      },
    }
  })()`)
}

async function copyDeliverable(page: PageContext, successWord: string): Promise<string> {
  await page.evaluate(`(() => { document.querySelector('#focus-detail .focus-detail-section[data-section="deliverable"] .fd-section-copy').click(); return true })()`)
  await page.waitFor(`(() => { const host = document.getElementById('toast'); return Boolean(host && !host.hidden && Array.from(host.querySelectorAll('.toast-entry')).some((node) => (node.textContent || '').includes(${JSON.stringify(successWord)}))) })()`, 5_000)
  return await page.evaluate<string>(`navigator.clipboard.readText()`)
}

async function keyboardToggle(page: PageContext, devtools: Devtools): Promise<void> {
  await page.evaluate(`(() => { const toggle = document.querySelector('#focus-detail .focus-detail-section[data-section="evidence"] .fd-evidence-more'); toggle.focus(); return true })()`)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
  await sleep(220)
}

function assertNoOverflow(facts: Record<string, any>, label: string): void {
  assert.ok(facts.overflow.doc <= 0, `${label}: document overflows horizontally ${facts.overflow.doc}`)
  assert.ok(facts.overflow.body <= 0, `${label}: body overflows horizontally ${facts.overflow.body}`)
  assert.ok(facts.overflow.detail <= 0, `${label}: focus detail overflows horizontally ${facts.overflow.detail}`)
  assert.ok(facts.overflow.aside <= 0, `${label}: sheet scroller overflows horizontally ${facts.overflow.aside}`)
  assert.ok(facts.overflow.block <= 0, `${label}: deliverable overflows horizontally ${facts.overflow.block}`)
  assert.ok(facts.overflow.blockRight <= 1, `${label}: deliverable stays inside the detail column`)
}

async function checkLongCombo(devtools: Devtools, baseUrl: string, locale: "zh-CN" | "en-US", theme: "light" | "dark", viewport: Viewport, expected: string): Promise<void> {
  const zh = locale === "zh-CN"
  const label = `${locale} ${theme} ${viewport.width}px`
  const { page, from } = await openDetail(devtools, baseUrl, locale, theme, viewport, LONG_ID, TAIL_LONG)
  try {
    await sleep(250)
    const facts = await detailFacts(page)
    assert.equal(facts.lang, locale)
    assert.equal(facts.heading, zh ? "交付产物" : "Deliverable", `${label}: localized deliverable heading`)
    assert.ok(facts.text.includes(TAIL_LONG), `${label}: full deliverable tail visible, not truncated at 120 chars`)
    assert.ok(facts.text.includes("小节 17"), `${label}: middle of the 4.5KB deliverable is visible`)
    assert.equal(facts.text.includes("…"), false, `${label}: no silent truncation ellipsis`)
    assert.ok(facts.text.length > 4000, `${label}: rendered text length ${facts.text.length} covers the 4.5KB source`)
    assert.equal(facts.xss, null, `${label}: script payload did not execute`)
    assert.equal(facts.scriptCount, 0, `${label}: no script tag injected`)
    assert.equal(facts.links.some((href: string) => href.toLowerCase().startsWith("javascript:")), false, `${label}: no javascript link emitted`)
    assert.ok(facts.html.includes("&lt;script&gt;"), `${label}: html-looking text is escaped`)
    assert.ok(facts.copyLabel.includes(zh ? "交付产物" : "Deliverable"), `${label}: copy button names the full deliverable`)
    assert.equal(facts.evidenceHeading, zh ? "证据" : "Evidence", `${label}: localized evidence heading`)
    assert.equal(facts.evidenceRows, 7, `${label}: all evidence rows exist`)
    assert.ok(facts.evidenceFirst.includes("EVIDENCE-1-TAIL-完整"), `${label}: evidence items keep their full text`)
    assert.equal(facts.evidenceLastHidden, true, `${label}: evidence past four starts folded`)
    assert.ok(facts.evidenceToggle, `${label}: evidence fold has a toggle`)
    assert.equal(facts.evidenceToggle.tag, "BUTTON")
    assert.equal(facts.evidenceToggle.expanded, "false")
    assert.equal(facts.evidenceToggle.controls, facts.evidenceListId, `${label}: aria-controls names the evidence list`)
    assert.ok(facts.evidenceToggle.text.includes("7"), `${label}: toggle names the number of evidence rows`)
    await keyboardToggle(page, devtools)
    const expanded = await detailFacts(page)
    assert.equal(expanded.evidenceToggle.expanded, "true", `${label}: keyboard Enter expands the evidence fold`)
    assert.equal(expanded.evidenceLastHidden, false, `${label}: expanding reveals evidence row 7`)
    assert.equal(expanded.evidenceToggle.text, zh ? "收起证据" : "Collapse evidence", `${label}: toggle text switches to collapse`)
    await page.evaluate(`(() => { const more = document.querySelector('#focus-detail .focus-detail-section[data-section="evidence"] .fd-evidence-more'); more.click(); const details = document.querySelector('#focus-detail .focus-detail-fold'); if (details && !details.open) details.querySelector('summary').click(); return true })()`)
    await sleep(350)
    const folded = await detailFacts(page)
    assert.equal(folded.foldSummary, zh ? "任务全文" : "Full task text", `${label}: localized task fold label`)
    assert.equal(folded.foldOpen, true, `${label}: task full fold opens`)
    assert.ok(folded.foldText.includes(TASK_TAIL), `${label}: task fold carries the full task text`)
    assert.ok(folded.evidenceLastHidden === true || folded.evidenceToggle.expanded === "false", `${label}: evidence collapses again`)
    assert.ok(folded.text.length > 4000, `${label}: deliverable remains full after interactions`)
    assertNoOverflow(folded, label)
    const clipboard = await copyDeliverable(page, zh ? "已复制" : "Copied")
    assert.equal(clipboard, expected, `${label}: clipboard equals the full API deliverable verbatim`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label}: console has no errors`)
  } finally {
    await page.close()
  }
}

async function checkHugeCombo(devtools: Devtools, baseUrl: string, locale: "zh-CN" | "en-US", theme: "light" | "dark", viewport: Viewport, expected: string): Promise<void> {
  const zh = locale === "zh-CN"
  const label = `huge ${locale} ${theme} ${viewport.width}px`
  const { page, from } = await openDetail(devtools, baseUrl, locale, theme, viewport, HUGE_ID, TAIL_HUGE)
  try {
    await sleep(250)
    const facts = await detailFacts(page)
    assert.ok(facts.text.includes(TAIL_HUGE), `${label}: >32KB deliverable tail is visible`)
    assert.ok(facts.text.includes("章节 200"), `${label}: late section of >32KB deliverable is visible`)
    assert.ok(facts.text.length > 30000, `${label}: rendered >32KB text length is ${facts.text.length}`)
    assertNoOverflow(facts, label)
    const clipboard = await copyDeliverable(page, zh ? "已复制" : "Copied")
    assert.equal(clipboard, expected, `${label}: clipboard equals the full >32KB raw deliverable`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label}: console has no errors`)
  } finally {
    await page.close()
  }
}

test("focus deliverable shows fully, copies verbatim and stays inside the layout across locales themes and viewports", { timeout: 110_000 }, async () => {
  const fixture = await startFixture()
  try {
    const expected = longDeliverable()
    for (const locale of ["zh-CN", "en-US"] as const) {
      for (const theme of ["light", "dark"] as const) {
        for (const viewport of [MOBILE, DESKTOP]) {
          await checkLongCombo(fixture.devtools, fixture.url, locale, theme, viewport, expected)
        }
      }
    }
  } finally {
    await fixture.close()
  }
})

test("a >32KB deliverable renders completely on phone and desktop and copies verbatim", { timeout: 110_000 }, async () => {
  const fixture = await startFixture()
  try {
    const expected = hugeDeliverable()
    await checkHugeCombo(fixture.devtools, fixture.url, "zh-CN", "dark", MOBILE, expected)
    await checkHugeCombo(fixture.devtools, fixture.url, "en-US", "light", DESKTOP, expected)
  } finally {
    await fixture.close()
  }
})

test("a focus row opened from the list renders the full deliverable after the panel's trimmed summary", { timeout: 60_000 }, async () => {
  const fixture = await startFixture()
  try {
    const from = fixture.devtools.events.length
    const page = await openPage(fixture.devtools, fixture.url, MOBILE, "light")
    try {
      await page.evaluate(`(() => { localStorage.setItem('ctrl-locale', 'zh-CN'); return true })()`)
      await fixture.devtools.send("Page.reload", {}, page.sessionId)
      await page.waitFor(`Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && document.documentElement.lang === 'zh-CN')`, 25_000)
      await page.evaluate(`(() => { location.hash = '#/focus'; return true })()`)
      await page.waitFor(`Boolean(document.querySelector('.focus-item[data-id="${LONG_ID}"] .focus-title'))`, 20_000)
      await page.evaluate(`(() => { document.querySelector('.focus-item[data-id="${LONG_ID}"] .focus-title').click(); return true })()`)
      await page.waitFor(`(() => { const block = document.querySelector('#focus-detail .focus-detail-section[data-section="deliverable"] .focus-detail-deliverable'); return Boolean(block && block.innerText.includes(${JSON.stringify(TAIL_LONG)})) })()`, 25_000)
      await sleep(300)
      const facts = await detailFacts(page)
      assert.ok(facts.text.includes(TAIL_LONG), "clicking from the trimmed panel row still shows the full deliverable")
      assert.ok(facts.text.length > 4000)
      assertNoOverflow(facts, "list-open mobile light")
      assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], "console has no errors")
    } finally {
      await page.close()
    }
  } finally {
    await fixture.close()
  }
})
