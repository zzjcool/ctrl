import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import {
  OPENUI_BAR_LIMIT,
  OPENUI_OPTION_LIMIT,
  OPENUI_SOURCE_LIMIT,
  OPENUI_TABLE_COLUMN_LIMIT,
  OPENUI_TABLE_ROW_LIMIT,
} from "../../src/web/public/openui-base.js"
import { renderMarkdown } from "../../src/web/public/markdown.js"
import { openuiPaint, setOpenuiFocusSender, setOpenuiMainSender } from "../../src/web/public/openui.js"
import { FakeElement, fireEvent, makeDocument, openuiHost } from "../support/openui-dom.ts"

const SAMPLE = [
  "$workers = 12",
  "$cache = false",
  '$mode = "均衡"',
  '$note = ""',
  "limit = $workers * 1.4",
  'title = TextContent("产能与成本", "title")',
  'metric = Metric("预计吞吐", limit + 35, "单/秒", $cache ? "已开启缓存" : "未开启缓存")',
  'chart = BarChart("各节点负载", ["A", "B", "C"], [$workers * 2, $workers * 3, $workers * 4])',
  'table = Table(["节点", "负载"], [["A", $workers * 2], ["B", $workers * 3]])',
  'controls = Card([TextContent("调参", "small"), Slider("并发", 1, 64, 1, $workers), Row([Toggle("缓存", $cache), Select("模式", ["均衡", "延迟优先", "吞吐优先"], $mode), Input("备注", "给 main 留言", $note)])])',
  'action = @ToAssistant("应用配置", {workers: $workers, cache: $cache, mode: $mode, note: $note})',
  'buttons = Row([Button("应用", action, "primary"), Button("重置", @Reset($workers, $cache, $mode, $note))])',
  "root = Stack([title, metric, chart, table, controls, buttons])",
].join("\n")

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function allElements(node: FakeElement): FakeElement[] {
  const found: FakeElement[] = []
  const walk = (current: FakeElement): void => {
    for (const child of current.children) {
      if (child.nodeType !== 1) continue
      const el = child as FakeElement
      found.push(el)
      walk(el)
    }
  }
  walk(node)
  return found
}

test("renderer builds every whitelisted component and reuses DOM on repaint", () => {
  const { host } = openuiHost(SAMPLE)
  const inst = openuiPaint(host)
  assert.equal(host.getAttribute("data-openui-state"), "ok")
  assert.equal(host.querySelector(".openui-tag")?.textContent, "openui")
  assert.equal(host.querySelector(".openui-head")?.hidden, false)
  assert.equal(host.querySelector(".openui-stream")?.hidden, true)
  assert.equal(inst.rootEl.className, "openui-stack")
  assert.equal(host.querySelector(".openui-text.is-title")?.textContent, "产能与成本")
  assert.equal(host.querySelector(".openui-metric-number")?.textContent, "51.8")
  assert.equal(host.querySelector(".openui-metric-unit")?.textContent, "单/秒")
  assert.equal(host.querySelector(".openui-metric-note")?.textContent, "未开启缓存")
  assert.equal(host.querySelector(".openui-chart-title")?.textContent, "各节点负载")
  assert.equal(host.querySelector(".openui-chart-svg")?.getAttribute("class"), "openui-chart-svg")
  assert.equal(host.querySelector(".openui-chart-svg")?.getAttribute("viewBox"), "0 0 640 220")
  assert.equal(host.querySelectorAll(".openui-bar").length, 3)
  assert.equal(host.querySelectorAll(".openui-chart-svg .openui-chart-grid-line").length, 4)
  assert.equal(host.querySelectorAll(".openui-chart-svg .openui-chart-axis-label").length, 7)
  assert.equal(host.querySelectorAll(".openui-chart-svg .openui-chart-value").length, 3)
  assert.equal(host.querySelector(".openui-chart-tip")?.hidden, true)
  assert.equal(host.querySelectorAll(".openui-table thead th").length, 2)
  assert.equal(host.querySelectorAll(".openui-table thead th")[1]?.getAttribute("class"), "is-num")
  const rows = host.querySelectorAll(".openui-table tbody tr")
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0]?.children.map((cell) => cell.textContent), ["A", "24"])
  assert.equal((rows[0]?.children[1] as FakeElement | undefined)?.getAttribute("class"), "is-num")
  assert.equal((rows[1]?.children[0] as FakeElement | undefined)?.getAttribute("data-label"), "节点")
  assert.equal(host.querySelectorAll(".openui-card").length, 1)
  const slider = host.querySelector(".openui-slider") as FakeElement
  assert.equal(slider.getAttribute("type"), "range")
  assert.equal(slider.getAttribute("min"), "1")
  assert.equal(slider.getAttribute("max"), "64")
  assert.equal(slider.value, "12")
  assert.equal(host.querySelector(".openui-slider-value")?.textContent, "12")
  const toggle = host.querySelector(".openui-toggle") as FakeElement
  assert.equal(toggle.getAttribute("role"), "switch")
  assert.equal(toggle.getAttribute("aria-checked"), "false")
  assert.equal(toggle.querySelector(".openui-toggle-thumb")?.tagName, "SPAN")
  const select = host.querySelector(".openui-select") as FakeElement
  assert.deepEqual(select.children.map((node) => node.textContent), ["均衡", "延迟优先", "吞吐优先"])
  assert.equal(select.value, "均衡")
  const input = host.querySelector(".openui-input") as FakeElement
  assert.equal(input.getAttribute("placeholder"), "给 main 留言")
  assert.equal(input.getAttribute("maxlength"), "500")
  const buttons = host.querySelectorAll(".openui-button")
  assert.deepEqual(buttons.map((button) => button.textContent), ["应用", "重置"])
  assert.equal(buttons[0]?.className, "openui-button is-primary")
  assert.equal(buttons[0]?.getAttribute("type"), "button")
  const again = openuiPaint(host)
  assert.equal(again.rootEl, inst.rootEl)
  assert.equal(host.querySelector(".openui-slider"), slider)
})

test("renderer skips unknown components and avoids nested cards", () => {
  const source = 'root = Stack([TextContent("a"), Bogus("x"), "bare", Card([Card([TextContent("inner")])])])'
  const { host } = openuiHost(source)
  openuiPaint(host)
  assert.equal(host.querySelectorAll(".openui-card").length, 1)
  assert.equal(host.querySelectorAll(".openui-card .openui-card").length, 0)
  assert.equal(host.querySelectorAll(".openui-card .openui-stack").length, 1)
  const texts = host.querySelectorAll(".openui-text").map((node) => node.textContent)
  assert.deepEqual(texts, ["a", "bare", "inner"])
  assert.equal(host.querySelectorAll("bogus").length, 0)
})

test("renderer keeps controls and root node identity across streaming updates", () => {
  const base = [
    "$workers = 12",
    'slider = Slider("并发", 1, 64, 1, $workers)',
    'metric = Metric("值", $workers * 2)',
    "root = Stack([metric, slider])",
  ].join("\n")
  const { host } = openuiHost(base, { streaming: true })
  const first = openuiPaint(host)
  const slider = host.querySelector(".openui-slider") as FakeElement
  assert.equal(host.querySelector(".openui-stream")?.hidden, false)
  assert.equal(host.querySelector(".openui-stream")?.textContent, "生成中…")
  slider.value = "20"
  fireEvent(slider, "input")
  assert.equal(host.querySelector(".openui-metric-number")?.textContent, "40")
  const next = [
    "$workers = 12",
    'slider = Slider("并发", 1, 64, 1, $workers)',
    'metric = Metric("值", $workers * 2)',
    'note = TextContent("追加说明")',
    "root = Stack([metric, note, slider])",
  ].join("\n")
  host.setAttribute("data-openui-src", next)
  const second = openuiPaint(host)
  assert.equal(second.rootEl, first.rootEl)
  assert.equal(host.querySelector(".openui-slider"), slider)
  assert.equal(slider.value, "20")
  assert.equal(host.querySelector(".openui-metric-number")?.textContent, "40")
  assert.equal(host.querySelectorAll(".openui-text").at(-1)?.textContent, "追加说明")
  host.setAttribute("data-openui-streaming", "0")
  const final = openuiPaint(host)
  assert.equal(final.rootEl, first.rootEl)
  assert.equal(host.querySelector(".openui-slider"), slider)
  assert.equal(host.querySelector(".openui-stream")?.hidden, true)
})

test("unfinished streaming root shows a placeholder and resolves incrementally", () => {
  const { host } = openuiHost('$workers = 12\nroot = Stack([Metric("m", $workers * 2)]', { streaming: true })
  openuiPaint(host)
  assert.equal(host.getAttribute("data-openui-state"), "ok")
  assert.equal(host.querySelector(".openui-pending")?.textContent, "正在生成交互界面…")
  assert.equal(host.querySelector(".openui-stream")?.textContent, "正在生成交互界面…")
  host.setAttribute("data-openui-src", '$workers = 12\nroot = Stack([Metric("m", $workers * 2)])')
  openuiPaint(host)
  assert.equal(host.querySelector(".openui-pending"), null)
  assert.equal(host.querySelector(".openui-metric-number")?.textContent, "24")
  assert.equal(host.querySelector(".openui-stream")?.textContent, "生成中…")
  host.setAttribute("data-openui-streaming", "0")
  openuiPaint(host)
  assert.equal(host.querySelector(".openui-stream")?.hidden, true)
})

test("hostile strings stay literal and never create markup or event attributes", async () => {
  const source = [
    "$note = \"\"",
    't = TextContent("<script>alert(1)</script>", "body")',
    'm = Metric("<img src=x onerror=alert(1)>", 1, "<b>u</b>", "<svg onload=1>")',
    'table = Table(["<script>"], [["<img src=x>"]] )',
    'select = Select("s", ["<option>", "<b>"], $pick)',
    'input = Input("i", "\\" onfocus=\\"alert(1)", $note)',
    'button = Button("<script>提交</script>", @ToAssistant("<b>消息</b>"))',
    "$pick = 1",
    "root = Stack([t, m, table, select, input, button])",
  ].join("\n")
  const { host } = openuiHost(source)
  openuiPaint(host)
  assert.equal(host.querySelector(".openui-text")?.textContent, "<script>alert(1)</script>")
  assert.equal(host.querySelector(".openui-metric-label")?.textContent, "<img src=x onerror=alert(1)>")
  assert.equal(host.querySelector(".openui-metric-unit")?.textContent, "<b>u</b>")
  assert.equal(host.querySelector(".openui-metric-note")?.textContent, "<svg onload=1>")
  assert.equal(host.querySelector(".openui-table td")?.textContent, "<img src=x>")
  assert.equal(host.querySelector(".openui-button")?.textContent, "<script>提交</script>")
  const elements = allElements(host)
  assert.equal(elements.some((node) => node.tagName === "SCRIPT" || node.tagName === "IMG" || node.tagName === "B"), false)
  assert.equal(elements.some((node) => [...node.attributes.keys()].some((name) => name.startsWith("on"))), false)
  const files = [
    "openui-base.js",
    "openui-parse.js",
    "openui-dsl.js",
    "openui-dom.js",
    "openui-components.js",
    "openui.js",
    "openui-send.js",
  ]
  for (const file of files) {
    const text = await readFile(new URL(`../../src/web/public/${file}`, import.meta.url), "utf8")
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|srcdoc|document\.write)\b/.test(text), false, file)
    assert.equal(/\bnew\s+Function\b|\beval\s*\(/.test(text), false, file)
  }
  const markdown = renderMarkdown(`\`\`\`openui\n${source}\n\`\`\``)
  assert.ok(!markdown.includes("<script>"))
  assert.ok(!markdown.includes('onfocus="'))
})

test("renderer truncates chart bars, table rows and columns, and select options", () => {
  const labels = Array.from({ length: OPENUI_BAR_LIMIT + 5 }, (_, index) => `L${index}`)
  const values = Array.from({ length: OPENUI_BAR_LIMIT + 5 }, (_, index) => index + 1)
  const columns = Array.from({ length: OPENUI_TABLE_COLUMN_LIMIT + 2 }, (_, index) => `c${index}`)
  const rows = Array.from({ length: OPENUI_TABLE_ROW_LIMIT + 5 }, (_, row) =>
    `[${Array.from({ length: OPENUI_TABLE_COLUMN_LIMIT + 2 }, (_, col) => `"${row}-${col}"`).join(",")}]`,
  )
  const options = Array.from({ length: OPENUI_OPTION_LIMIT + 5 }, (_, index) => `"o${index}"`)
  const source = [
    '$pick = "o0"',
    `chart = BarChart("T", [${labels.map((label) => `"${label}"`).join(",")}], [${values.join(",")}])`,
    `table = Table([${columns.map((col) => `"${col}"`).join(",")}], [${rows.join(",")}])`,
    `select = Select("S", [${options.join(",")}], $pick)`,
    "root = Stack([chart, table, select])",
  ].join("\n")
  const { host } = openuiHost(source)
  openuiPaint(host)
  assert.equal(host.querySelectorAll(".openui-bar").length, OPENUI_BAR_LIMIT)
  assert.equal(host.querySelectorAll(".openui-table thead th").length, OPENUI_TABLE_COLUMN_LIMIT)
  assert.equal(host.querySelectorAll(".openui-table tbody tr").length, OPENUI_TABLE_ROW_LIMIT)
  assert.equal(host.querySelectorAll(".openui-table tbody tr")[0]?.children.length, OPENUI_TABLE_COLUMN_LIMIT)
  assert.equal(host.querySelectorAll(".openui-select option").length, OPENUI_OPTION_LIMIT)
})

test("chart tooltip responds to hover, focus and click and follows a resize repaint", () => {
  const { host } = openuiHost(SAMPLE)
  openuiPaint(host)
  const fence = host
  const bars = fence.querySelectorAll(".openui-bar")
  const tip = fence.querySelector(".openui-chart-tip") as FakeElement
  const plot = fence.querySelector(".openui-chart-plot") as FakeElement
  const tipLabel = fence.querySelector(".openui-chart-tip-label")
  const tipValue = fence.querySelector(".openui-chart-tip-value")
  fireEvent(bars[1] as FakeElement, "pointerenter")
  assert.equal(tip.hidden, false)
  assert.equal(tipLabel?.textContent, "B")
  assert.equal(tipValue?.textContent, "36")
  assert.equal(plot.className, "openui-chart-plot has-tip")
  assert.equal((bars[1] as FakeElement).getAttribute("class"), "openui-bar is-active")
  fireEvent(bars[1] as FakeElement, "pointerleave")
  assert.equal(tip.hidden, true)
  fireEvent(bars[0] as FakeElement, "focus")
  assert.equal(tip.hidden, false)
  assert.equal(tipLabel?.textContent, "A")
  fireEvent(bars[0] as FakeElement, "click")
  fireEvent(bars[0] as FakeElement, "blur")
  assert.equal(tip.hidden, false)
  fireEvent(bars[0] as FakeElement, "click")
  assert.equal(tip.hidden, true)
  ;(plot as FakeElement & { clientWidth?: number }).clientWidth = 358
  openuiPaint(host)
  assert.equal(fence.querySelector(".openui-chart-svg")?.getAttribute("viewBox"), "0 0 358 220")
})

test("chart handles empty data, long labels, zero values and non-finite inputs without breaking layout", () => {
  const empty = openuiHost('root = BarChart("空数据", [], [])')
  openuiPaint(empty.host)
  assert.equal(empty.host.querySelector(".openui-chart")?.className, "openui-chart is-empty")
  assert.equal(empty.host.querySelector(".openui-chart-svg")?.getAttribute("viewBox"), "0 0 640 120")
  assert.equal(empty.host.querySelector(".openui-chart-empty")?.textContent, "暂无数据")
  const labels = Array.from({ length: 24 }, (_, index) => `非常非常长的标签名称${index}`)
  const values = Array.from({ length: 24 }, (_, index) => (index % 3 === 0 ? 0 : index * 10))
  const source = `root = BarChart("长标签", [${labels.map((label) => JSON.stringify(label)).join(",")}], [${values.join(",")}])`
  const dense = openuiHost(source)
  openuiPaint(dense.host)
  assert.equal(dense.host.querySelectorAll(".openui-bar").length, OPENUI_BAR_LIMIT)
  const axisLabels = dense.host.querySelectorAll(".openui-chart-labels .openui-chart-axis-label")
  assert.equal(axisLabels.length, OPENUI_BAR_LIMIT)
  for (const label of axisLabels) assert.ok(label.textContent.endsWith("…"), label.textContent)
  assert.ok(dense.host.querySelectorAll(".openui-chart-svg .openui-chart-grid-line").length >= 3)
  const zero = openuiHost('root = BarChart("零", ["a", "b"], [0, 0])')
  openuiPaint(zero.host)
  assert.equal(zero.host.querySelectorAll(".openui-bar").length, 2)
  assert.equal(zero.host.querySelectorAll(".openui-chart-grid-line").length, 3)
  assert.equal(zero.host.querySelectorAll(".openui-chart-value")[0]?.getAttribute("display"), "none")
})

test("openui chart and controls wear theme tokens instead of literal black or scaled type", async () => {
  const css = await readFile(new URL("../../src/web/public/openui.css", import.meta.url), "utf8")
  const script = await readFile(new URL("../../src/web/public/openui-components.js", import.meta.url), "utf8")
  assert.match(css, /\.openui-chart-svg \.openui-bar\s*\{[^}]*fill: var\(--chart-bar\)/s)
  assert.match(css, /\.openui-chart-svg \.openui-bar\.is-strong\s*\{[^}]*fill: var\(--chart-bar-strong\)/s)
  assert.match(css, /\.openui-chart-svg \.openui-chart-grid-line\s*\{[^}]*stroke: var\(--chart-grid\)/s)
  assert.doesNotMatch(css, /fill:\s*(?:#000(?:000)?|black)\b/i)
  assert.doesNotMatch(script, /#[0-9a-f]{3,8}\b|rgba?\(/i)
  for (const [, value] of css.matchAll(/font-size:\s*([^;]+);/g)) assert.match(value.trim(), /^var\(--text-[a-z0-9-]+\)$/)
  assert.match(css, /\.openui-chart-svg \{[^}]*height: 220px/s)
  assert.match(script, /setAttr\(entry\.svg, "viewBox", `0 0 \$\{width\} \$\{height\}`\)/)
})

test("slider, toggle, select and input update computed views and submit context", async () => {
  const { host } = openuiHost(SAMPLE)
  openuiPaint(host)
  const calls: Array<{ text: string; idempotencyKey: string; focusId: string }> = []
  const resolvers: Array<() => void> = []
  setOpenuiMainSender((payload) => new Promise((resolve) => {
    calls.push(payload)
    resolvers.push(() => resolve({ ok: true }))
  }))
  const slider = host.querySelector(".openui-slider") as FakeElement
  slider.value = "20"
  fireEvent(slider, "input")
  assert.equal(host.querySelector(".openui-metric-number")?.textContent, "63")
  assert.equal(host.querySelector(".openui-slider-value")?.textContent, "20")
  assert.equal(host.querySelectorAll(".openui-bar")[0]?.querySelector("title")?.textContent, "A: 40")
  const toggle = host.querySelector(".openui-toggle") as FakeElement
  toggle.click()
  assert.equal(toggle.getAttribute("aria-checked"), "true")
  assert.equal(host.querySelector(".openui-metric-note")?.textContent, "已开启缓存")
  const select = host.querySelector(".openui-select") as FakeElement
  select.value = "吞吐优先"
  fireEvent(select, "change")
  const input = host.querySelector(".openui-input") as FakeElement
  input.value = "明日复测"
  fireEvent(input, "input")
  const button = host.querySelectorAll(".openui-button")[0] as FakeElement
  button.click()
  assert.equal(calls.length, 1)
  assert.equal(button.disabled, true)
  assert.match(calls[0]?.text ?? "", /应用配置/)
  assert.match(calls[0]?.text ?? "", /"workers":20/)
  assert.match(calls[0]?.text ?? "", /"cache":true/)
  assert.match(calls[0]?.text ?? "", /"mode":"吞吐优先"/)
  assert.match(calls[0]?.text ?? "", /"note":"明日复测"/)
  button.click()
  await tick()
  assert.equal(calls.length, 1)
  resolvers[0]?.()
  await tick()
  assert.equal(button.disabled, false)
  assert.equal(host.querySelector(".openui-status")?.textContent, "已发送给 main")
  button.click()
  await tick()
  assert.equal(calls.length, 2)
  assert.notEqual(calls[1]?.idempotencyKey, calls[0]?.idempotencyKey)
  resolvers[1]?.()
  await tick()
  const reset = host.querySelectorAll(".openui-button")[1] as FakeElement
  reset.click()
  assert.equal(host.querySelector(".openui-slider")?.value, "12")
  assert.equal(host.querySelector(".openui-metric-number")?.textContent, "51.8")
  assert.equal(host.querySelector(".openui-toggle")?.getAttribute("aria-checked"), "false")
  assert.equal(host.querySelector(".openui-select")?.value, "均衡")
  assert.equal(host.querySelector(".openui-input")?.value, "")
  setOpenuiMainSender(null)
})

test("failed sends show an error and retry with the same idempotency key", async () => {
  const { host } = openuiHost(SAMPLE)
  openuiPaint(host)
  const calls: Array<{ idempotencyKey: string }> = []
  let failNext = true
  setOpenuiMainSender(async (payload) => {
    calls.push(payload)
    await tick()
    if (failNext) {
      failNext = false
      throw new Error("boom")
    }
    return { ok: true }
  })
  const button = host.querySelectorAll(".openui-button")[0] as FakeElement
  button.click()
  await tick()
  await tick()
  assert.match(host.querySelector(".openui-status")?.textContent ?? "", /发送失败：boom（可重试）/)
  assert.equal(host.querySelector(".openui-status")?.className, "openui-status is-fail")
  assert.equal(button.disabled, false)
  button.click()
  await tick()
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(calls[1]?.idempotencyKey, calls[0]?.idempotencyKey)
  assert.equal(host.querySelector(".openui-status")?.textContent, "已发送给 main")
  assert.equal(host.querySelector(".openui-status")?.className, "openui-status")
  setOpenuiMainSender(null)
})

test("repeated send presses are rate limited and missing transport reports failure", async () => {
  const { host } = openuiHost(SAMPLE)
  openuiPaint(host)
  let count = 0
  setOpenuiMainSender(async () => {
    count += 1
    return { ok: true }
  })
  const button = host.querySelectorAll(".openui-button")[0] as FakeElement
  for (let index = 0; index < 6; index += 1) {
    button.click()
    await tick()
  }
  assert.equal(count, 6)
  button.click()
  await tick()
  assert.equal(count, 6)
  assert.match(host.querySelector(".openui-status")?.textContent ?? "", /操作太频繁/)
  setOpenuiMainSender(null)
  setOpenuiFocusSender(null)
  const second = openuiHost(SAMPLE)
  openuiPaint(second.host)
  const sendButton = second.host.querySelectorAll(".openui-button")[0] as FakeElement
  sendButton.click()
  await tick()
  assert.equal(sendButton.disabled, false)
  assert.match(second.host.querySelector(".openui-status")?.textContent ?? "", /对话发送尚未就绪/)
})

test("focus agent hosts route actions to the focus sender with the focus id", async () => {
  const { doc, view } = makeDocument()
  const scope = doc.createElement("div")
  scope.setAttribute("id", "focus-agent")
  doc.body.appendChild(scope)
  view.location.hash = "#/focus/foc-abc123/agent"
  const { host } = openuiHost(SAMPLE, { doc })
  scope.appendChild(host)
  openuiPaint(host)
  const mainCalls: unknown[] = []
  const focusCalls: Array<{ text: string; focusId: string }> = []
  setOpenuiMainSender((payload) => {
    mainCalls.push(payload)
  })
  setOpenuiFocusSender(async (payload) => {
    focusCalls.push(payload)
    return { ok: true }
  })
  const button = host.querySelectorAll(".openui-button")[0] as FakeElement
  button.click()
  await tick()
  assert.equal(mainCalls.length, 0)
  assert.equal(focusCalls.length, 1)
  assert.equal(focusCalls[0]?.focusId, "foc-abc123")
  assert.match(focusCalls[0]?.text ?? "", /应用配置/)
  assert.equal(host.querySelector(".openui-status")?.textContent, "已发送给 agent")
  setOpenuiMainSender(null)
  setOpenuiFocusSender(null)
})

test("Set and Reset actions update local state and OpenUrl enforces the whitelist", async () => {
  const source = [
    "$on = false",
    'set = @Set($on, true)',
    "reset = @Reset($on)",
    'open = @OpenUrl("https://example.com/a")',
    'bad = @OpenUrl("javascript:alert(1)")',
    'root = Stack([TextContent($on ? "on" : "off"), Row([Button("开", set), Button("重置", reset), Button("打开", open), Button("危险", bad)])])',
  ].join("\n")
  const { host, view } = openuiHost(source)
  openuiPaint(host)
  const text = host.querySelector(".openui-text") as FakeElement
  const buttons = host.querySelectorAll(".openui-button")
  assert.equal(text.textContent, "off")
  buttons[0]?.click()
  assert.equal(text.textContent, "on")
  buttons[1]?.click()
  assert.equal(text.textContent, "off")
  buttons[2]?.click()
  assert.equal(view.openCalls.length, 1)
  assert.equal(view.openCalls[0]?.url, "https://example.com/a")
  assert.equal(view.openCalls[0]?.target, "_blank")
  assert.match(view.openCalls[0]?.features ?? "", /noopener/)
  assert.match(view.openCalls[0]?.features ?? "", /noreferrer/)
  assert.equal(host.querySelector(".openui-status")?.textContent, "已在新标签页打开")
  buttons[3]?.click()
  assert.equal(view.openCalls.length, 1)
  assert.match(host.querySelector(".openui-status")?.textContent ?? "", /链接被拒绝/)
  assert.equal(host.querySelector(".openui-status")?.className, "openui-status is-fail")
})

test("invalid closed or oversized source degrades host to a safe code fallback", () => {
  const invalid = openuiHost("root = Stack([")
  const result = openuiPaint(invalid.host)
  assert.equal(result, null)
  assert.equal(invalid.host.getAttribute("data-openui-state"), "invalid")
  assert.equal(invalid.host.hasAttribute("data-openui-src"), false)
  assert.equal(invalid.host.querySelector(".fence-lang")?.textContent, "openui")
  assert.ok(invalid.host.querySelector(".fence-note"))
  assert.equal(invalid.host.querySelector("pre code")?.textContent, "root = Stack([")
  const huge = openuiHost("a".repeat(OPENUI_SOURCE_LIMIT + 4))
  openuiPaint(huge.host)
  assert.equal(huge.host.getAttribute("data-openui-state"), "invalid")
  assert.equal(huge.host.querySelector(".openui-body"), null)
})
