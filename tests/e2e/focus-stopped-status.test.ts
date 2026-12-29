import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { SCHEMA_VERSION } from "../../src/memory/db.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import { createQuestion } from "../../src/memory/questions.ts"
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

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const SHOT_DIR = "/tmp/ctrl-focus-status-fix"
const NOW = "2026-12-22T03:00:00.000Z"
const STOP_ID = "foc-stopped-e2e"
const OLD_WAIT_ID = "foc-stopped-e2e-old-wait"
const WAIT_ID = "foc-stopped-e2e-wait"
const RUN_ID = "foc-stopped-e2e-run"
const LEGACY_BLOCKED_ID = "foc-stopped-e2e-legacy-blocked"
const STOP_REASON = "focus steps 215 reached limit 200"
const STOP_WHY = "连续推进 215 步到达上限，已停止等待重开"
const WAIT_QUESTION = "请确认发布窗口"

interface ListFacts {
  waitHead: string
  waitHidden: boolean
  runHead: string
  waitIds: string[]
  runIds: string[]
  listIds: string[]
  stopChip: string
  stopReason: string
  oldWaitChip: string
  waitChip: string
  legacyBlockedChip: string
  pendingLabel: string
  docOverflow: number
  bodyOverflow: number
}

interface DetailFacts {
  open: boolean
  badge: string
  text: string
  openQuestions: number
  answeredQuestions: number
  answerButtons: number
  reopenButtons: number
  optionLabels: string[]
}

interface QuestionApiPayload {
  open: Array<{ id: string; status: string; text: string; answer: string | null }>
  answered: Array<{ id: string; status: string; text: string; answer: string | null }>
  count: number
}

interface FocusApiPayload {
  item: {
    id: string
    state: string
    actorState?: string
    reason?: string
    why?: string
    asking?: boolean
    blockedBy?: Array<{ kind?: string; id?: string }>
    questions?: Array<{ id: string; status: string; text: string; options?: string[] }>
  }
}

function readListFacts(page: PageContext): Promise<ListFacts> {
  return page.evaluate<ListFacts>(`(() => {
    const text = (id) => document.getElementById(id)?.textContent ?? ""
    const ids = (rootId) => Array.from(document.querySelectorAll("#" + rootId + " .focus-item")).map((node) => node.dataset.focusId || node.dataset.id || "")
    const card = (rootId, id) => document.querySelector("#" + rootId + ' .focus-item[data-focus-id="' + id + '"]')
    const chip = (rootId, id) => card(rootId, id)?.querySelector(".focus-state")?.textContent?.trim() ?? ""
    const reason = (rootId, id) => card(rootId, id)?.querySelector(".focus-why")?.textContent?.trim() ?? ""
    return {
      waitHead: text("focus-wait-head"),
      waitHidden: document.getElementById("focus-wait")?.hidden === true,
      runHead: text("focus-run-head"),
      waitIds: ids("focus-wait"),
      runIds: ids("focus-run"),
      listIds: ids("focus-list"),
      stopChip: chip("focus-list", ${JSON.stringify(STOP_ID)}),
      stopReason: reason("focus-list", ${JSON.stringify(STOP_ID)}),
      oldWaitChip: chip("focus-list", ${JSON.stringify(OLD_WAIT_ID)}),
      waitChip: chip("focus-wait", ${JSON.stringify(WAIT_ID)}),
      legacyBlockedChip: chip("focus-list", ${JSON.stringify(LEGACY_BLOCKED_ID)}),
      pendingLabel: document.getElementById("panel-toggle")?.getAttribute("aria-label") ?? "",
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    }
  })()`)
}

function readDetailFacts(page: PageContext): Promise<DetailFacts> {
  return page.evaluate<DetailFacts>(`(() => {
    const detail = document.getElementById("focus-detail")
    const nodes = detail ? Array.from(detail.querySelectorAll("button")) : []
    const labels = nodes.map((node) => node.textContent.trim())
    const answerNodes = detail ? detail.querySelectorAll('[data-action="answer"], [data-actor-action="answer"]').length : 0
    const options = detail ? Array.from(detail.querySelectorAll(".focus-detail-question-option")).map((node) => node.textContent.trim()) : []
    return {
      open: Boolean(detail && !detail.hidden),
      badge: document.getElementById("focus-detail-badge")?.textContent?.trim() ?? "",
      text: detail?.textContent ?? "",
      openQuestions: detail ? detail.querySelectorAll(".focus-detail-question[data-status='open']").length : 0,
      answeredQuestions: detail ? detail.querySelectorAll(".focus-detail-question-answered").length : 0,
      answerButtons: answerNodes + labels.filter((label) => label === "去回答" || label === "回答").length,
      reopenButtons: labels.filter((label) => label === "重开").length,
      optionLabels: options,
    }
  })()`)
}

function seedFixtures(db: NonNullable<ReturnType<NonNullable<RunningServer["ctx"]["memory"]["handle"]>>>, root: string, workspace: string): string {
  const make = (id: string, title: string, day: number, extra: Record<string, unknown> = {}): void => {
    createActorFocus(db, {
      id,
      title,
      goal: `${title} goal`,
      cwd: workspace,
      sessionDir: path.join(root, "focus", id),
      now: `2026-12-22T03:${String(day).padStart(2, "0")}:00.000Z`,
      ...extra,
    })
  }
  make(STOP_ID, "步数超限停止 focus", 1, { maxSteps: 200 })
  updateActorFocusState(db, STOP_ID, "stopped", {
    reason: STOP_REASON,
    why: STOP_WHY,
    blockedBy: null,
    now: "2026-12-22T03:01:30.000Z",
  })
  make(OLD_WAIT_ID, "旧库存量等待 focus", 2, { maxSteps: 200 })
  db.prepare("UPDATE focus SET actor_state = 'waiting_human', state = 'blocked', blocked_by = NULL, reason = ?, updated_at = ? WHERE id = ?").run(
    STOP_REASON,
    "2026-12-22T03:02:30.000Z",
    OLD_WAIT_ID,
  )
  make(WAIT_ID, "等你处理 focus", 3)
  const question = createQuestion(db, {
    text: WAIT_QUESTION,
    focusId: WAIT_ID,
    options: ["现在", "稍后"],
    now: new Date("2026-12-22T03:03:00.000Z"),
  })
  updateActorFocusState(db, WAIT_ID, "waiting_human", {
    blockedBy: [{ kind: "user", id: question.id, note: question.text }],
    reason: question.text,
    why: question.text,
    now: "2026-12-22T03:03:30.000Z",
  })
  make(RUN_ID, "运行中对比 focus", 4)
  updateActorFocusStatus(db, RUN_ID, "running")
  upsertFocus(db, {
    id: LEGACY_BLOCKED_ID,
    title: "旧 blocked 无人工等待",
    text: "旧 blocked 无人工等待",
    state: "open",
    accept: "验收",
    now: new Date("2026-12-22T03:05:00.000Z"),
  })
  transitionFocus(db, {
    id: LEGACY_BLOCKED_ID,
    state: "blocked",
    why: "等外部依赖",
    system: true,
    systemKind: "internal-migration",
    systemReason: "e2e seed",
    now: new Date("2026-12-22T03:05:00.000Z"),
  })
  return question.id
}

async function apiJson<T>(baseUrl: string, pathname: string): Promise<T> {
  const response = await fetch(new URL(pathname, baseUrl))
  assert.equal(response.ok, true, `${pathname} returned HTTP ${response.status}`)
  return (await response.json()) as T
}

async function waitFor<T>(check: () => Promise<T | undefined | false>, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(100)
  }
}

async function clickReal(devtools: Devtools, page: PageContext, selector: string, label: string): Promise<void> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(async () => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return null
    if (typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "center", inline: "nearest" })
    await new Promise((resolve) => setTimeout(resolve, 80))
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  assert.ok(point, `${label}: missing visible element ${selector}`)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, page.sessionId)
  await sleep(30)
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
}

async function closeDetail(page: PageContext): Promise<void> {
  await page.evaluate(`(async () => {
    const detail = await import("/focus-detail.js")
    detail.closeFocusDetail()
    return true
  })()`)
  await page.waitFor(`document.getElementById("focus-detail")?.hidden === true`, 10_000)
}

async function verifyStoppedDetail(page: PageContext, label: string, name: string, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(`(() => {
    const button = document.querySelector('#focus-list .focus-item[data-focus-id="${STOP_ID}"] .focus-detail-open')
    button.click()
    return true
  })()`)
  await page.waitFor(
    `document.getElementById("focus-detail")?.hidden === false
      && document.getElementById("focus-detail-badge")?.textContent?.trim() === "已停止 · 步数超限"
      && document.getElementById("focus-detail")?.textContent?.includes(${JSON.stringify(STOP_REASON)})`,
    15_000,
  )
  await sleep(150)
  const stopDetail = await readDetailFacts(page)
  assert.equal(stopDetail.open, true, `${label} stopped detail opens`)
  assert.equal(stopDetail.badge, "已停止 · 步数超限", `${label} stopped detail badge shows the exact reason label`)
  assert.ok(stopDetail.text.includes(STOP_REASON), `${label} stopped detail shows the reason text`)
  assert.equal(stopDetail.openQuestions, 0, `${label} stopped detail has no open question box`)
  assert.equal(stopDetail.text.includes("等你处理"), false, `${label} stopped detail does not ask the user to handle it`)
  assert.equal(stopDetail.answerButtons, 0, `${label} stopped detail has no answer button`)
  assert.ok(stopDetail.reopenButtons > 0, `${label} stopped detail offers reopen`)
  await page.screenshot(path.join(SHOT_DIR, `stopped-${name}-${theme}.png`))
  await closeDetail(page)
}

async function verifyWaitingDetail(page: PageContext, label: string, name: string, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(`(() => {
    const button = document.querySelector('#focus-wait .focus-item[data-focus-id="${WAIT_ID}"] .focus-detail-open')
    button.click()
    return true
  })()`)
  await page.waitFor(
    `document.getElementById("focus-detail")?.hidden === false
      && document.getElementById("focus-detail-badge")?.textContent?.trim() === "等你处理"
      && Boolean(document.querySelector('#focus-detail .focus-detail-question[data-status="open"] .focus-detail-question-option'))`,
    15_000,
  )
  await sleep(150)
  const waitDetail = await readDetailFacts(page)
  assert.equal(waitDetail.open, true, `${label} waiting detail opens`)
  assert.equal(waitDetail.badge, "等你处理", `${label} waiting detail badge stays 等你处理`)
  assert.equal(waitDetail.openQuestions, 1, `${label} waiting detail shows one open question`)
  assert.ok(waitDetail.text.includes(WAIT_QUESTION), `${label} waiting detail shows the question text`)
  assert.deepEqual(waitDetail.optionLabels, ["现在", "稍后"], `${label} waiting detail shows the question options`)
  assert.ok(waitDetail.answerButtons > 0, `${label} waiting detail offers an answer action`)
  await page.screenshot(path.join(SHOT_DIR, `waiting-${name}-${theme}.png`))
}

async function verifyApiStates(baseUrl: string): Promise<string> {
  const stopApi = await apiJson<FocusApiPayload>(baseUrl, `/api/v1/focus/${STOP_ID}`)
  assert.equal(stopApi.item.state, "stopped", "API exposes explicit stopped state")
  assert.equal(stopApi.item.actorState, "stopped", "API exposes stopped actorState")
  assert.equal(stopApi.item.reason, STOP_REASON)
  const oldWaitApi = await apiJson<FocusApiPayload>(baseUrl, `/api/v1/focus/${OLD_WAIT_ID}`)
  assert.equal(oldWaitApi.item.state, "stopped", "API derives stopped for an unmigrated waiting row without a question")
  assert.equal(oldWaitApi.item.actorState, "stopped", "API derives stopped actorState for an unmigrated waiting row")
  assert.equal(oldWaitApi.item.reason, STOP_REASON)
  const waitApi = await apiJson<FocusApiPayload>(baseUrl, `/api/v1/focus/${WAIT_ID}`)
  assert.equal(waitApi.item.state, "blocked", "real user question keeps blocked state")
  assert.equal(waitApi.item.actorState, "waiting_human", "real user question keeps waiting_human actorState")
  assert.equal(waitApi.item.asking, true, "real user question is asking")
  const question = waitApi.item.questions?.find((entry) => entry.id !== undefined && entry.status === "open")
  assert.ok(question, "real user question is open")
  const legacyApi = await apiJson<FocusApiPayload>(baseUrl, `/api/v1/focus/${LEGACY_BLOCKED_ID}`)
  assert.equal(legacyApi.item.state, "blocked", "legacy blocked without user ref stays blocked in API")
  assert.equal(legacyApi.item.asking, false, "legacy blocked without user ref is not asking")
  const runApi = await apiJson<FocusApiPayload>(baseUrl, `/api/v1/focus/${RUN_ID}`)
  assert.equal(runApi.item.state, "doing", "running focus stays doing for contrast")
  return question.id
}

async function verifyLegacyNotice(page: PageContext): Promise<void> {
  const legacyNotice = await page.evaluate<{ displayKind: string; label: string }>(`(async () => {
    const notice = await import("/notice-card.js")
    const entry = notice.focusNoticeEntry({
      id: "evt-legacy-budget",
      seq: 1,
      ts: ${JSON.stringify(NOW)},
      type: "focus_notice",
      data: { focusId: "foc-legacy-budget", kind: "blocked_user", title: "任务等你确认", summary: ${JSON.stringify(STOP_REASON)} },
    })
    return { displayKind: entry ? entry.displayKind : "", label: entry ? notice.noticeKindLabel(entry.displayKind) : "" }
  })()`)
  assert.equal(legacyNotice.displayKind, "stopped", "legacy blocked_user notice with budget summary renders as stopped")
  assert.equal(legacyNotice.label, "已停止")
}

async function verifyAnswerFlow(devtools: Devtools, page: PageContext, baseUrl: string, questionId: string): Promise<void> {
  await page.evaluate(`(() => {
    document.querySelector('#focus-wait .focus-item[data-focus-id="${WAIT_ID}"] .focus-detail-open').click()
    return true
  })()`)
  await page.waitFor(
    `document.getElementById("focus-detail")?.hidden === false
      && Boolean(document.querySelector('#focus-detail .focus-detail-question[data-status="open"] .focus-detail-question-option'))`,
    15_000,
  )
  await clickReal(devtools, page, '#focus-detail .focus-detail-question[data-status="open"] .focus-detail-question-option', "answer option")
  const answeredQuestion = await waitFor(async () => {
    const payload = await apiJson<QuestionApiPayload>(baseUrl, "/api/v1/questions")
    if (payload.open.some((question) => question.id === questionId)) return false
    const found = payload.answered.find((question) => question.id === questionId)
    if (found === undefined) return false
    return found.status === "answered" && found.answer === "现在" ? found : false
  }, "question answered via API")
  assert.equal(answeredQuestion.status, "answered")
  assert.equal(answeredQuestion.answer, "现在")
  await page.waitFor(
    `document.getElementById("focus-wait-head")?.textContent === "等你处理 0"
      && !document.querySelector('#focus-wait .focus-item[data-focus-id="${WAIT_ID}"]')`,
    20_000,
  )
  const afterFacts = await readListFacts(page)
  assert.deepEqual(afterFacts.waitIds, [], "answering the real question empties the wait group")
  assert.equal(afterFacts.waitHidden, true, "wait group hides after the question is answered")
  assert.equal(afterFacts.pendingLabel, "导航", "pending badge clears after the real question is answered")
  const afterApi = await apiJson<FocusApiPayload>(baseUrl, `/api/v1/focus/${WAIT_ID}`)
  assert.notEqual(afterApi.item.state, "blocked", "answered focus leaves blocked state")
  assert.ok(afterApi.item.actorState === "active" || afterApi.item.actorState === "queued", `answered focus actorState is active/queued, got ${afterApi.item.actorState}`)
  await page.waitFor(
    `!document.querySelector('#focus-detail .focus-detail-question[data-status="open"]')
      && Boolean(document.querySelector('#focus-detail .focus-detail-question-answered[data-question-id="${questionId}"]'))`,
    20_000,
  )
  const afterDetail = await readDetailFacts(page)
  assert.equal(afterDetail.openQuestions, 0, "answered question box disappears from detail")
  assert.ok(afterDetail.answeredQuestions > 0, "answered question line appears in detail")
  assert.ok(afterDetail.text.includes(WAIT_QUESTION), "answered detail still shows the question text")
  assert.ok(afterDetail.text.includes("已回答"), "answered detail marks the question as answered")
  await page.screenshot(path.join(SHOT_DIR, "answered-desktop-light.png"))
}

async function verifyCombo(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark"): Promise<void> {
  const name = viewport.mobile ? "mobile" : "desktop"
  const label = `${name} ${theme}`
  const from = devtools.events.length
  const page = await openPage(devtools, `${url}#/focus`, viewport, theme)
  try {
    await page.waitFor(
      `Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${STOP_ID}"]'))
        && Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${OLD_WAIT_ID}"]'))
        && Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${LEGACY_BLOCKED_ID}"]'))
        && Boolean(document.querySelector('#focus-wait .focus-item[data-focus-id="${WAIT_ID}"]'))
        && Boolean(document.querySelector('#focus-run .focus-item[data-focus-id="${RUN_ID}"]'))`,
      25_000,
    )
    await sleep(200)
    const facts = await readListFacts(page)
    assert.equal(facts.waitHead, "等你处理 1", `${label} only the real waiting focus counts toward 等你处理`)
    assert.equal(facts.waitHidden, false, `${label} wait group is visible`)
    assert.deepEqual(facts.waitIds, [WAIT_ID], `${label} wait group holds only the real ask_user focus`)
    assert.deepEqual(facts.runIds, [RUN_ID], `${label} running focus stays in the run group`)
    assert.ok(facts.listIds.includes(STOP_ID), `${label} stopped focus renders in the ordinary list`)
    assert.ok(facts.listIds.includes(OLD_WAIT_ID), `${label} legacy waiting row derives stopped in the ordinary list`)
    assert.ok(facts.listIds.includes(LEGACY_BLOCKED_ID), `${label} legacy blocked without user wait stays in the ordinary list`)
    assert.equal(facts.listIds.includes(WAIT_ID), false, `${label} real waiting focus is not duplicated in the ordinary list`)
    assert.equal(facts.listIds.includes(RUN_ID), false, `${label} running focus is not duplicated in the ordinary list`)
    assert.equal(facts.stopChip, "已停止 · 步数超限", `${label} stopped card shows the step-limit reason`)
    assert.ok(facts.stopReason.includes(STOP_REASON), `${label} stopped card renders the raw reason`)
    assert.equal(facts.oldWaitChip, "已停止 · 步数超限", `${label} derived stopped card also shows the step-limit reason`)
    assert.equal(facts.waitChip, "等你处理", `${label} real waiting card keeps 等你处理`)
    assert.equal(facts.legacyBlockedChip, "已阻塞", `${label} legacy blocked card without user ref shows 已阻塞`)
    assert.equal(facts.pendingLabel, "导航（1 项待处理）", `${label} pending badge counts only the real human wait`)
    assert.equal(facts.docOverflow, 0, `${label} document does not overflow horizontally`)
    assert.equal(facts.bodyOverflow, 0, `${label} body does not overflow horizontally`)
    await page.screenshot(path.join(SHOT_DIR, `list-${name}-${theme}.png`))
    await verifyStoppedDetail(page, label, name, theme)
    await page.waitFor(`Boolean(document.querySelector('#focus-wait .focus-item[data-focus-id="${WAIT_ID}"]'))`, 10_000)
    await verifyWaitingDetail(page, label, name, theme)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

test("stopped focus is separated from real waiting focus across viewports and themes, and answering a real question wakes it", { timeout: 180_000 }, async () => {
  await mkdir(SHOT_DIR, { recursive: true })
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-stopped-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-stopped-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-stopped-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    running = await startServer({
      root,
      agent: "focus-stopped-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
      focusRuntime: new FakeFocusActorRuntime(),
    })
    assert.equal(SCHEMA_VERSION, 68)
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seedFixtures(db, root, workspace)
    const baseUrl = `http://127.0.0.1:${running.port}/`
    const questionId = await verifyApiStates(baseUrl)

    const devtools = await connect(await waitForSocket(port))
    try {
      for (const viewport of [DESKTOP, MOBILE]) {
        for (const theme of ["light", "dark"] as const) await verifyCombo(devtools, baseUrl, viewport, theme)
      }

      const from = devtools.events.length
      const page = await openPage(devtools, `${baseUrl}#/focus`, DESKTOP, "light")
      try {
        await page.waitFor(
          `Boolean(document.querySelector('#focus-wait .focus-item[data-focus-id="${WAIT_ID}"]'))
            && Boolean(document.querySelector('#focus-list .focus-item[data-focus-id="${STOP_ID}"]'))`,
          25_000,
        )
        await verifyLegacyNotice(page)
        await verifyAnswerFlow(devtools, page, baseUrl, questionId)
        assert.deepEqual(consoleErrors(devtools.events, from), [], "answer flow keeps the console clean")
      } finally {
        await page.close()
      }
    } finally {
      devtools.close()
    }
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
