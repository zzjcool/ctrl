import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { LlmClient, LlmCompleteRequest } from "../../src/engine/durable.ts"
import { openSession } from "../../src/engine/log.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { writeFocusNotice } from "../../src/server/focus-notice.ts"
import { serviceNoticeData } from "../../src/server/focus-runtime-wiring.ts"
import { noticeWriter } from "../../src/server/wake.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { rmTree } from "../support/scratch.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  noOverflow,
  openPage,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const SHOTS = process.env.FOCUS_CARD_SHOTS_DIR ?? ""

const CARD = [
  "```intelligent-ui",
  "## 📅 每日日程提醒",
  "",
  '{@body const [tab, setTab] = useState("今天 · 12/27 周日")}',
  '<metric label="未来三天安排" value={3} unit="项" note="今天 1 项 · 明天 1 项 · 后天 1 项"/>',
  '<tabs tabs={["今天 · 12/27 周日", "明天 · 12/28 周一", "后天 · 12/29 周二"]} value={tab} onChange={setTab}/>',
  '{#if tab === "今天 · 12/27 周日"}',
  '<card padding={4} gap={2}>',
  '  <row gap={2}><badge tone="accent">航班出行</badge><caption>主日历</caption></row>',
  '  <title size="md">CZ0000 示例出发 T3 → 示例到达 T4</title>',
  '  <keyvalue items={[["时间", "18:30–20:35"], ["航空公司", "示例航空"], ["出发", "示例出发机场 T3 航站楼"], ["到达", "示例到达机场 T4 航站楼"]]}/>',
  "</card>",
  '{:else if tab === "明天 · 12/28 周一"}',
  '<card padding={4} gap={2}>',
  '  <row gap={2}><badge tone="neutral">全天</badge><caption>主日历</caption></row>',
  '  <title size="md">示例信用卡账单</title>',
  '  <text muted>全天事项 · 无具体时间</text>',
  "</card>",
  "{:else}",
  '<card padding={4} gap={2}>',
  '  <title size="md">无安排</title>',
  '  <text muted>12/29 周二没有日程或待办。</text>',
  "</card>",
  "{/if}",
  '<alert tone="warning" title="重点提醒">',
  '  <text>今天建议约 16:30 提前 2 小时到机场，带好证件并留意值机/行李托运；明天留意示例信用卡账单；三天内无时间冲突。</text>',
  "</alert>",
  '<row gap={2} wrap>',
  '  <badge tone="success">只读查询</badge>',
  '  <caption>覆盖日历：中国节假日、TDMQ、主日历（3 个）· 更新于 2026-12-27 08:20（Asia/Shanghai）</caption>',
  "</row>",
  "```",
].join("\n")

interface Fixture {
  running: RunningServer
  devtools: Devtools
  chrome: ReturnType<typeof spawnChrome>
  url: string
  root: string
  workspace: string
  profile: string
  calls: LlmCompleteRequest[]
  llm: LlmClient
}

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-final-card-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-final-card-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-final-card-chrome-"))
  const calls: LlmCompleteRequest[] = []
  const llm: LlmClient = {
    model: "fake-model",
    async complete(request) {
      calls.push(request)
      const last = request.messages[request.messages.length - 1]
      const prompt = typeof last?.content === "string" ? last.content : ""
      const fence = prompt.match(/```intelligent-ui\n[\s\S]*?\n```/g)?.at(-1)
      return {
        text: fence ?? "已收到",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
  const running = await startServer({
    root,
    agent: "final-card-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { enabled: false },
    createLlm: () => llm,
  })
  try {
    const db = running.ctx.memory.handle()
    assert.ok(db)
    setSettings(db, { noticeReportDebounceMs: 0 })
    createActorFocus(db, {
      id: "foc-trigger-final-card",
      title: "每日日程提醒（今天/明天/后天）",
      goal: "生成每日日程 intelligent-ui 卡片",
      cwd: workspace,
      sessionDir: path.join(workspace, "focus-sessions", "foc-trigger-final-card"),
      triggerId: "trg-daily-card",
      triggerName: "每日日程提醒（今天/明天/后天）",
    })
    updateActorFocusState(db, "foc-trigger-final-card", "done", { deliverable: `今日日程已整理：\n${CARD}` })
    const data = serviceNoticeData({
      focusId: "foc-trigger-final-card",
      kind: "done",
      text: "focus foc-trigger-final-card done: 已生成卡片",
      at: "2026-12-27T00:20:00.000Z",
    }, db)
    assert.ok(data)
    const written = writeFocusNotice(noticeWriter(running.ctx), data)
    assert.equal(written.kind, "written")
    const session = openSession("main", { home: running.ctx.agentHome })
    const deadline = Date.now() + 20_000
    let delivered = false
    while (Date.now() < deadline) {
      delivered = session.events().some((event) => event.type === "assistant_message" && event.data.text === CARD)
      if (delivered) break
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    assert.equal(delivered, true, "main report turn delivered the finalReply card")
    assert.equal(calls.length, 1)
    const notice = session.events().find((event) => event.type === "focus_notice")
    assert.ok(notice && notice.data.finalReply === `今日日程已整理：\n${CARD}`)
    const port = await freePort()
    const chrome = spawnChrome(profile, port)
    const devtools = await connect(await waitForSocket(port))
    return { running, devtools, chrome, url: `http://127.0.0.1:${running.port}/`, root, workspace, profile, calls, llm }
  } catch (error) {
    await running.close()
    clearSettingsCache()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
    throw error
  }
}

async function closeFixture(fixture: Fixture): Promise<void> {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.running.close()
  clearSettingsCache()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

function shotFile(name: string): string {
  return SHOTS === "" ? "" : path.join(SHOTS, name)
}

function snapshot(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const fences = Array.from(document.querySelectorAll('.fence-iui'))
    const fence = fences.find((node) => node.dataset.iuiState === 'ok')
    if (!fence) return { count: fences.length, ok: false }
    const tabs = Array.from(fence.querySelectorAll('.iui-tabs .iui-tab')).map((button) => ({
      label: button.textContent,
      selected: button.getAttribute('aria-selected'),
    }))
    return {
      count: fences.length,
      ok: true,
      metric: fence.querySelector('.iui-metric-number')?.textContent ?? '',
      metricNote: fence.querySelector('.iui-metric-note')?.textContent ?? '',
      tabs,
      alert: fence.querySelector('.iui-alert-body')?.textContent ?? '',
      alertTitle: fence.querySelector('.iui-alert-title')?.textContent ?? '',
      text: fence.textContent ?? '',
      noticeKind: document.querySelector('.row-notice .notice-card')?.getAttribute('data-notice-kind') ?? '',
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
    }
  })()`)
}

async function scenario(devtools: Devtools, url: string, viewport: Viewport, scheme: "light" | "dark", name: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, viewport, scheme)
  try {
    await page.waitFor(`Boolean(document.querySelector('.row-agent .fence-iui[data-iui-state="ok"] .iui-metric-number'))`, 20_000)
    const before = await snapshot(page)
    assert.equal(before.ok, true)
    assert.equal(before.count, 1, "only the assistant finalReply renders the card")
    assert.equal(before.metric, "3")
    assert.match(before.metricNote, /今天 1 项/)
    assert.equal(before.tabs.length, 3)
    assert.deepEqual(before.tabs.map((tab: any) => tab.label), ["今天 · 12/27 周日", "明天 · 12/28 周一", "后天 · 12/29 周二"])
    assert.equal(before.tabs[0].selected, "true")
    assert.match(before.alertTitle, /重点提醒/)
    assert.match(before.alert, /示例信用卡账单/)
    assert.equal(before.noticeKind, "done")
    assert.equal(before.dark, scheme === "dark")
    assert.equal(await noOverflow(page), true)
    if (SHOTS !== "") await page.screenshot(shotFile(`${name}-${scheme}.png`))
    await page.evaluate(`(() => {
      const tabs = document.querySelectorAll('.row-agent .fence-iui[data-iui-state="ok"] .iui-tabs .iui-tab')
      tabs[1].click()
      return tabs.length
    })()`)
    await page.waitFor(`document.querySelector('.row-agent .fence-iui[data-iui-state="ok"]')?.textContent?.includes('示例信用卡账单') ?? false`, 5_000)
    const after = await snapshot(page)
    assert.equal(after.tabs[1].selected, "true")
    assert.equal(after.tabs[0].selected, "false")
    assert.match(after.text, /示例信用卡账单/)
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    await page.close()
  }
}

test("a trigger focus finalReply renders as an interactive card at desktop and mobile in light and dark", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  try {
    await scenario(fixture.devtools, fixture.url, DESKTOP, "light", "desktop")
    await scenario(fixture.devtools, fixture.url, DESKTOP, "dark", "desktop")
    await scenario(fixture.devtools, fixture.url, MOBILE, "light", "mobile")
    await scenario(fixture.devtools, fixture.url, MOBILE, "dark", "mobile")
  } finally {
    await closeFixture(fixture)
  }
})
