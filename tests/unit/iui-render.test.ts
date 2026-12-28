import assert from "node:assert/strict"
import { test } from "node:test"
import { IUI_SOURCE_LIMIT } from "../../src/web/public/iui-base.js"
import { iuiPaint, setIuiFocusSender, setIuiMainSender } from "../../src/web/public/iui.js"
import { fireEvent, iuiHost, makeDocument, type FakeElement } from "../support/iui-dom.ts"

const SAMPLE = [
  "## 产能配置",
  "",
  "拖动滑块查看 **预计吞吐**。",
  "",
  "{@body const [workers, setWorkers] = useState(12)}",
  "{@body const [cache, setCache] = useState(false)}",
  '{@body const [mode, setMode] = useState("均衡")}',
  '{@body const [note, setNote] = useState("")}',
  "{@body const limit = workers * 1.4}",
  '<metric label="预计吞吐" value={limit + 35} unit="单/秒" note={cache ? "缓存已开启" : "缓存关闭"}/>',
  '<box border padding={4} gap={3}>',
  '  <slider label="并发" min={1} max={64} step={1} value={workers} onChange={setWorkers}/>',
  '  <row gap={2}>',
  '    <checkbox checked={cache} onChange={setCache}>缓存</checkbox>',
  '    <select label="模式" options={["均衡", "延迟优先", "吞吐优先"]} value={mode} onChange={setMode}/>',
  '    <input label="备注" placeholder="给 main 留言" value={note} onChange={setNote}/>',
  "  </row>",
  '  <barchart title="节点负载" labels={["A", "B", "C"]} values={[workers * 2, workers * 3, workers * 4]}/>',
  '  <table columns={["节点", "负载"]} rows={[["A", workers * 2], ["B", workers * 3]]}/>',
  '  <row gap={2}>',
  '    <button variant="primary" onClick={() => GenUI.issueNewTurn("应用配置：" + workers + " 并发 / " + mode + " / " + note)}>应用</button>',
  '    <button onClick={() => { setWorkers(12); setCache(false); setMode("均衡"); setNote("") }}>重置</button>',
  "  </row>",
  "</box>",
].join("\n")

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function setInput(input: FakeElement, value: string): void {
  input.value = value
  fireEvent(input, "input")
}

test("renderer builds every catalog component and reuses DOM on repaint", () => {
  const { host } = iuiHost(SAMPLE)
  const inst = iuiPaint(host) as { rootEntry?: { mounted: FakeElement[] } }
  assert.equal(host.getAttribute("data-iui-state"), "ok")
  assert.equal(host.querySelector(".iui-tag")?.textContent, "intelligent-ui")
  assert.equal(host.querySelector(".iui-stream")?.hidden, true)
  const headings = host.querySelectorAll(".iui-title")
  assert.equal(headings.length, 1)
  assert.equal(headings[0]?.textContent, "产能配置")
  assert.equal(headings[0]?.getAttribute("class"), "iui-title is-lg")
  assert.ok(host.querySelector(".iui-text")?.textContent?.includes("拖动滑块查看"))
  assert.ok(host.querySelector(".iui-strong")?.textContent === "预计吞吐")
  assert.equal(host.querySelector(".iui-metric-label")?.textContent, "预计吞吐")
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "51.8")
  assert.equal(host.querySelector(".iui-metric-unit")?.textContent, "单/秒")
  assert.equal(host.querySelector(".iui-metric-note")?.textContent, "缓存关闭")
  assert.equal(host.querySelector(".iui-box")?.getAttribute("data-pad"), "4")
  assert.equal(host.querySelector(".iui-box")?.getAttribute("data-gap"), "3")
  assert.equal(host.querySelectorAll(".iui-row").length, 2)
  assert.equal(host.querySelector(".iui-chart-title")?.textContent, "节点负载")
  assert.equal(host.querySelector(".iui-chart-svg")?.getAttribute("viewBox"), "0 0 640 220")
  assert.equal(host.querySelectorAll(".iui-bar").length, 3)
  assert.equal(host.querySelectorAll(".iui-bar")[0]?.querySelector("title")?.textContent, "A: 24")
  assert.equal(host.querySelectorAll(".iui-table thead th").length, 2)
  assert.equal(host.querySelectorAll(".iui-table tbody tr").length, 2)
  assert.deepEqual(host.querySelectorAll(".iui-table tbody tr")[0]?.children.map((cell) => cell.textContent), ["A", "24"])
  const slider = host.querySelector(".iui-slider") as FakeElement
  assert.equal(slider.getAttribute("type"), "range")
  assert.equal(slider.getAttribute("min"), "1")
  assert.equal(slider.getAttribute("max"), "64")
  assert.equal(slider.value, "12")
  assert.equal(host.querySelector(".iui-slider-value")?.textContent, "12")
  assert.equal(host.querySelector(".iui-label")?.textContent, "并发")
  const checkbox = host.querySelector(".iui-checkbox") as FakeElement
  assert.equal(checkbox.checked, false)
  assert.equal(host.querySelector(".iui-check-label")?.textContent, "缓存")
  const select = host.querySelector(".iui-select") as FakeElement
  assert.deepEqual(select.children.map((child) => child.textContent), ["均衡", "延迟优先", "吞吐优先"])
  assert.equal(select.value, "均衡")
  const input = host.querySelector(".iui-input") as FakeElement
  assert.equal(input.getAttribute("placeholder"), "给 main 留言")
  assert.equal(input.getAttribute("maxlength"), "500")
  const buttons = host.querySelectorAll(".iui-button")
  assert.deepEqual(buttons.map((button) => button.textContent), ["应用", "重置"])
  assert.equal(buttons[0]?.getAttribute("class"), "iui-button is-primary")
  const again = iuiPaint(host) as { rootEntry?: { mounted: FakeElement[] } }
  assert.equal(host.querySelector(".iui-slider"), slider)
  assert.equal(host.querySelector(".iui-metric"), host.querySelector(".iui-metric"))
  assert.equal(again.rootEntry?.mounted.length, inst.rootEntry?.mounted.length)
})

test("streaming repaints keep component identity and local state across source updates", () => {
  const source = [
    "{@body const [workers, setWorkers] = useState(12)}",
    '<slider label="并发" min={1} max={64} value={workers} onChange={setWorkers}/>',
    '<metric label="吞吐" value={workers * 2}/>',
  ].join("\n")
  const { host } = iuiHost(source, { streaming: true })
  iuiPaint(host)
  assert.equal(host.getAttribute("data-iui-state"), "ok")
  assert.equal(host.querySelector(".iui-stream")?.hidden, false)
  assert.match(host.querySelector(".iui-stream")?.textContent ?? "", /生成中/)
  const slider = host.querySelector(".iui-slider") as FakeElement
  setInput(slider, "24")
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "48")
  assert.equal(host.querySelector(".iui-slider-value")?.textContent, "24")
  host.setAttribute("data-iui-src", `${source}\n<text>新增 {workers}</text>`)
  iuiPaint(host)
  assert.equal(host.getAttribute("data-iui-state"), "ok")
  assert.equal(host.querySelector(".iui-slider"), slider)
  assert.equal(slider.value, "24")
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "48")
  assert.equal(host.querySelector(".iui-slider-value")?.textContent, "24")
  assert.equal(host.querySelectorAll(".iui-text")[0]?.textContent, "新增 24")
  host.setAttribute("data-iui-src", `${source}\n<text>新增 {workers}</text>\n<slider min={1}`)
  iuiPaint(host)
  assert.equal(host.getAttribute("data-iui-state"), "ok")
  assert.equal(host.querySelector(".iui-slider"), slider)
  assert.equal(slider.value, "24")
  host.setAttribute("data-iui-src", `${source}\n<text>新增 {workers}</text>`)
  host.setAttribute("data-iui-streaming", "0")
  iuiPaint(host)
  assert.equal(host.querySelector(".iui-stream")?.hidden, true)
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "48")
})

test("local interactions update state and reset without calling the model", () => {
  const sent: unknown[] = []
  setIuiMainSender((payload) => {
    sent.push(payload)
    return { ok: true }
  })
  const source = [
    "{@body const [workers, setWorkers] = useState(12)}",
    "{@body const [cache, setCache] = useState(false)}",
    '{@body const [mode, setMode] = useState("均衡")}',
    '{@body const [note, setNote] = useState("")}',
    "{@body const [on, setOn] = useState(false)}",
    "<metric label=\"预计吞吐\" value={workers * 1.4 + 35} note={cache ? \"缓存已开启\" : \"缓存关闭\"}/>",
    "<text>模式:{mode} 备注:{note}</text>",
    '<slider label="并发" min={1} max={64} step={1} value={workers} onChange={setWorkers}/>',
    '<checkbox checked={cache} onChange={setCache}>缓存</checkbox>',
    '<toggle checked={on} onChange={setOn}>开关</toggle>',
    '<select label="模式" options={["均衡", "吞吐优先"]} value={mode} onChange={setMode}/>',
    '<input label="备注" value={note} onChange={setNote}/>',
    "<barchart title=\"负载\" labels={[\"A\", \"B\"]} values={[workers * 2, workers * 3]}/>",
    '<button variant="primary" onClick={() => GenUI.issueNewTurn("应用 " + workers)}>应用</button>',
    '<button onClick={() => { setWorkers(12); setCache(false); setMode("均衡"); setNote(""); setOn(false) }}>重置</button>',
  ].join("\n")
  const { host } = iuiHost(source)
  try {
    iuiPaint(host)
    const slider = host.querySelector(".iui-slider") as FakeElement
    setInput(slider, "24")
    assert.equal(host.querySelector(".iui-metric-number")?.textContent, "68.6")
    assert.equal(host.querySelector(".iui-bar title")?.textContent, "A: 48")
    assert.equal(host.querySelector(".iui-slider-value")?.textContent, "24")
    const checkbox = host.querySelector(".iui-checkbox") as FakeElement
    checkbox.checked = true
    fireEvent(checkbox, "change")
    assert.equal(host.querySelector(".iui-metric-note")?.textContent, "缓存已开启")
    const toggle = host.querySelector(".iui-toggle") as FakeElement
    toggle.click()
    assert.equal(toggle.getAttribute("aria-checked"), "true")
    const select = host.querySelector(".iui-select") as FakeElement
    select.value = "吞吐优先"
    fireEvent(select, "change")
    assert.equal(host.querySelectorAll(".iui-text")[0]?.textContent, "模式:吞吐优先 备注:")
    const input = host.querySelector(".iui-input") as FakeElement
    setInput(input, "桌面测试")
    assert.equal(host.querySelectorAll(".iui-text")[0]?.textContent, "模式:吞吐优先 备注:桌面测试")
    assert.equal(host.querySelector(".iui-slider"), slider)
    const reset = host.querySelectorAll(".iui-button")[1] as FakeElement
    reset.click()
    assert.equal(host.querySelector(".iui-metric-number")?.textContent, "51.8")
    assert.equal(host.querySelector(".iui-metric-note")?.textContent, "缓存关闭")
    assert.equal(slider.value, "12")
    assert.equal(checkbox.checked, false)
    assert.equal(select.value, "均衡")
    assert.equal(input.value, "")
    assert.equal(toggle.getAttribute("aria-checked"), "false")
    assert.equal(sent.length, 0)
  } finally {
    setIuiMainSender(null)
  }
})

test("select option values and number inputs keep their types while outputs recalc", () => {
  const source = [
    "{@body const [range, setRange] = useState(1)}",
    "{@body const [qty, setQty] = useState(5)}",
    "{@body const scale = range * 2}",
    '<metric label="倍率" value={range + 1} note={range + " 小时"}/>',
    '<metric label="数量" value={qty + 1}/>',
    "<text>范围={range} 类型={typeof range} 数量={qty} 类型={typeof qty}</text>",
    "{#if qty > 8}<text>数量大</text>{:else}<text>数量小</text>{/if}",
    '<barchart title="负载" labels={["A", "B"]} values={[scale * 10, qty * 2]}/>',
    '<table columns={["项", "值"]} rows={[["范围", range], ["数量", qty]]}/>',
    '<select label="时长" options={[{ label: "1 小时", value: 1 }, { label: "6 小时", value: 6 }, { label: "2.5 小时", value: 2.5 }]} value={range} onChange={setRange}/>',
    '<input label="数量" type="number" value={qty} onChange={setQty}/>',
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  const select = host.querySelector(".iui-select") as FakeElement
  const input = host.querySelector(".iui-input") as FakeElement
  const metric = host.querySelector(".iui-metric-number") as FakeElement
  assert.deepEqual(select.children.map((child) => child.textContent), ["1 小时", "6 小时", "2.5 小时"])
  assert.deepEqual(select.children.map((child) => (child as FakeElement).getAttribute("value")), ["1", "6", "2.5"])
  assert.equal(select.value, "1")
  assert.equal(metric.textContent, "2")
  assert.equal(host.querySelector(".iui-metric-note")?.textContent, "1 小时")
  assert.equal(host.querySelectorAll(".iui-metric-number")[1]?.textContent, "6")
  assert.equal(host.querySelectorAll(".iui-bar title")[0]?.textContent, "A: 20")
  assert.equal(host.querySelector(".iui-table tbody tr")?.children[1]?.textContent, "1")
  select.value = "6"
  fireEvent(select, "change")
  assert.equal(host.querySelector(".iui-select"), select)
  assert.equal(host.querySelector(".iui-metric-number"), metric)
  assert.equal(metric.textContent, "7")
  assert.equal(host.querySelector(".iui-metric-note")?.textContent, "6 小时")
  assert.equal(host.querySelectorAll(".iui-bar title")[0]?.textContent, "A: 120")
  assert.equal(host.querySelector(".iui-table tbody tr")?.children[1]?.textContent, "6")
  assert.match(host.querySelector(".iui-text")?.textContent ?? "", /范围=6 类型=number/)
  select.value = "2.5"
  fireEvent(select, "change")
  assert.equal(metric.textContent, "3.5")
  assert.match(host.querySelector(".iui-text")?.textContent ?? "", /范围=2.5 类型=number/)
  setInput(input, "9")
  assert.equal(host.querySelectorAll(".iui-metric-number")[1]?.textContent, "10")
  assert.match(host.querySelector(".iui-text")?.textContent ?? "", /数量=9 类型=number/)
  assert.equal(host.querySelectorAll(".iui-text")[1]?.textContent, "数量大")
  setInput(input, "2.5")
  assert.equal(input.value, "2.5")
  assert.equal(host.querySelectorAll(".iui-metric-number")[1]?.textContent, "3.5")
  assert.equal(host.querySelectorAll(".iui-text")[1]?.textContent, "数量小")
})

test("onInput aliases update slider and select state", () => {
  const source = [
    "{@body const [level, setLevel] = useState(1)}",
    '{@body const [mode, setMode] = useState("a")}',
    '<metric label="值" value={level * 10}/>',
    "<text>模式={mode}</text>",
    '<slider label="档位" min={1} max={9} value={level} onInput={setLevel}/>',
    '<select label="模式" options={["a", "b"]} value={mode} onInput={setMode}/>',
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  const slider = host.querySelector(".iui-slider") as FakeElement
  setInput(slider, "4")
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "40")
  const select = host.querySelector(".iui-select") as FakeElement
  select.value = "b"
  fireEvent(select, "change")
  assert.equal(host.querySelector(".iui-text")?.textContent, "模式=b")
})

test("streaming interactions keep local state through chunks and conditional output", () => {
  const source = [
    "{@body const [workers, setWorkers] = useState(12)}",
    '{@body const [range, setRange] = useState("近 1 小时")}',
    '<slider label="并发" min={1} max={64} value={workers} onChange={setWorkers}/>',
    '<select label="时间范围" options={["近 1 小时", "近 6 小时"]} value={range} onChange={setRange}/>',
    '<metric label="吞吐" value={workers * 2}/>',
    '{#if range === "近 6 小时"}<text>已切到 6 小时</text>{/if}',
  ].join("\n")
  const { host } = iuiHost(source, { streaming: true })
  iuiPaint(host)
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "24")
  const slider = host.querySelector(".iui-slider") as FakeElement
  setInput(slider, "24")
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "48")
  const select = host.querySelector(".iui-select") as FakeElement
  select.value = "近 6 小时"
  fireEvent(select, "change")
  assert.equal(host.querySelector(".iui-text")?.textContent, "已切到 6 小时")
  host.setAttribute("data-iui-src", `${source}\n<text>尾 {workers} {range}</text>`)
  iuiPaint(host)
  assert.equal(host.getAttribute("data-iui-state"), "ok")
  assert.equal(host.querySelector(".iui-slider"), slider)
  assert.equal(slider.value, "24")
  assert.equal(select.value, "近 6 小时")
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "48")
  assert.equal(host.querySelectorAll(".iui-text")[1]?.textContent, "尾 24 近 6 小时")
  host.setAttribute("data-iui-streaming", "0")
  iuiPaint(host)
  assert.equal(host.querySelector(".iui-stream")?.hidden, true)
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "48")
})

test("GenUI actions send turns, copy text and open only safe URLs", async () => {
  const sent: Array<{ text: string; idempotencyKey: string; focusId: string }> = []
  let failNext = false
  setIuiMainSender(async (payload) => {
    sent.push(payload as { text: string; idempotencyKey: string; focusId: string })
    if (failNext) {
      failNext = false
      throw new Error("boom")
    }
    return { ok: true }
  })
  const source = [
    "{@body const [note, setNote] = useState(\"首条\")}",
    '{@body const [mode, setMode] = useState("均衡")}',
    '<input label="备注" value={note} onChange={setNote}/>',
    '<select label="模式" options={["均衡", "吞吐优先"]} value={mode} onChange={setMode}/>',
    '<button onClick={() => GenUI.issueNewTurn("配置 " + note + " / " + mode)}>发送</button>',
    '<button onClick={() => GenUI.copy("复制我")}>复制</button>',
    '<button onClick={() => GenUI.openUrl("https://example.com/a")}>打开</button>',
    '<button onClick={() => GenUI.openUrl("javascript:alert(1)")}>坏链接</button>',
  ].join("\n")
  const { host, view } = iuiHost(source)
  const writes: string[] = []
  Object.assign(view, { navigator: { clipboard: { writeText: async (text: string) => writes.push(text) } } })
  try {
    iuiPaint(host)
    const buttons = host.querySelectorAll(".iui-button")
    const input = host.querySelector(".iui-input") as FakeElement
    const select = host.querySelector(".iui-select") as FakeElement
    setInput(input, "桌面测试")
    select.value = "吞吐优先"
    fireEvent(select, "change")
    const sendButton = buttons[0] as FakeElement
    failNext = true
    sendButton.click()
    await tick()
    assert.match(host.querySelector(".iui-status")?.textContent ?? "", /发送失败：boom（可重试）/)
    sendButton.click()
    await tick()
    assert.equal(sent.length, 2)
    assert.equal(sent[0]?.text, "配置 桌面测试 / 吞吐优先")
    assert.equal(sent[0]?.idempotencyKey, sent[1]?.idempotencyKey)
    assert.match(sent[1]?.idempotencyKey ?? "", /^iui-/)
    assert.equal(host.querySelector(".iui-status")?.textContent, "已发送给 main")
    assert.equal(sendButton.disabled, false)
    ;(buttons[1] as FakeElement).click()
    await tick()
    assert.deepEqual(writes, ["复制我"])
    assert.equal(host.querySelector(".iui-status")?.textContent, "已复制")
    ;(buttons[2] as FakeElement).click()
    assert.deepEqual(view.openCalls.map((call) => call.url), ["https://example.com/a"])
    assert.equal(view.openCalls[0]?.target, "_blank")
    assert.match(view.openCalls[0]?.features ?? "", /noopener/)
    assert.equal(host.querySelector(".iui-status")?.textContent, "已在新标签页打开")
    ;(buttons[3] as FakeElement).click()
    assert.equal(view.openCalls.length, 1)
    assert.equal(host.querySelector(".iui-status")?.textContent, "链接被拒绝")
  } finally {
    setIuiMainSender(null)
  }
})

test("GenUI copy falls back to execCommand when the clipboard is unavailable or rejects", async () => {
  const { host, doc, view } = iuiHost('<button onClick={() => GenUI.copy("iui-http-token")}>复制</button>')
  Object.assign(view, { navigator: { clipboard: { writeText: async () => { throw new Error("denied") } } } })
  const copied: string[] = []
  const fallback = (doc as unknown as Record<string, unknown>).execCommand
  ;(doc as unknown as Record<string, unknown>).execCommand = (command: string) => {
    assert.equal(command, "copy")
    const area = doc.body.children[doc.body.children.length - 1] as unknown as { value?: string } | undefined
    copied.push(String(area?.value ?? ""))
    return true
  }
  try {
    iuiPaint(host)
    ;(host.querySelector(".iui-button") as FakeElement).click()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(host.querySelector(".iui-status")?.textContent, "已复制")
    assert.deepEqual(copied, ["iui-http-token"])
    assert.equal(doc.body.children.filter((node) => node.nodeType === 1 && String(node.getAttribute("class") ?? "").includes("copy-input")).length, 0)
  } finally {
    ;(doc as unknown as Record<string, unknown>).execCommand = fallback
  }
})

test("GenUI focus routing, copy failure and rate limit report status", async () => {
  const calls: Array<{ text: string; focusId: string }> = []
  setIuiFocusSender(async (payload) => {
    calls.push(payload as { text: string; focusId: string })
    return { ok: true }
  })
  const { host, doc, view } = iuiHost('<button onClick={() => GenUI.issueNewTurn("给 focus")}>发送</button>')
  const wrapper = doc.createElement("div")
  wrapper.setAttribute("id", "focus-agent")
  wrapper.appendChild(host)
  doc.body.appendChild(wrapper)
  view.location.hash = "#/focus/f1/agent"
  Object.assign(view, { navigator: { clipboard: { writeText: async () => { throw new Error("denied") } } } })
  try {
    iuiPaint(host)
    ;(host.querySelector(".iui-button") as FakeElement).click()
    await tick()
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.focusId, "f1")
    assert.equal(calls[0]?.text, "给 focus")
    assert.equal(host.querySelector(".iui-status")?.textContent, "已发送给 agent")
    const copy = iuiHost('<button onClick={() => GenUI.copy("失败")}>复制</button>')
    Object.assign(copy.view, { navigator: { clipboard: { writeText: async () => { throw new Error("denied") } } } })
    const copyHost = copy.host
    iuiPaint(copyHost)
    ;(copyHost.querySelector(".iui-button") as FakeElement).click()
    await tick()
    assert.match(copyHost.querySelector(".iui-status")?.textContent ?? "", /复制失败：denied/)
    const rateSource = [
      "{@body const [n, setN] = useState(0)}",
      '<button onClick={() => GenUI.issueNewTurn("消息 " + n)}>发送</button>',
      '<button onClick={() => setN(n + 1)}>加</button>',
    ].join("\n")
    const rateHost = iuiHost(rateSource).host
    let sent = 0
    setIuiMainSender(async () => {
      sent += 1
      return { ok: true }
    })
    iuiPaint(rateHost)
    for (let index = 0; index < 7; index += 1) {
      await tick()
      ;(rateHost.querySelector(".iui-button") as FakeElement).click()
    }
    await tick()
    assert.equal(sent, 6)
    assert.equal(rateHost.querySelector(".iui-status")?.textContent, "操作太频繁，请稍候再试")
  } finally {
    setIuiFocusSender(null)
    setIuiMainSender(null)
  }
})

test("form submit sends named field values through GenUI.issueNewTurn", async () => {
  const sent: Array<{ text: string }> = []
  setIuiMainSender((payload) => {
    sent.push(payload as { text: string })
    return { ok: true }
  })
  const source = [
    '{@body const [note, setNote] = useState("hi")}',
    '{@body const [mode, setMode] = useState("均衡")}',
    '{@body const [ok, setOk] = useState(true)}',
    '<form onSubmit={(values) => GenUI.issueNewTurn("表单 " + JSON.stringify(values))}>',
    '  <input name="note" label="备注" value={note} onChange={setNote}/>',
    '  <select name="mode" label="模式" options={["均衡", "性能"]} value={mode} onChange={setMode}/>',
    '  <checkbox name="ok" checked={ok} onChange={setOk}>确认</checkbox>',
    '  <button submit variant="primary">提交</button>',
    "</form>",
  ].join("\n")
  const { host } = iuiHost(source)
  try {
    iuiPaint(host)
    const input = host.querySelector(".iui-input") as FakeElement
    setInput(input, "改过")
    const select = host.querySelector(".iui-select") as FakeElement
    select.value = "性能"
    fireEvent(select, "change")
    ;(host.querySelector(".iui-button") as FakeElement).click()
    await tick()
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.text, '表单 {"note":"改过","mode":"性能","ok":true}')
  } finally {
    setIuiMainSender(null)
  }
})

test("catalog validation drops unknown components and props and prevents nested cards", () => {
  const source = [
    '<bogus value="x"/>',
    '<box border padding={4} gap="1" bogus={2}><title size="huge">标题</title></box>',
    "<card><card><text>内层</text></card></card>",
    '<icon name="check"/>',
    '<image src="https://example.com/a.png" alt="图"/>',
    '<image src="javascript:alert(1)" alt="坏图"/>',
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  assert.equal(host.querySelectorAll("bogus").length, 0)
  assert.equal(host.querySelector(".iui-box")?.getAttribute("data-gap"), "3")
  assert.equal(host.querySelector(".iui-box")?.getAttribute("bogus"), null)
  assert.equal(host.querySelector(".iui-title")?.getAttribute("class"), "iui-title is-lg")
  assert.equal(host.querySelectorAll(".iui-card").length, 1)
  assert.equal(host.querySelectorAll(".iui-card .iui-card").length, 0)
  assert.equal(host.querySelectorAll(".iui-card .iui-stack").length, 1)
  assert.equal(host.querySelector(".iui-card .iui-stack")?.getAttribute("data-pad"), null)
  assert.equal(host.querySelectorAll(".iui-icon svg path").length, 1)
  const images = host.querySelectorAll("img")
  assert.equal(images.length, 1)
  assert.equal(images[0]?.getAttribute("src"), "https://example.com/a.png")
  assert.equal(images[0]?.getAttribute("referrerpolicy"), "no-referrer")
  assert.equal(host.querySelector(".iui-image-invalid")?.textContent, "图片地址无效")
})

test("missing variables show a dash instead of a misleading zero", () => {
  const { host } = iuiHost('<metric label="X" value={missing * 1.4 + 35}/>')
  iuiPaint(host)
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "—")
})

test("markdown, inline formatting, lists, code and safe links render without HTML sinks", () => {
  const source = [
    "# 一级",
    "### 三级",
    "",
    "段落 **粗体** *斜体* `代码` [安全](https://example.com) [危险](javascript:alert(1))",
    "",
    "- 第一项",
    "- 第二项",
    "",
    "1. 有序",
    "2. 第二",
    "",
    "> 引用",
    "",
    "---",
    "",
    "```js",
    "const x = 1",
    "```",
    "",
    '<text>{"<img src=x onerror=alert(1)>"}</text>',
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  assert.equal(host.querySelectorAll(".iui-title").length, 2)
  assert.equal(host.querySelector(".iui-title.is-md")?.textContent, "三级")
  assert.equal(host.querySelectorAll(".iui-strong").length, 1)
  assert.equal(host.querySelectorAll(".iui-em").length, 1)
  assert.equal(host.querySelectorAll(".iui-code").length, 1)
  const links = host.querySelectorAll(".iui-link")
  assert.equal(links.length, 1)
  assert.equal(links[0]?.getAttribute("href"), "https://example.com")
  assert.equal(links[0]?.getAttribute("rel"), "noopener noreferrer")
  assert.equal(host.querySelectorAll("a").length, 1)
  assert.ok(host.textContent.includes("危险"))
  assert.equal(host.querySelectorAll(".iui-list").length, 2)
  assert.equal(host.querySelectorAll(".iui-list li").length, 4)
  assert.equal(host.querySelector(".iui-quote")?.textContent, "引用")
  assert.equal(host.querySelectorAll(".iui-hr").length, 1)
  assert.equal(host.querySelector(".iui-codeblock-code")?.textContent, "const x = 1")
  assert.equal(host.querySelector(".iui-codeblock-gutter")?.textContent, "1")
  assert.equal(host.querySelector(".iui-codeblock-gutter")?.getAttribute("aria-hidden"), "true")
  assert.equal(host.querySelectorAll("img").length, 0)
  assert.equal(host.querySelectorAll("script").length, 0)
  assert.ok(host.textContent.includes("<img src=x onerror=alert(1)>"))
})

test("closed and streaming error paths degrade to a readable code block or placeholder", () => {
  const invalid = iuiHost("<box><title>坏", { streaming: false })
  iuiPaint(invalid.host)
  assert.equal(invalid.host.getAttribute("data-iui-state"), "invalid")
  assert.match(invalid.host.querySelector(".fence-note")?.textContent ?? "", /语法不完整|按原文/)
  assert.equal(invalid.host.querySelector("pre code")?.textContent, "<box><title>坏")
  assert.equal(invalid.host.querySelector(".iui-body"), null)
  const empty = iuiHost("  ", { streaming: false })
  iuiPaint(empty.host)
  assert.equal(empty.host.getAttribute("data-iui-state"), "invalid")
  assert.match(empty.host.querySelector(".fence-note")?.textContent ?? "", /空的|按原文/)
  const stream = iuiHost("", { streaming: true })
  iuiPaint(stream.host)
  assert.equal(stream.host.getAttribute("data-iui-state"), "pending")
  assert.equal(stream.host.querySelector(".iui-pending")?.textContent, "正在生成交互界面…")
  assert.equal(stream.host.querySelector(".iui-stream")?.hidden, false)
  stream.host.setAttribute("data-iui-src", '<metric label="A" value={2}/>')
  iuiPaint(stream.host)
  assert.equal(stream.host.getAttribute("data-iui-state"), "ok")
  assert.equal(stream.host.querySelector(".iui-metric-number")?.textContent, "2")
  assert.equal(stream.host.querySelector(".iui-pending"), null)
  const huge = iuiHost("x".repeat(IUI_SOURCE_LIMIT + 1), { streaming: false })
  iuiPaint(huge.host)
  assert.equal(huge.host.getAttribute("data-iui-state"), "invalid")
  assert.match(huge.host.querySelector(".fence-note")?.textContent ?? "", /UI 源超过/)
})

test("streaming source from markdown host paints and keeps multiple hosts isolated", () => {
  const doc = makeDocument()
  const first = iuiHost("<metric label=\"A\" value={1}/>", { doc: doc.doc })
  const second = iuiHost("<metric label=\"B\" value={2}/>", { doc: doc.doc })
  iuiPaint(first.host)
  iuiPaint(second.host)
  assert.equal(first.host.querySelector(".iui-metric-number")?.textContent, "1")
  assert.equal(second.host.querySelector(".iui-metric-number")?.textContent, "2")
  assert.notEqual(first.host.querySelector(".iui-metric"), second.host.querySelector(".iui-metric"))
})
