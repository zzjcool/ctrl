import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { answerQuestion, createQuestion } from "../../src/memory/questions.ts"
import { rmTree } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ANSWERED_ID = "foc-e2e-answered"
const WAIT_ID = "foc-e2e-waiting"
const LONG_QUESTION =
  "自动验收已连续失败 2 次，需要你确认下一步：验收未通过：五项全绿 command: cd /root/code/ctrl && npm run typecheck && TZ=Asia/Shanghai npm test 超时，请确认要不要继续推进并检查报告证据链"
const LONG_ANSWER =
  "继续推进，不要停在 blocked。先看清「五项全绿」到底哪一项哪些用例失败，判断归属后逐项重跑；如果只是并发负载导致超时，记录原因后继续合并上线。\n\n长链接 /root/code/ctrl/.previews/focus-card-answered-collapse-sample-1234567890abcdefghijklmnopqrstuvwxyz 必须换行不溢出。"
const OLD_QUESTION = "上一轮问句：验收失败后是否继续推进？"
const OLD_ANSWER = "继续推进，并记录失败项。"
const OPEN_QUESTION = "等待回答：要不要现在把已经验证通过的改动合并上线，还是先暂停等待其它并行 Focus 收尾后再一起发布？请给出明确选择。"

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free devtools port"))))
    })
  })
}

async function waitForSocket(port: number): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) })
      if (response.ok) {
        const body = (await response.json()) as { webSocketDebuggerUrl?: string }
        if (typeof body.webSocketDebuggerUrl === "string" && body.webSocketDebuggerUrl !== "") return body.webSocketDebuggerUrl
      }
    } catch {}
    await sleep(150)
  }
  throw new Error("headless chrome devtools did not answer")
}

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  events: Array<{ method: string; params: Record<string, unknown> }>
}

function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: Array<{ method: string; params: Record<string, unknown> }> = []
    let nextId = 0
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
    const socket = new WebSocket(socketUrl)
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true })
    socket.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
      const message = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } }
      if (message.id === undefined) {
        if (message.method !== undefined) events.push({ method: message.method, params: message.params ?? {} })
        return
      }
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(String(message.error.message ?? "devtools rejected")))
      else entry.resolve(message.result ?? {})
    })
    socket.addEventListener("open", () => {
      const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
        const id = (nextId += 1)
        return await new Promise((resolveCommand, rejectCommand) => {
          pending.set(id, { resolve: resolveCommand, reject: rejectCommand })
          socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
          setTimeout(() => {
            if (!pending.has(id)) return
            pending.delete(id)
            rejectCommand(new Error(`devtools ${method} timed out`))
          }, 20_000).unref()
        })
      }
      resolve({ send, events })
    })
  })
}

interface PageContext {
  devtools: Devtools
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
}

function pageContext(devtools: Devtools, sessionId: string): PageContext {
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression.slice(0, 120)}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return
      await sleep(100)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  return { devtools, sessionId, evaluate, waitFor }
}

function consoleErrors(events: Array<{ method: string; params: Record<string, unknown> }>, from: number): string[] {
  const errors: string[] = []
  for (const event of events.slice(from)) {
    if (event.method === "Runtime.exceptionThrown") errors.push(`exception: ${JSON.stringify(event.params.exceptionDetails)}`)
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") errors.push(`console: ${JSON.stringify(event.params.args)}`)
    if (event.method === "Log.entryAdded") {
      const entry = event.params.entry as { level?: string; text?: string } | undefined
      if (entry?.level === "error") errors.push(`log: ${entry.text}`)
    }
  }
  return errors
}

async function openPage(devtools: Devtools, url: string, width: number, height: number, mobile: boolean): Promise<{ sessionId: string; targetId: string; context: PageContext }> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile }, sessionId)
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = mobile ? [{ name: "hover", value: "none" }] : [{ name: "hover", value: "hover" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const context = pageContext(devtools, sessionId)
  await devtools.send("Page.navigate", { url }, sessionId)
  await context.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting')`)
  return { sessionId, targetId, context }
}

function applyTheme(context: PageContext, theme: string): Promise<boolean> {
  return context.evaluate<boolean>(`(() => {
    document.documentElement.dataset.theme = ${JSON.stringify(theme)}
    document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}
    return true
  })()`)
}

interface ToggleFacts {
  tag: string
  type: string
  ariaExpanded: string | null
  height: number
  width: number
  hitTop: boolean
  hitCenter: boolean
  hitBottom: boolean
  focusable: boolean
  contrast: number
  chevronTransform: string
  chevronContrast: number
}

interface CollapsedFacts {
  docOverflow: number
  bodyOverflow: number
  cardHeight: number
  blockHeight: number
  detailHidden: boolean
  detailDisplay: string
  fullText: string
  answerText: string
  labelText: string
  labelContrast: number
  questionText: string
  questionTitle: string
  questionContrast: number
  questionOverflow: number
  questionWhiteSpace: string
  questionTextOverflow: string
  toggle: ToggleFacts
}

interface WaitingFacts {
  waitingOpen: boolean
  waitingText: string
  waitingOptions: number
  waitingInputHeight: number
  waitingBlockExpanded: string | null
  waitingBlockHidden: boolean
}

function waitingFacts(context: PageContext): Promise<WaitingFacts> {
  return context.evaluate<WaitingFacts>(`(() => {
    const waitCard = document.querySelector('.focus-item[data-focus-id="${WAIT_ID}"]')
    if (!waitCard) throw new Error("waiting card missing")
    const waitAnswer = waitCard.querySelector(".focus-answer")
    const waitQuestion = waitAnswer ? waitAnswer.querySelector(".focus-question") : null
    const waitInput = waitAnswer ? waitAnswer.querySelector(".focus-reply-input") : null
    const waitBlock = waitCard.querySelector(".focus-card-answered")
    const waitToggle = waitBlock ? waitBlock.querySelector(".focus-card-answered-toggle") : null
    const waitDetail = waitBlock ? waitBlock.querySelector(".focus-card-answered-detail") : null
    return {
      waitingOpen: Boolean(waitAnswer && !waitAnswer.hidden),
      waitingText: waitQuestion ? waitQuestion.textContent : "",
      waitingOptions: waitAnswer ? waitAnswer.querySelectorAll(".focus-option").length : 0,
      waitingInputHeight: waitInput ? waitInput.getBoundingClientRect().height : 0,
      waitingBlockExpanded: waitToggle ? waitToggle.getAttribute("aria-expanded") : null,
      waitingBlockHidden: waitDetail ? waitDetail.hidden : true,
    }
  })()`)
}

function collapsedFacts(context: PageContext): Promise<CollapsedFacts> {
  return context.evaluate<CollapsedFacts>(`(() => {
    const parseColor = (value) => {
      const text = String(value)
      const parts = (text.match(/[0-9.]+/g) || []).map(Number)
      if (text.startsWith("color(")) return parts.slice(0, 3).map((n) => n * 255)
      return parts.slice(0, 3)
    }
    const lum = (rgb) => {
      const values = rgb.map((v) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]
    }
    const background = (node) => {
      for (let current = node; current; current = current.parentElement) {
        const raw = getComputedStyle(current).backgroundColor
        const parts = (String(raw).match(/[0-9.]+/g) || []).map(Number)
        if (parts.length >= 3 && (parts.length < 4 || parts[3] > 0.1)) return parseColor(raw)
      }
      return [255, 255, 255]
    }
    const contrast = (node) => {
      const l1 = lum(parseColor(getComputedStyle(node).color))
      const l2 = lum(background(node))
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }
    const card = document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"]')
    if (!card) throw new Error("answered card missing")
    card.scrollIntoView({ block: "center", inline: "nearest" })
    const block = card.querySelector(".focus-card-answered")
    const toggle = block.querySelector(".focus-card-answered-toggle")
    const detail = block.querySelector(".focus-card-answered-detail")
    const question = block.querySelector(".focus-card-answered-question")
    const label = block.querySelector(".focus-card-answered-label")
    const chev = block.querySelector(".focus-card-answered-chev")
    const rr = toggle.getBoundingClientRect()
    const x = rr.left + rr.width / 2
    const hitAt = (y) => {
      const hit = document.elementFromPoint(x, y)
      return Boolean(hit && (hit === toggle || toggle.contains(hit)))
    }
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardHeight: card.getBoundingClientRect().height,
      blockHeight: block.getBoundingClientRect().height,
      detailHidden: detail.hidden,
      detailDisplay: getComputedStyle(detail).display,
      fullText: block.querySelector(".focus-card-answered-full").textContent,
      answerText: block.querySelector(".focus-card-answered-answer").textContent,
      labelText: label.textContent,
      labelContrast: contrast(label),
      questionText: question.textContent,
      questionTitle: question.title,
      questionContrast: contrast(question),
      questionOverflow: question.scrollWidth - question.clientWidth,
      questionWhiteSpace: getComputedStyle(question).whiteSpace,
      questionTextOverflow: getComputedStyle(question).textOverflow,
      toggle: {
        tag: toggle.tagName,
        type: toggle.type,
        ariaExpanded: toggle.getAttribute("aria-expanded"),
        height: rr.height,
        width: rr.width,
        hitTop: hitAt(rr.top + 2),
        hitCenter: hitAt(rr.top + rr.height / 2),
        hitBottom: hitAt(rr.bottom - 2),
        focusable: toggle.tabIndex >= 0,
        contrast: contrast(toggle),
        chevronTransform: getComputedStyle(chev).transform,
        chevronContrast: contrast(chev),
      },
    }
  })()`)
}

interface ExpandedFacts {
  ariaExpanded: string | null
  detailHidden: boolean
  detailDisplay: string
  detailHeight: number
  cardHeight: number
  docOverflow: number
  bodyOverflow: number
  cardOverflow: number
  detailOverflow: number
  fullText: string
  answerText: string
  answerContrast: number
  chevronTransform: string
  activeIsToggle: boolean
}

function expandedFacts(context: PageContext): Promise<ExpandedFacts> {
  return context.evaluate<ExpandedFacts>(`(() => {
    const parseColor = (value) => {
      const text = String(value)
      const parts = (text.match(/[0-9.]+/g) || []).map(Number)
      if (text.startsWith("color(")) return parts.slice(0, 3).map((n) => n * 255)
      return parts.slice(0, 3)
    }
    const lum = (rgb) => {
      const values = rgb.map((v) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]
    }
    const background = (node) => {
      for (let current = node; current; current = current.parentElement) {
        const raw = getComputedStyle(current).backgroundColor
        const parts = (String(raw).match(/[0-9.]+/g) || []).map(Number)
        if (parts.length >= 3 && (parts.length < 4 || parts[3] > 0.1)) return parseColor(raw)
      }
      return [255, 255, 255]
    }
    const card = document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"]')
    const block = card.querySelector(".focus-card-answered")
    const toggle = block.querySelector(".focus-card-answered-toggle")
    const detail = block.querySelector(".focus-card-answered-detail")
    const answer = block.querySelector(".focus-card-answered-answer")
    const l1 = lum(parseColor(getComputedStyle(answer).color))
    const l2 = lum(background(answer))
    const box = detail.getBoundingClientRect()
    return {
      ariaExpanded: toggle.getAttribute("aria-expanded"),
      detailHidden: detail.hidden,
      detailDisplay: getComputedStyle(detail).display,
      detailHeight: box.height,
      cardHeight: card.getBoundingClientRect().height,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      detailOverflow: detail.scrollWidth - detail.clientWidth,
      fullText: block.querySelector(".focus-card-answered-full").textContent,
      answerText: answer.textContent,
      answerContrast: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
      chevronTransform: getComputedStyle(block.querySelector(".focus-card-answered-chev")).transform,
      activeIsToggle: document.activeElement === toggle,
    }
  })()`)
}

function assertCollapsed(facts: CollapsedFacts, width: number, theme: string, mobile: boolean): void {
  assert.equal(facts.docOverflow, 0, `${width}px ${theme} document overflows`)
  assert.equal(facts.bodyOverflow, 0, `${width}px ${theme} body overflows`)
  assert.equal(facts.labelText, "已回答")
  assert.equal(facts.toggle.tag, "BUTTON")
  assert.equal(facts.toggle.type, "button")
  assert.equal(facts.toggle.ariaExpanded, "false", `${width}px ${theme} answered starts folded`)
  assert.equal(facts.toggle.focusable, true, `${width}px ${theme} toggle is keyboard reachable`)
  assert.equal(facts.toggle.hitTop && facts.toggle.hitCenter && facts.toggle.hitBottom, true, `${width}px ${theme} toggle row is clickable`)
  if (mobile) assert.ok(facts.toggle.height >= 43.5, `${width}px ${theme} phone tap target ${facts.toggle.height}px`)
  else assert.ok(Math.abs(facts.toggle.height - 28) <= 0.5, `${width}px ${theme} desktop toggle stays 28px at ${facts.toggle.height}px`)
  assert.ok(facts.blockHeight <= 44, `${width}px ${theme} collapsed block stays compact at ${facts.blockHeight.toFixed(1)}px`)
  assert.ok(facts.cardHeight <= (mobile ? 170 : 160), `${width}px ${theme} collapsed card stays short at ${facts.cardHeight.toFixed(1)}px`)
  assert.equal(facts.detailHidden, true, `${width}px ${theme} detail starts hidden`)
  assert.equal(facts.detailDisplay, "none")
  assert.equal(facts.questionText, LONG_QUESTION, "summary keeps the question text")
  assert.equal(facts.questionTitle, "", "summary carries no native title; the hidden detail holds the full question")
  assert.equal(facts.questionOverflow > 0, true, `${width}px ${theme} long question is visually truncated`)
  assert.equal(facts.questionWhiteSpace, "nowrap")
  assert.equal(facts.questionTextOverflow, "ellipsis")
  assert.ok(facts.fullText.includes("自动验收已连续失败"), "full question is present in the hidden detail")
  assert.ok(facts.answerText.includes("继续推进") && facts.answerText.includes("必须换行不溢出"), "full answer is present in the hidden detail")
  assert.equal(facts.toggle.chevronTransform, "none")
  for (const [label, value] of [["label", facts.labelContrast], ["question", facts.questionContrast], ["chevron", facts.toggle.chevronContrast]] as const) {
    assert.ok(value >= 4.5, `${width}px ${theme} ${label} contrast ${value.toFixed(2)}`)
  }
}

function assertWaiting(facts: WaitingFacts, width: number, theme: string, mobile: boolean): void {
  assert.equal(facts.waitingOpen, true, `${width}px ${theme} unanswered question stays expanded`)
  assert.equal(facts.waitingText, OPEN_QUESTION, `${width}px ${theme} unanswered question shows full text`)
  assert.equal(facts.waitingOptions, 2, `${width}px ${theme} unanswered options stay visible`)
  if (mobile) assert.ok(facts.waitingInputHeight >= 43.5, `${width}px ${theme} reply input keeps 44px height`)
  else assert.ok(facts.waitingInputHeight > 0, `${width}px ${theme} reply input stays visible`)
  assert.equal(facts.waitingBlockExpanded, "false", `${width}px ${theme} answered history on the waiting card is folded`)
  assert.equal(facts.waitingBlockHidden, true)
}

interface MotionFrame {
  t: number
  height: number
  detailHeight: number
  opacity: number
  chevronAngle: number
  hidden: boolean
  open: boolean
}

function sampleMotion(context: PageContext, selection: string): Promise<MotionFrame[]> {
  return context.evaluate<MotionFrame[]>(`(async () => {
    const card = document.querySelector('${selection}')
    const block = card.querySelector(".focus-card-answered")
    const toggle = block.querySelector(".focus-card-answered-toggle")
    const detail = block.querySelector(".focus-card-answered-detail")
    const inner = block.querySelector(".focus-card-answered-detail-inner")
    const chev = block.querySelector(".focus-card-answered-chev")
    const angleOf = (node) => {
      const transform = getComputedStyle(node).transform
      const match = transform && transform !== "none" ? transform.match(/matrix\\(([^)]+)\\)/) : null
      if (!match) return 0
      const parts = match[1].split(",").map(Number)
      return Math.round((Math.atan2(parts[1], parts[0]) * 180) / Math.PI)
    }
    const snap = (t) => ({
      t,
      height: card.getBoundingClientRect().height,
      detailHeight: detail.getBoundingClientRect().height,
      opacity: Number.parseFloat(getComputedStyle(inner).opacity),
      chevronAngle: angleOf(chev),
      hidden: detail.hidden,
      open: detail.className.includes("is-open"),
    })
    const frames = [{ ...snap(0), t: -1 }]
    const rect = toggle.getBoundingClientRect()
    toggle.focus()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    hit.click()
    const start = performance.now()
    await new Promise((resolve) => {
      const loop = () => {
        const elapsed = performance.now() - start
        frames.push(snap(elapsed))
        if (elapsed < 420) requestAnimationFrame(loop)
        else resolve(null)
      }
      requestAnimationFrame(loop)
    })
    return frames
  })()`)
}

function assertSmoothOpen(frames: MotionFrame[], collapsed: CollapsedFacts, expanded: ExpandedFacts, width: number, theme: string): void {
  assert.ok(frames.length >= 6, `${width}px ${theme} open sampled ${frames.length} frames`)
  const baseline = frames[0] as MotionFrame
  const end = frames[frames.length - 1] as MotionFrame
  assert.ok(Math.abs(baseline.height - collapsed.cardHeight) <= 1, `${width}px ${theme} open starts folded`)
  assert.ok(Math.abs(end.height - expanded.cardHeight) <= 1, `${width}px ${theme} open settles at ${end.height.toFixed(1)}px`)
  assert.equal(end.hidden, false)
  assert.equal(end.open, true)
  assert.ok(end.opacity >= 0.99, `${width}px ${theme} open ends opaque`)
  const moving = frames.filter((frame) => frame.t >= 0 && frame.height > collapsed.cardHeight + 1 && frame.height < expanded.cardHeight - 1)
  assert.ok(moving.length >= 3, `${width}px ${theme} open shows ${moving.length} intermediate height frames`)
  const total = expanded.cardHeight - collapsed.cardHeight
  let maxDelta = 0
  for (let index = 1; index < frames.length; index += 1) {
    const delta = Math.abs((frames[index] as MotionFrame).height - (frames[index - 1] as MotionFrame).height)
    if (delta > maxDelta) maxDelta = delta
  }
  assert.ok(maxDelta < total * 0.6, `${width}px ${theme} open max frame delta ${maxDelta.toFixed(1)}px under ${(total * 0.6).toFixed(1)}px`)
  assert.ok(frames.some((frame) => frame.opacity > 0.01 && frame.opacity < 0.99), `${width}px ${theme} open fades the inner layer`)
  assert.ok(frames.some((frame) => frame.chevronAngle > 10 && frame.chevronAngle < 170), `${width}px ${theme} open rotates the chevron through intermediate angles`)
  const arrived = frames.find((frame) => frame.t >= 0 && Math.abs(frame.height - expanded.cardHeight) <= 1)
  assert.ok(arrived !== undefined && arrived.t >= 140 && arrived.t <= 400, `${width}px ${theme} open duration settled at ${arrived?.t.toFixed(0)}ms`)
}

function assertSmoothClose(frames: MotionFrame[], collapsed: CollapsedFacts, expanded: ExpandedFacts, width: number, theme: string): void {
  assert.ok(frames.length >= 6, `${width}px ${theme} close sampled ${frames.length} frames`)
  const baseline = frames[0] as MotionFrame
  const end = frames[frames.length - 1] as MotionFrame
  assert.ok(Math.abs(baseline.height - expanded.cardHeight) <= 1, `${width}px ${theme} close starts expanded`)
  assert.ok(Math.abs(end.height - collapsed.cardHeight) <= 1, `${width}px ${theme} close settles at ${end.height.toFixed(1)}px`)
  assert.equal(end.hidden, true, `${width}px ${theme} close hides the detail at the end`)
  assert.equal(end.open, false)
  const moving = frames.filter((frame) => !frame.hidden && frame.height < expanded.cardHeight - 1 && frame.height > collapsed.cardHeight + 1)
  assert.ok(moving.length >= 2, `${width}px ${theme} close shows ${moving.length} intermediate height frames`)
  const total = expanded.cardHeight - collapsed.cardHeight
  let maxDelta = 0
  for (let index = 1; index < frames.length; index += 1) {
    const delta = Math.abs((frames[index] as MotionFrame).height - (frames[index - 1] as MotionFrame).height)
    if (delta > maxDelta) maxDelta = delta
  }
  assert.ok(maxDelta < total * 0.75, `${width}px ${theme} close max frame delta ${maxDelta.toFixed(1)}px under ${(total * 0.75).toFixed(1)}px`)
  assert.ok(frames.some((frame) => frame.opacity > 0.01 && frame.opacity < 0.99), `${width}px ${theme} close fades the inner layer`)
}

function assertExpanded(facts: ExpandedFacts, width: number, theme: string, collapsed: CollapsedFacts): void {
  assert.equal(facts.ariaExpanded, "true", `${width}px ${theme} click expands`)
  assert.equal(facts.detailHidden, false)
  assert.equal(facts.detailDisplay, "grid")
  assert.ok(facts.detailHeight > 40, `${width}px ${theme} full detail grows to ${facts.detailHeight.toFixed(1)}px`)
  assert.ok(facts.cardHeight > collapsed.cardHeight + 30, `${width}px ${theme} expanded card grows`)
  assert.equal(facts.docOverflow, 0, `${width}px ${theme} expanded document overflows`)
  assert.equal(facts.bodyOverflow, 0, `${width}px ${theme} expanded body overflows`)
  assert.equal(facts.cardOverflow, 0, `${width}px ${theme} expanded card overflows`)
  assert.equal(facts.detailOverflow, 0, `${width}px ${theme} expanded detail overflows`)
  assert.equal(facts.fullText, LONG_QUESTION, `${width}px ${theme} expanded shows the whole question`)
  assert.ok(facts.answerText.includes("必须换行不溢出"), `${width}px ${theme} expanded shows the whole answer`)
  assert.ok(facts.answerContrast >= 4.5, `${width}px ${theme} answer contrast ${facts.answerContrast.toFixed(2)}`)
  assert.notEqual(facts.chevronTransform, "none", `${width}px ${theme} chevron turns when open`)
  assert.equal(facts.activeIsToggle, true, `${width}px ${theme} toggle takes focus`)
}

async function verifyViewport(devtools: Devtools, url: string, width: number, height: number, mobile: boolean, theme: string): Promise<void> {
  const from = devtools.events.length
  const session = await openPage(devtools, `${url}#/focus`, width, height, mobile)
  const context = session.context
  try {
    await applyTheme(context, theme)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle')`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${WAIT_ID}"] .focus-answer')`)
    await sleep(200)
    const collapsed = await collapsedFacts(context)
    assertCollapsed(collapsed, width, theme, mobile)
    assertWaiting(await waitingFacts(context), width, theme, mobile)
    const openFrames = await sampleMotion(context, `.focus-item[data-focus-id="${ANSWERED_ID}"]`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle')?.getAttribute('aria-expanded') === 'true'`)
    const expanded = await expandedFacts(context)
    assertExpanded(expanded, width, theme, collapsed)
    assertSmoothOpen(openFrames, collapsed, expanded, width, theme)
    const closeFrames = await sampleMotion(context, `.focus-item[data-focus-id="${ANSWERED_ID}"]`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle')?.getAttribute('aria-expanded') === 'false'`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-detail')?.hidden === true`)
    const folded = await collapsedFacts(context)
    assert.equal(folded.detailHidden, true)
    assert.ok(Math.abs(folded.cardHeight - collapsed.cardHeight) <= 1, `${width}px ${theme} folding restores card height`)
    assertSmoothClose(closeFrames, collapsed, expanded, width, theme)
    await devtools.send("Page.reload", {}, session.sessionId)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle')`)
    await applyTheme(context, theme)
    await sleep(200)
    const reloaded = await collapsedFacts(context)
    assert.equal(reloaded.toggle.ariaExpanded, "false", `${width}px ${theme} reload returns to folded default`)
    assert.equal(reloaded.detailHidden, true)
    const media = mobile
      ? [{ name: "hover", value: "none" }, { name: "prefers-reduced-motion", value: "reduce" }]
      : [{ name: "hover", value: "hover" }, { name: "prefers-reduced-motion", value: "reduce" }]
    await devtools.send("Emulation.setEmulatedMedia", { media: "", features: media }, session.sessionId)
    await sleep(80)
    const reduced = await context.evaluate<{ open: { aria: string | null; hidden: boolean; openClass: boolean; height: number }; close: { aria: string | null; hidden: boolean; height: number } }>(`(() => {
      const card = document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"]')
      const toggle = card.querySelector('.focus-card-answered-toggle')
      const detail = card.querySelector('.focus-card-answered-detail')
      toggle.click()
      const open = {
        aria: toggle.getAttribute('aria-expanded'),
        hidden: detail.hidden,
        openClass: detail.className.includes('is-open'),
        height: card.getBoundingClientRect().height,
      }
      toggle.click()
      const close = {
        aria: toggle.getAttribute('aria-expanded'),
        hidden: detail.hidden,
        height: card.getBoundingClientRect().height,
      }
      return { open, close }
    })()`)
    assert.equal(reduced.open.aria, "true", `${width}px ${theme} reduced motion opens`)
    assert.equal(reduced.open.hidden, false)
    assert.equal(reduced.open.openClass, true)
    assert.ok(Math.abs(reduced.open.height - expanded.cardHeight) <= 1, `${width}px ${theme} reduced motion opens in one frame`)
    assert.equal(reduced.close.aria, "false", `${width}px ${theme} reduced motion closes`)
    assert.equal(reduced.close.hidden, true, `${width}px ${theme} reduced motion hides in the same task`)
    assert.ok(Math.abs(reduced.close.height - collapsed.cardHeight) <= 1, `${width}px ${theme} reduced motion closes in one frame`)
    const restore = mobile ? [{ name: "hover", value: "none" }] : [{ name: "hover", value: "hover" }]
    await devtools.send("Emulation.setEmulatedMedia", { media: "", features: restore }, session.sessionId)
    await sleep(80)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${width}px ${theme} console has errors`)
  } finally {
    await devtools.send("Target.closeTarget", { targetId: session.targetId })
  }
}

function seedFocusFixtures(db: Parameters<typeof createActorFocus>[0], root: string, workspace: string): void {
  createActorFocus(db, {
    id: ANSWERED_ID,
    title: "已答复 focus",
    goal: "验证已回答问句默认折叠",
    cwd: workspace,
    sessionDir: path.join(root, "focus", ANSWERED_ID),
    now: "2026-12-20T02:00:00.000Z",
  })
  updateActorFocusStatus(db, ANSWERED_ID, "running")
  const answered = createQuestion(db, { text: LONG_QUESTION, focusId: ANSWERED_ID, now: new Date("2026-12-20T02:10:00.000Z") })
  answerQuestion(db, { id: answered.id, answer: LONG_ANSWER, now: new Date("2026-12-20T02:20:00.000Z") })
  createActorFocus(db, {
    id: WAIT_ID,
    title: "等待回答 focus",
    goal: "验证未回答问句保持展开",
    cwd: workspace,
    sessionDir: path.join(root, "focus", WAIT_ID),
    now: "2026-12-20T01:00:00.000Z",
  })
  const old = createQuestion(db, { text: OLD_QUESTION, focusId: WAIT_ID, now: new Date("2026-12-20T01:10:00.000Z") })
  answerQuestion(db, { id: old.id, answer: OLD_ANSWER, now: new Date("2026-12-20T01:20:00.000Z") })
  const open = createQuestion(db, { text: OPEN_QUESTION, focusId: WAIT_ID, options: ["继续上线", "先暂停"], now: new Date("2026-12-20T01:30:00.000Z") })
  updateActorFocusState(db, WAIT_ID, "waiting_human", {
    blockedBy: [{ kind: "user", id: open.id, note: OPEN_QUESTION }],
    now: "2026-12-20T01:30:00.000Z",
  })
}

test("answered question blocks stay folded by default and unanswered questions stay open at 1280 and 390 in both themes", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-answer-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-answer-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-answer-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", "--disable-extensions", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  try {
    running = await startServer({ root, agent: "focus-answer-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seedFocusFixtures(db, root, workspace)
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const [width, height, mobile] of [[1280, 900, false], [390, 844, true]] as const) {
      for (const theme of ["light", "dark"]) await verifyViewport(devtools, url, width, height, mobile, theme)
    }
  } finally {
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
