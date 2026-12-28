import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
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

const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const END = "CODEBLOCK-LINENUMS-END"
const SHOTS = "/tmp/ctrl-codeblock-shots"
const DIFF_LINES = [
  "--- a/src/web/public/prose.js",
  "+++ b/src/web/public/prose.js",
  "@@ -10,8 +10,12 @@ function mountCodeCopy(root) {",
  " const pre = prosePreOf(code)",
  "-const button = doc.createElement(\"button\")",
  "+const button = doc.createElement(\"button\")",
  `+const longLine = "${"x".repeat(220)}";`,
  "",
  " const label = button.textContent",
  "-pre.appendChild(button)",
  "+frame.head.appendChild(button)",
  "+button.setAttribute(\"aria-label\", t(\"prose.copy-code\"))",
  " return button",
]
const DIFF_TEXT = DIFF_LINES.join("\n")
const IUI_TEXT = "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new"
const MESSAGE = [
  "## 代码块与行号回归",
  "",
  "```diff",
  DIFF_TEXT,
  "```",
  "",
  "单行无语言代码块：",
  "```",
  "const single = 1",
  "```",
  "",
  "多行含空行：",
  "```js",
  "const first = 1",
  "",
  "const second = 2",
  "```",
  "",
  "```intelligent-ui",
  `<codeblock language="diff" code={"--- a/file\\n+++ b/file\\n@@ -1 +1 @@\\n-old\\n+new"}/>`,
  "```",
  "",
  `结束标记 ${END}`,
].join("\n")

interface Fixture {
  running: RunningServer
  scratch: string[]
  close: () => Promise<void>
}

async function tempDir(scratch: string[], prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function startFixture(): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-codeblock-root-")
  const workspace = await tempDir(scratch, "ctrl-codeblock-work-")
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "codeblock-e2e",
    dream: false,
    scheduler: { enabled: false },
  })
  seedFakePiAuth(running.ctx.root, "http://127.0.0.1:9/v1")
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 8; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"代码块验证锚点 ".repeat(5)}` }))
  }
  session.append(makeUserMessage("请检查代码块复制按钮和行号"))
  session.append(makeAssistantMessage({ text: MESSAGE }))
  return {
    running,
    scratch,
    close: async () => {
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

async function bootBrowser(scratch: string[]): Promise<{ devtools: Devtools; close: () => Promise<void> }> {
  const profile = await tempDir(scratch, "ctrl-codeblock-profile-")
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  return {
    devtools,
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
    },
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

async function openTimeline(
  devtools: Devtools,
  baseUrl: string,
  viewport: Viewport,
  scheme: "light" | "dark",
  locale: "zh-CN" | "en-US",
): Promise<PageContext> {
  await useLanguage(baseUrl, locale)
  const page = await openPage(devtools, baseUrl, viewport, scheme)
  await page.evaluate(`(() => { localStorage.setItem('ctrl-locale', ${JSON.stringify(locale)}); return true })()`)
  await devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(
    `Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting') && document.documentElement.lang === ${JSON.stringify(locale)} && Array.from(document.querySelectorAll('#rows .row-agent')).some((row) => (row.textContent || '').includes(${JSON.stringify(END)})) && document.querySelectorAll('#rows .fence .prose-copy').length >= 3 && document.querySelectorAll('#rows .fence-gutter').length >= 3)`,
    25_000,
  )
  await sleep(220)
  return page
}

function rectOf(name: string): string {
  return `const ${name} = (node) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }`
}

async function inspectDiffBlock(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    ${rectOf("rect")}
    const diffFence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => node.querySelector('.fence-lang')?.textContent === 'diff' && (node.querySelector('.fence-code')?.textContent || '').includes('--- a/src/web/public/prose.js'))
    if (!diffFence) return { found: false }
    diffFence.scrollIntoView({ block: 'center' })
    const head = diffFence.querySelector('.fence-head')
    const lang = diffFence.querySelector('.fence-lang')
    const body = diffFence.querySelector('.fence-body')
    const pre = diffFence.querySelector('pre')
    const gutter = diffFence.querySelector('.fence-gutter')
    const code = diffFence.querySelector('.fence-code')
    const button = diffFence.querySelector('.prose-copy')
    const firstLineTop = (node, offset) => {
      const text = node.firstChild
      const range = document.createRange()
      range.setStart(text, offset)
      range.setEnd(text, offset + 1)
      return range.getBoundingClientRect().top
    }
    const codeText = code.textContent || ''
    const gutterText = gutter.textContent || ''
    const lastCode = codeText.lastIndexOf('\\n') + 1
    const lastGutter = gutterText.lastIndexOf('\\n') + 1
    const before = {
      fence: rect(diffFence),
      head: rect(head),
      lang: rect(lang),
      body: rect(body),
      pre: rect(pre),
      gutter: rect(gutter),
      code: rect(code),
      button: rect(button),
      buttonInHead: head.contains(button),
      buttonInPre: pre.contains(button),
      rvCopies: diffFence.querySelectorAll('.rv-code-copy').length,
      copyCount: diffFence.querySelectorAll('.prose-copy').length,
      gutterCount: diffFence.querySelectorAll('.fence-gutter').length,
      headCount: diffFence.querySelectorAll('.fence-head').length,
      codeText,
      gutterText,
      gutterAria: gutter.getAttribute('aria-hidden'),
      gutterSelect: getComputedStyle(gutter).userSelect,
      buttonLabel: button.getAttribute('aria-label'),
      buttonTitle: button.getAttribute('title'),
      buttonText: button.textContent,
      buttonTabIndex: button.tabIndex,
      preOverflowX: getComputedStyle(pre).overflowX,
      preScrollWidth: pre.scrollWidth,
      preClientWidth: pre.clientWidth,
      lineHeightGutter: getComputedStyle(gutter).lineHeight,
      lineHeightCode: getComputedStyle(code.parentElement).lineHeight,
      firstTopDiff: Math.abs(firstLineTop(code, 0) - firstLineTop(gutter, 0)),
      lastTopDiff: Math.abs(firstLineTop(code, lastCode) - firstLineTop(gutter, lastGutter)),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    }
    const range = document.createRange()
    range.selectNodeContents(code)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    const selected = selection.toString()
    selection.removeAllRanges()
    pre.scrollLeft = Math.min(pre.scrollWidth - pre.clientWidth, 240)
    const scrollLeft = pre.scrollLeft
    const after = {
      button: rect(button),
      gutter: rect(gutter),
      pre: rect(pre),
      head: rect(head),
      body: rect(body),
    }
    return { found: true, before, after, scrollLeft, selected }
  })()`)
}

async function inspectScene(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const fences = Array.from(document.querySelectorAll('#rows .fence:not(.fence-card):not(.fence-html):not(.fence-mermaid):not(.fence-preview):not(.fence-iui)')).map((node) => {
      const nodeHead = node.querySelector('.fence-head')
      const nodeGutter = node.querySelector('.fence-gutter')
      const nodeCode = node.querySelector('.fence-code')
      const nodeCopy = node.querySelector('.prose-copy')
      const nodePre = node.querySelector('pre')
      return {
        code: nodeCode ? nodeCode.textContent : '',
        gutter: nodeGutter ? nodeGutter.textContent : '',
        gutterAria: nodeGutter ? nodeGutter.getAttribute('aria-hidden') : null,
        headCount: node.querySelectorAll('.fence-head').length,
        gutterCount: node.querySelectorAll('.fence-gutter').length,
        copyCount: node.querySelectorAll('.prose-copy').length,
        copyInHead: Boolean(nodeCopy && nodeHead && nodeHead.contains(nodeCopy)),
        copyInPre: Boolean(nodeCopy && nodePre && nodePre.contains(nodeCopy)),
        rvCopies: node.querySelectorAll('.rv-code-copy').length,
      }
    })
    const iui = (() => {
      const block = document.querySelector('#rows .fence-iui .iui-codeblock-block')
      if (!block) return null
      const blockGutter = block.querySelector('.iui-codeblock-gutter')
      const blockCode = block.querySelector('.iui-codeblock-code')
      return {
        text: blockCode ? blockCode.textContent : '',
        gutter: blockGutter ? blockGutter.textContent : '',
        gutterAria: blockGutter ? blockGutter.getAttribute('aria-hidden') : null,
        gutterDisplay: blockGutter ? getComputedStyle(blockGutter).display : null,
        gutterUserSelect: blockGutter ? getComputedStyle(blockGutter).userSelect : null,
        language: block.getAttribute('data-language'),
      }
    })()
    return { fences, iui }
  })()`)
}

async function inspectPage(page: PageContext): Promise<Record<string, any>> {
  const diff = await inspectDiffBlock(page)
  if (diff.found === false) return diff
  const scene = await inspectScene(page)
  return { ...diff, ...scene }
}


async function checkCopy(page: PageContext, expectedLabel: string, copiedLabel: string, ariaLabel: string): Promise<void> {
  const label = await page.evaluate<string>(`(() => {
    const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => node.querySelector('.fence-lang')?.textContent === 'diff' && (node.querySelector('.fence-code')?.textContent || '').includes('--- a/src/web/public/prose.js'))
    const button = fence.querySelector('.prose-copy')
    button.click()
    return button.textContent || ''
  })()`)
  assert.equal(label, expectedLabel)
  await page.waitFor(`(() => {
    const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => node.querySelector('.fence-lang')?.textContent === 'diff' && (node.querySelector('.fence-code')?.textContent || '').includes('--- a/src/web/public/prose.js'))
    return Boolean(fence && fence.querySelector('.prose-copy')?.textContent === ${JSON.stringify(copiedLabel)})
  })()`, 5_000)
  const copied = await page.evaluate<string>(`navigator.clipboard.readText()`)
  assert.equal(copied, DIFF_TEXT, "clipboard carries the exact code without line numbers or language")
  const aria = await page.evaluate<string>(`(() => {
    const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => node.querySelector('.fence-lang')?.textContent === 'diff' && (node.querySelector('.fence-code')?.textContent || '').includes('--- a/src/web/public/prose.js'))
    return fence.querySelector('.prose-copy')?.getAttribute('aria-label') || ''
  })()`)
  assert.equal(aria, ariaLabel)
}

function assertDiffLayout(facts: Record<string, any>, label: string, expectedButtonLabel: string, expectedAria: string): void {
  assert.equal(facts.found, true, `${label}: diff block exists`)
  const before = facts.before
  const after = facts.after
  assert.equal(before.codeText, DIFF_TEXT, `${label}: code keeps pure source`)
  assert.equal(facts.selected, DIFF_TEXT, `${label}: selecting code yields pure source`)
  assert.equal(before.gutterText, DIFF_LINES.map((_, index) => String(index + 1)).join("\n"), `${label}: one line number per code line`)
  assert.equal(before.gutterAria, "true", `${label}: gutter is hidden from assistive tech`)
  assert.equal(before.gutterSelect, "none", `${label}: gutter text is not selectable`)
  assert.equal(before.buttonInHead, true, `${label}: copy control lives in the header`)
  assert.equal(before.buttonInPre, false, `${label}: copy control is outside the scrolling pre`)
  assert.equal(before.rvCopies, 0, `${label}: no duplicate legacy copy control`)
  assert.equal(before.copyCount, 1, `${label}: one copy control`)
  assert.equal(before.gutterCount, 1, `${label}: one gutter`)
  assert.equal(before.headCount, 1, `${label}: one header`)
  assert.equal(before.buttonLabel, expectedAria, `${label}: copy aria-label`)
  assert.equal(before.buttonTitle, expectedAria, `${label}: copy tooltip`)
  assert.equal(before.buttonText, expectedButtonLabel, `${label}: copy label`)
  assert.equal(before.buttonTabIndex, 0, `${label}: copy is keyboard reachable`)
  assert.equal(before.preOverflowX, "auto", `${label}: code scrolls horizontally inside pre`)
  assert.ok(before.preScrollWidth > before.preClientWidth, `${label}: long diff line overflows the pre`)
  assert.ok(before.head.left >= before.fence.left - 0.5 && before.head.right <= before.fence.right + 0.5, `${label}: header stays inside block`)
  assert.ok(before.lang.right <= before.button.left + 0.5, `${label}: language label never collides with copy`)
  assert.ok(before.button.left >= before.head.left - 0.5 && before.button.right <= before.head.right + 0.5, `${label}: copy stays inside header horizontally`)
  assert.ok(before.button.top >= before.head.top - 0.5 && before.button.bottom <= before.head.bottom + 0.5, `${label}: copy stays inside header vertically`)
  assert.ok(before.button.bottom <= before.body.top + 0.5, `${label}: copy never enters code body`)
  assert.ok(before.button.bottom <= before.pre.top + 0.5, `${label}: copy never covers first code line`)
  assert.ok(before.gutter.left >= before.fence.left - 0.5 && before.gutter.right <= before.pre.left + 0.5, `${label}: gutter sits left of scrolling code`)
  assert.ok(Math.abs(before.firstTopDiff) <= 1, `${label}: first line number aligns with first code line`)
  assert.ok(Math.abs(before.lastTopDiff) <= 1, `${label}: last line number aligns with last code line`)
  assert.ok(before.lineHeightGutter === before.lineHeightCode, `${label}: gutter and code share line-height`)
  assert.ok(facts.scrollLeft > 0, `${label}: pre scrolled horizontally`)
  assert.ok(Math.abs(after.button.left - before.button.left) <= 0.5 && Math.abs(after.button.top - before.button.top) <= 0.5, `${label}: copy stays put after horizontal scroll`)
  assert.ok(Math.abs(after.gutter.left - before.gutter.left) <= 0.5 && Math.abs(after.gutter.top - before.gutter.top) <= 0.5, `${label}: gutter stays put after horizontal scroll`)
  assert.ok(after.button.bottom <= after.body.top + 0.5 && after.button.bottom <= after.pre.top + 0.5, `${label}: copy still misses code body after scroll`)
  assert.ok(after.gutter.right <= after.pre.left + 0.5, `${label}: gutter remains outside scrolled pre`)
  assert.ok(before.docOverflow <= 0 && before.bodyOverflow <= 0, `${label}: no page overflow`)
  const single = facts.fences.find((fence: any) => fence.code === "const single = 1")
  assert.ok(single, `${label}: single-line plain fence exists`)
  assert.equal(single.gutter, "1", `${label}: single line has one number`)
  assert.equal(single.headCount, 1, `${label}: plain fence has header`)
  assert.equal(single.copyCount, 1, `${label}: plain fence has copy`)
  assert.equal(single.copyInHead, true, `${label}: plain fence copy in header`)
  assert.equal(single.copyInPre, false, `${label}: plain fence copy outside pre`)
  const multi = facts.fences.find((fence: any) => fence.code === "const first = 1\n\nconst second = 2")
  assert.ok(multi, `${label}: blank-line fence exists`)
  assert.equal(multi.gutter, "1\n2\n3", `${label}: blank line gets its own number`)
  assert.equal(multi.copyCount, 1, `${label}: multi-line fence has copy`)
  for (const fence of facts.fences) {
    assert.equal(fence.gutterAria, "true", `${label}: every fence gutter is aria-hidden`)
    assert.equal(fence.gutterCount, 1, `${label}: every fence has one gutter`)
    assert.equal(fence.copyCount, 1, `${label}: every fence has one copy control`)
    assert.equal(fence.rvCopies, 0, `${label}: every fence avoids legacy duplicate copy`)
    assert.equal(fence.copyInHead, true, `${label}: every fence copy lives in header`)
    assert.equal(fence.copyInPre, false, `${label}: every fence copy stays out of pre`)
  }
  assert.ok(facts.iui, `${label}: intelligent-ui codeblock exists`)
  assert.equal(facts.iui.text, IUI_TEXT, `${label}: iui code keeps pure source`)
  assert.equal(facts.iui.gutter, "1\n2\n3\n4\n5", `${label}: iui codeblock has line numbers`)
  assert.equal(facts.iui.gutterAria, "true", `${label}: iui gutter is aria-hidden`)
  assert.notEqual(facts.iui.gutterDisplay, "none", `${label}: iui gutter is visible`)
  assert.equal(facts.iui.gutterUserSelect, "none", `${label}: iui gutter is not selectable`)
  assert.equal(facts.iui.language, "diff", `${label}: iui codeblock keeps language`)
}

async function checkScenario(
  devtools: Devtools,
  baseUrl: string,
  viewport: Viewport,
  scheme: "light" | "dark",
  locale: "zh-CN" | "en-US",
): Promise<void> {
  const zh = locale === "zh-CN"
  const label = `${locale}-${viewport.width}x${viewport.height}-${scheme}`
  const from = devtools.events.length
  const page = await openTimeline(devtools, baseUrl, viewport, scheme, locale)
  try {
    const facts = await inspectPage(page)
    assertDiffLayout(facts, label, zh ? "复制" : "Copy", zh ? "复制代码" : "Copy code")
    const prefix = `${locale === "zh-CN" ? "zh" : "en"}-${viewport.width}x${viewport.height}-${scheme}`
    await page.evaluate(`(() => {
      const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => node.querySelector('.fence-lang')?.textContent === 'diff' && (node.querySelector('.fence-code')?.textContent || '').includes('--- a/src/web/public/prose.js'))
      fence.querySelector('pre').scrollLeft = 0
      fence.scrollIntoView({ block: 'center' })
      return true
    })()`)
    await sleep(140)
    await page.screenshot(path.join(SHOTS, `${prefix}-diff.png`))
    await page.evaluate(`(() => {
      const fence = Array.from(document.querySelectorAll('#rows .fence')).find((node) => node.querySelector('.fence-lang')?.textContent === 'diff' && (node.querySelector('.fence-code')?.textContent || '').includes('--- a/src/web/public/prose.js'))
      fence.querySelector('pre').scrollLeft = Math.min(240, fence.querySelector('pre').scrollWidth - fence.querySelector('pre').clientWidth)
      return true
    })()`)
    await sleep(120)
    await page.screenshot(path.join(SHOTS, `${prefix}-diff-scrolled.png`))
    await checkCopy(page, zh ? "复制" : "Copy", zh ? "已复制" : "Copied", zh ? "复制代码" : "Copy code")
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label}: console errors`)
  } finally {
    await page.close()
  }
}

const STREAM_CHUNKS = [
  "```diff\n",
  "--- a/demo.ts\n",
  "+++ b/demo.ts\n",
  "@@ -1 +1 @@\n",
  "-const oldValue = 1\n",
  `+const newValue = "${"z".repeat(180)}";\n`,
]

async function paintStreaming(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(async () => {
    const host = document.createElement('div')
    host.id = 'codeblock-stream-probe'
    host.className = 'row-body row-agent'
    host.style.cssText = 'width: min(720px, calc(100vw - 32px)); margin: 16px;'
    document.getElementById('timeline').appendChild(host)
    const ink = await import('/ink-prose.js')
    const chunks = ${JSON.stringify(STREAM_CHUNKS)}
    let text = ''
    const steps = []
    for (const chunk of chunks) {
      text += chunk
      ink.paintInkProse(host, text, { animate: false, final: false })
      await new Promise((resolve) => setTimeout(resolve, 30))
      const fence = host.querySelector('.fence')
      const head = fence ? fence.querySelector('.fence-head') : null
      const gutter = fence ? fence.querySelector('.fence-gutter') : null
      const code = fence ? fence.querySelector('.fence-code') : null
      const pre = fence ? fence.querySelector('pre') : null
      const button = fence ? fence.querySelector('.prose-copy') : null
      const buttonRect = button ? button.getBoundingClientRect() : null
      const headRect = head ? head.getBoundingClientRect() : null
      const preRect = pre ? pre.getBoundingClientRect() : null
      steps.push({
        code: code ? code.textContent : '',
        gutter: gutter ? gutter.textContent : '',
        heads: fence ? fence.querySelectorAll('.fence-head').length : 0,
        gutters: fence ? fence.querySelectorAll('.fence-gutter').length : 0,
        copies: fence ? fence.querySelectorAll('.prose-copy').length : 0,
        buttonInHead: Boolean(button && head && head.contains(button)),
        buttonBeforeCode: Boolean(buttonRect && preRect && buttonRect.bottom <= preRect.top + 0.5),
        buttonInsideHead: Boolean(buttonRect && headRect && buttonRect.left >= headRect.left - 0.5 && buttonRect.right <= headRect.right + 0.5 && buttonRect.top >= headRect.top - 0.5 && buttonRect.bottom <= headRect.bottom + 0.5),
        lang: fence && fence.querySelector('.fence-lang') ? fence.querySelector('.fence-lang').textContent : '',
      })
    }
    const fence = host.querySelector('.fence')
    const pre = fence.querySelector('pre')
    const button = fence.querySelector('.prose-copy')
    const gutter = fence.querySelector('.fence-gutter')
    const rect = (node) => { const r = node.getBoundingClientRect(); return { left: r.left, top: r.top, bottom: r.bottom, right: r.right } }
    const buttonBefore = rect(button)
    const gutterBefore = rect(gutter)
    pre.scrollLeft = Math.min(180, pre.scrollWidth - pre.clientWidth)
    const scrollLeft = pre.scrollLeft
    const buttonAfter = rect(button)
    const gutterAfter = rect(gutter)
    const bodyRect = rect(fence.querySelector('.fence-body'))
    const preRect = rect(pre)
    pre.scrollLeft = 0
    host.scrollIntoView({ block: 'center' })
    return {
      steps,
      scrollLeft,
      buttonBefore,
      buttonAfter,
      gutterBefore,
      gutterAfter,
      bodyRect,
      preRect,
      preScrollWidth: pre.scrollWidth,
      preClientWidth: pre.clientWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

function assertStreaming(result: Record<string, any>): void {
  const expectedGutters = ["", "1", "1\n2", "1\n2\n3", "1\n2\n3\n4", "1\n2\n3\n4\n5"]
  assert.equal(result.steps.length, expectedGutters.length, "streaming painted every chunk")
  for (let index = 0; index < expectedGutters.length; index += 1) {
    const step = result.steps[index]
    assert.equal(step.gutter, expectedGutters[index], `streaming gutter step ${index}`)
    assert.equal(step.heads, 1, `streaming step ${index} has one header`)
    assert.equal(step.gutters, 1, `streaming step ${index} has one gutter`)
    assert.equal(step.copies, 1, `streaming step ${index} has one copy`)
    assert.equal(step.buttonInHead, true, `streaming step ${index} copy in header`)
    assert.equal(step.buttonBeforeCode, true, `streaming step ${index} copy avoids code`)
    assert.equal(step.buttonInsideHead, true, `streaming step ${index} copy inside header`)
  }
  assert.equal(result.steps[0].lang, "diff", "streaming fence renders language before code")
  assert.equal(result.steps[result.steps.length - 1].code, STREAM_CHUNKS.slice(1).join(""), "streaming code shows pure source")
  assert.ok(result.preScrollWidth > result.preClientWidth, "streaming long line overflows pre")
  assert.ok(result.scrollLeft > 0, "streaming pre scrolls horizontally")
  assert.ok(Math.abs(result.buttonAfter.left - result.buttonBefore.left) <= 0.5 && Math.abs(result.buttonAfter.top - result.buttonBefore.top) <= 0.5, "streaming copy stays put after horizontal scroll")
  assert.ok(Math.abs(result.gutterAfter.left - result.gutterBefore.left) <= 0.5 && Math.abs(result.gutterAfter.top - result.gutterBefore.top) <= 0.5, "streaming gutter stays put after horizontal scroll")
  assert.ok(result.buttonAfter.bottom <= result.bodyRect.top + 0.5 && result.buttonAfter.bottom <= result.preRect.top + 0.5, "streaming copy stays off code body")
  assert.ok(result.docOverflow <= 0, "streaming probe does not overflow the page")
}

async function finalizeStreaming(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(async () => {
    const host = document.getElementById('codeblock-stream-probe')
    if (!host) return { found: false }
    const ink = await import('/ink-prose.js')
    const source = ${JSON.stringify(STREAM_CHUNKS.join("") + "```\n")}
    ink.paintInkProse(host, source, { animate: false, final: true })
    await new Promise((resolve) => setTimeout(resolve, 60))
    const fence = host.querySelector('.fence')
    const result = {
      found: Boolean(fence),
      code: fence ? fence.querySelector('.fence-code')?.textContent : '',
      gutter: fence ? fence.querySelector('.fence-gutter')?.textContent : '',
      copies: fence ? fence.querySelectorAll('.prose-copy').length : 0,
      heads: fence ? fence.querySelectorAll('.fence-head').length : 0,
      gutters: fence ? fence.querySelectorAll('.fence-gutter').length : 0,
    }
    return result
  })()`)
}

async function checkStreaming(devtools: Devtools, baseUrl: string): Promise<void> {
  const from = devtools.events.length
  const page = await openTimeline(devtools, baseUrl, MOBILE, "light", "zh-CN")
  try {
    assertStreaming(await paintStreaming(page))
    await sleep(160)
    await page.screenshot(path.join(SHOTS, "zh-390x844-light-stream.png"))
    const finalized = await finalizeStreaming(page)
    assert.equal(finalized.found, true, "streaming probe finalizes")
    assert.equal(finalized.code, STREAM_CHUNKS.slice(1).join("").slice(0, -1), "finalized code keeps pure source")
    assert.equal(finalized.gutter, "1\n2\n3\n4\n5", "finalized gutter matches lines")
    assert.equal(finalized.copies, 1, "finalized block has one copy")
    assert.equal(finalized.heads, 1, "finalized block has one header")
    assert.equal(finalized.gutters, 1, "finalized block has one gutter")
    await page.evaluate(`(() => { document.querySelector('#codeblock-stream-probe .prose-copy').click(); return true })()`)
    await page.waitFor(`document.querySelector('#codeblock-stream-probe .prose-copy')?.textContent === '已复制'`, 5_000)
    const streamCopied = await page.evaluate<string>(`navigator.clipboard.readText()`)
    assert.equal(streamCopied, finalized.code, "streaming copy keeps the exact finalized source")
    assert.equal(streamCopied.includes("1\n--- a/demo.ts"), false, "streaming copy never includes line numbers")
    await page.evaluate(`document.getElementById('codeblock-stream-probe')?.remove()`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], "streaming console errors")
  } finally {
    await page.close()
  }
}

test("code block copy header and line numbers hold across viewports themes locales and streaming", { timeout: 180_000 }, async () => {
  const fixture = await startFixture()
  const browser = await bootBrowser(fixture.scratch)
  try {
    const from = browser.devtools.events.length
    await browser.devtools.send("Browser.grantPermissions", {
      origin: fixture.running.url,
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    })
    const scenarios: Array<{ viewport: Viewport; scheme: "light" | "dark"; locale: "zh-CN" | "en-US" }> = [
      { viewport: MOBILE, scheme: "light", locale: "zh-CN" },
      { viewport: MOBILE, scheme: "dark", locale: "zh-CN" },
      { viewport: DESKTOP, scheme: "light", locale: "zh-CN" },
      { viewport: DESKTOP, scheme: "dark", locale: "zh-CN" },
      { viewport: MOBILE, scheme: "light", locale: "en-US" },
      { viewport: MOBILE, scheme: "dark", locale: "en-US" },
      { viewport: DESKTOP, scheme: "light", locale: "en-US" },
      { viewport: DESKTOP, scheme: "dark", locale: "en-US" },
    ]
    for (const scenario of scenarios) {
      await checkScenario(browser.devtools, fixture.running.url, scenario.viewport, scenario.scheme, scenario.locale)
    }
    await checkStreaming(browser.devtools, fixture.running.url)
    assert.deepEqual(consoleErrors(browser.devtools.events, from), [], "no console errors during code block scenarios")
  } finally {
    await browser.close()
    await fixture.close()
  }
})
