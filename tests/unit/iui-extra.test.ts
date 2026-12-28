import assert from "node:assert/strict"
import { test } from "node:test"
import { iuiPaint } from "../../src/web/public/iui.js"
import { FakeEvent, fireEvent, iuiHost, type FakeElement } from "../support/iui-dom.ts"

const PLOTS = [
  "{@body const [peak, setPeak] = useState(40)}",
  '<linechart title="吞吐趋势" labels={["09", "10", "11", "12"]} values={[20, peak, 36, 48]} unit="单/秒"/>',
  '<areachart title="请求面积" labels={["A", "B", "C"]} values={[4, 8, 6]} unit="k"/>',
  '<scatterchart title="延迟散点" labels={["A", "B", "C"]} values={[12, 26, 18]} unit="ms"/>',
  '<piechart title="流量占比" labels={["API", "页面", "静态"]} values={[60, 25, 15]} unit="%"/>',
  '<linechart title="双序列" labels={["1", "2", "3"]} series={[{name:"读",values:[4,6,8]},{name:"写",values:[2,3,4]}]}/>',
  '<linechart title="空图" labels={[]} values={[]}/>',
  '<button onClick={() => setPeak(peak + 12)}>增加</button>',
].join("\n")

test("plot components render line, area, scatter, pie, multi-series and empty states", () => {
  const { host } = iuiHost(PLOTS)
  iuiPaint(host)
  assert.equal(host.getAttribute("data-iui-state"), "ok")
  const charts = host.querySelectorAll(".iui-chart")
  assert.equal(charts.length, 6)
  assert.equal(charts[0]?.getAttribute("class"), "iui-chart iui-plot")
  assert.equal(host.querySelector(".iui-chart-svg")?.getAttribute("viewBox"), "0 0 640 220")
  const lines = host.querySelectorAll(".iui-plot-line")
  assert.equal(lines.length, 4)
  assert.ok(lines[0]?.getAttribute("d")?.startsWith("M "))
  assert.equal(lines[0]?.getAttribute("class"), "iui-plot-line iui-series-1")
  const areas = host.querySelectorAll(".iui-plot-area")
  assert.equal(areas.length, 1)
  assert.equal(areas[0]?.getAttribute("class"), "iui-plot-area iui-series-1")
  const scatter = charts[2]?.querySelectorAll(".iui-plot-point.is-scatter") ?? []
  assert.equal(scatter.length, 3)
  const slices = charts[3]?.querySelectorAll(".iui-pie-slice") ?? []
  assert.equal(slices.length, 3)
  assert.equal(slices[0]?.getAttribute("role"), "img")
  assert.equal(slices[0]?.getAttribute("aria-label"), "API: 60 %")
  const legend = charts[3]?.querySelector(".iui-chart-legend")
  assert.equal(legend?.hidden, false)
  assert.equal(legend?.querySelectorAll(".iui-chart-legend-item").length, 3)
  const multiLegend = charts[4]?.querySelector(".iui-chart-legend")
  assert.equal(multiLegend?.hidden, false)
  assert.equal(multiLegend?.querySelectorAll(".iui-chart-legend-item").length, 2)
  assert.match(multiLegend?.textContent ?? "", /读写/)
  const empty = charts[5]
  assert.match(empty?.getAttribute("class") ?? "", /is-empty/)
  assert.equal(empty?.querySelector(".iui-chart-empty")?.textContent, "暂无数据")
  assert.equal(empty?.querySelector(".iui-chart-svg")?.getAttribute("viewBox"), "0 0 640 120")
})

test("plot hover, focus, click and keyboard expose tooltip values", () => {
  const { host } = iuiHost(PLOTS)
  iuiPaint(host)
  const chart = host.querySelector(".iui-chart") as FakeElement
  const hits = chart.querySelectorAll(".iui-plot-hit")
  assert.equal(hits.length, 4)
  const hit = hits[1] as FakeElement
  assert.equal(hit.getAttribute("tabindex"), "0")
  assert.equal(hit.getAttribute("aria-label"), "10: 40 单/秒")
  fireEvent(hit, "pointerenter")
  const tip = chart.querySelector(".iui-chart-tip") as FakeElement
  assert.equal(tip.hidden, false)
  assert.match(tip.textContent ?? "", /10/)
  assert.match(tip.textContent ?? "", /40 单\/秒/)
  fireEvent(hit, "pointerleave")
  assert.equal(tip.hidden, true)
  hit.click()
  assert.equal(tip.hidden, false)
  const key = { type: "keydown", key: "Escape", target: hit, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  hit.listeners.get("keydown")?.forEach((listener) => listener(key as never))
  assert.equal(tip.hidden, true)
})

test("plot values recompute on state updates and keep element identity", () => {
  const { host } = iuiHost(PLOTS)
  iuiPaint(host)
  const chart = host.querySelector(".iui-chart") as FakeElement
  const hit = chart.querySelectorAll(".iui-plot-hit")[1] as FakeElement
  assert.equal(hit.getAttribute("aria-label"), "10: 40 单/秒")
  const button = host.querySelector(".iui-button") as FakeElement
  fireEvent(button, "click")
  assert.equal(host.querySelector(".iui-chart"), chart)
  const nextHit = chart.querySelectorAll(".iui-plot-hit")[1] as FakeElement
  assert.equal(nextHit.getAttribute("aria-label"), "10: 52 单/秒")
  const tips = chart.querySelectorAll(".iui-chart-tip")
  assert.equal(tips[0]?.hidden, true)
})

const INTERACTIVE = [
  '{@body const [tab, setTab] = useState("概览")}',
  '{@body const [span, setSpan] = useState("日")}',
  "{@body const [level, setLevel] = useState(1)}",
  '{@body const [day, setDay] = useState("2026-12-22")}',
  "{@body const [done, setDone] = useState(40)}",
  '<tabs label="视图" tabs={[{ label: "概览", value: "概览" }, { label: "明细", value: "明细" }]} value={tab} onChange={setTab}/>',
  '<text>当前视图：{tab}</text>',
  '<segmented options={["日", "周"]} value={span} onChange={setSpan}/>',
  '<text>周期：{span}</text>',
  '<progress label="进度" value={done} max={100}/>',
  '<button onClick={() => setDone(done + 40)}>推进</button>',
  '<radiogroup label="档位" options={[{ label: "低", value: 1 }, { label: "高", value: 2 }]} value={level} onChange={setLevel}/>',
  "<text>档位：{level}</text>",
  '<date label="日期" value={day} onChange={setDay}/>',
  "<text>日期：{day}</text>",
].join("\n")

test("tabs, segmented, progress, radio group and date controls recompute state", () => {
  const { host } = iuiHost(INTERACTIVE)
  iuiPaint(host)
  assert.equal(host.getAttribute("data-iui-state"), "ok")
  const tabs = host.querySelectorAll(".iui-tab")
  assert.equal(tabs.length, 4)
  assert.equal(tabs[0]?.getAttribute("aria-selected"), "true")
  fireEvent(tabs[1] as FakeElement, "click")
  assert.equal(host.querySelectorAll(".iui-tab")[1]?.getAttribute("aria-selected"), "true")
  assert.match(host.querySelectorAll(".iui-text")[0]?.textContent ?? "", /明细/)
  fireEvent(host.querySelectorAll(".iui-tab")[3] as FakeElement, "click")
  assert.equal(host.querySelectorAll(".iui-tab")[3]?.getAttribute("aria-selected"), "true")
  assert.match(host.querySelectorAll(".iui-text")[1]?.textContent ?? "", /周期：周/)
  const progress = host.querySelector(".iui-progress") as FakeElement
  assert.equal(progress.querySelector(".iui-progress-bar")?.getAttribute("style"), null)
  assert.equal(progress.querySelector(".iui-progress-track")?.getAttribute("aria-valuenow"), "40")
  assert.equal(progress.querySelector(".iui-progress-value")?.textContent, "40%")
  fireEvent(host.querySelector(".iui-button") as FakeElement, "click")
  assert.equal(host.querySelector(".iui-progress"), progress)
  assert.equal(progress.querySelector(".iui-progress-track")?.getAttribute("aria-valuenow"), "80")
  assert.equal(progress.querySelector(".iui-progress-value")?.textContent, "80%")
  const radios = host.querySelectorAll(".iui-radio")
  assert.equal(radios.length, 2)
  assert.equal(radios[0]?.checked, true)
  const high = radios[1] as FakeElement
  high.checked = true
  fireEvent(high, "change")
  assert.equal(host.querySelectorAll(".iui-radio")[1]?.checked, true)
  assert.match(host.querySelectorAll(".iui-text")[2]?.textContent ?? "", /档位：2/)
  const date = host.querySelector(".iui-input") as FakeElement
  assert.equal(date.getAttribute("type"), "date")
  date.value = "2026-12-23"
  fireEvent(date, "input")
  assert.match(host.querySelectorAll(".iui-text")[3]?.textContent ?? "", /日期：2026-12-23/)
})

const STATIC = [
  '<badge tone="success">正常</badge>',
  "<caption>节点概览</caption>",
  "<label>标签</label>",
  '<link href="https://example.com/docs" label="文档"/>',
  '<link href="javascript:alert(1)" label="坏链接"/>',
  '<alert tone="warning" title="注意"><text>容量 {40 + 2}%</text></alert>',
  '<alert tone="danger" title="<img src=x onerror=alert(1)>"><text>{"<script>alert(1)</script>"}</text></alert>',
  '<accordion title="详情" open><text>展开内容 {6 * 7}%</text></accordion>',
  '<keyvalue columns={2} items={[{ label: "并发", value: 24, note: "峰值" }, { label: "缓存", value: true }, { label: "空", value: null }]}/>',
  '<list items={["A", { label: "B", value: 2, note: "备注" }]}/>',
  '<list ordered items={["一", "二"]}/>',
  '<divider label="分隔"/>',
  '<divider/>',
  "<spacer size={4}/>",
  '<codeblock language="text" text="hello"/>',
  '<asyncimage query="机房"/>',
  '<spinner label="加载中"/>',
  "<skeleton lines={3}/>",
  '<stat label="峰值" value={24 * 2} unit="次"/>',
  '<icon name="alert"/>',
  '<icon name="refresh"/>',
].join("\n")

test("expanded static components render safely and expose accessible structure", () => {
  const { host } = iuiHost(STATIC)
  iuiPaint(host)
  assert.equal(host.getAttribute("data-iui-state"), "ok")
  assert.equal(host.querySelector(".iui-badge")?.textContent, "正常")
  assert.equal(host.querySelector(".iui-badge")?.getAttribute("class"), "iui-badge is-success")
  assert.equal(host.querySelector(".is-caption")?.textContent, "节点概览")
  assert.equal(host.querySelector(".iui-inline-label")?.textContent, "标签")
  const links = host.querySelectorAll(".iui-link")
  assert.equal(links.length, 2)
  assert.equal(links[0]?.getAttribute("href"), "https://example.com/docs")
  assert.equal(links[0]?.getAttribute("rel"), "noopener noreferrer")
  assert.equal(links[1]?.getAttribute("href"), null)
  assert.equal(links[1]?.getAttribute("aria-disabled"), "true")
  const alerts = host.querySelectorAll(".iui-alert")
  assert.equal(alerts.length, 2)
  assert.equal(alerts[0]?.getAttribute("role"), "alert")
  assert.match(alerts[0]?.textContent ?? "", /容量 42%/)
  assert.equal(alerts[1]?.querySelector("img"), null)
  assert.equal(alerts[1]?.querySelector("script"), null)
  assert.match(alerts[1]?.textContent ?? "", /<script>alert\(1\)<\/script>/)
  assert.equal(alerts[1]?.getAttribute("class"), "iui-alert is-danger")
  const accordion = host.querySelector(".iui-accordion") as FakeElement & { open?: boolean }
  assert.equal(accordion.open, true)
  assert.match(accordion.textContent ?? "", /展开内容 42%/)
  assert.equal(accordion.querySelectorAll(".iui-icon").length, 1)
  const kv = host.querySelector(".iui-keyvalue") as FakeElement
  assert.equal(kv.getAttribute("data-columns"), "2")
  const rows = kv.querySelectorAll(".iui-kv-row")
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0]?.children.map((node) => node.textContent), ["并发", "24", "峰值"])
  assert.equal(rows[1]?.querySelector(".iui-kv-value")?.textContent, "开启")
  assert.equal(rows[2]?.querySelector(".iui-kv-value")?.textContent, "—")
  const lists = host.querySelectorAll(".iui-items")
  assert.equal(lists.length, 2)
  assert.equal(lists[0]?.tagName, "UL")
  assert.equal(lists[1]?.tagName, "OL")
  assert.match(lists[0]?.textContent ?? "", /B：2备注/)
  const dividers = host.querySelectorAll(".iui-divider")
  assert.equal(dividers.length, 2)
  assert.equal(dividers[0]?.getAttribute("role"), "separator")
  assert.equal(dividers[0]?.querySelector(".iui-divider-label")?.textContent, "分隔")
  assert.equal(dividers[1]?.querySelector(".iui-divider-label")?.hidden, true)
  assert.equal(host.querySelector(".iui-spacer")?.getAttribute("data-size"), "4")
  assert.equal(host.querySelector(".iui-codeblock-block code")?.textContent, "hello")
  const asyncImage = host.querySelector(".iui-async-image-svg")
  assert.equal(asyncImage?.getAttribute("role"), "img")
  assert.equal(asyncImage?.getAttribute("aria-label"), "图片占位：机房")
  assert.equal(host.querySelector(".iui-spinner")?.getAttribute("role"), "status")
  assert.equal(host.querySelectorAll(".iui-skeleton-line").length, 3)
  assert.equal(host.querySelector(".iui-metric-number")?.textContent, "48")
  assert.equal(host.querySelectorAll(".iui-icon").length >= 4, true)
})

test("accordion items render every section and empty accordions show a visible fallback", () => {
  const source = [
    "{@body const [n, setN] = useState(1)}",
    '<accordion items={[["什么是灰度发布", "先向小流量放量，观察指标正常后再全量。"], ["回滚方式", "一键切回上一个稳定版本。"]]}/>',
    '<accordion items={[{ title: "对象标题", content: "对象正文" }]}/>',
    '<accordion title="手动详情"><text>折叠内容 {n}</text></accordion>',
    '<accordion title="空白"></accordion>',
    '<button onClick={() => setN(n + 1)}>加</button>',
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  const accordions = host.querySelectorAll(".iui-accordion")
  assert.equal(accordions.length, 5)
  assert.equal(host.querySelectorAll(".iui-accordion-group").length, 4)
  assert.equal(accordions[0]?.querySelector(".iui-accordion-title")?.textContent, "什么是灰度发布")
  assert.match(accordions[0]?.querySelector(".iui-accordion-body")?.textContent ?? "", /小流量放量/)
  assert.equal(accordions[1]?.querySelector(".iui-accordion-title")?.textContent, "回滚方式")
  assert.match(accordions[1]?.querySelector(".iui-accordion-body")?.textContent ?? "", /稳定版本/)
  assert.equal(accordions[2]?.querySelector(".iui-accordion-title")?.textContent, "对象标题")
  assert.match(accordions[2]?.querySelector(".iui-accordion-body")?.textContent ?? "", /对象正文/)
  assert.match(accordions[3]?.querySelector(".iui-accordion-body")?.textContent ?? "", /折叠内容 1/)
  assert.match(accordions[4]?.querySelector(".iui-accordion-body")?.textContent ?? "", /暂无内容/)
  fireEvent(host.querySelector(".iui-button") as FakeElement, "click")
  assert.equal(host.querySelectorAll(".iui-accordion")[0], accordions[0])
  assert.match(host.querySelectorAll(".iui-accordion")[3]?.querySelector(".iui-accordion-body")?.textContent ?? "", /折叠内容 2/)
})

test("codeblock components number every line outside the copied code", () => {
  const source = [
    '<codeblock lang="diff" code={"--- a/file\\n+++ b/file\\n@@ -1 +1 @@\\n-old\\n+new"}/>',
    "```js",
    "const a = 1",
    "",
    "const b = 2",
    "```",
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  const block = host.querySelector(".iui-codeblock-block") as FakeElement
  assert.equal(block.querySelector(".iui-codeblock-code")?.textContent, "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new")
  assert.equal(block.querySelector(".iui-codeblock-gutter")?.textContent, "1\n2\n3\n4\n5")
  assert.equal(block.querySelector(".iui-codeblock-gutter")?.getAttribute("aria-hidden"), "true")
  assert.equal(block.getAttribute("data-language"), "diff")
  const blocks = host.querySelectorAll(".iui-codeblock")
  const md = blocks.find((node) => !node.className.includes("iui-codeblock-block")) as FakeElement
  assert.equal(md.querySelector(".iui-codeblock-code")?.textContent, "const a = 1\n\nconst b = 2")
  assert.equal(md.querySelector(".iui-codeblock-gutter")?.textContent, "1\n2\n3")
  assert.equal(md.querySelector(".iui-codeblock-gutter")?.getAttribute("aria-hidden"), "true")
})

test("tone aliases and progress notes render instead of being dropped", () => {
  const source = [
    '<badge tone="info">信息</badge>',
    '<badge tone="warn">提醒</badge>',
    '<badge tone="error">故障</badge>',
    '<alert tone="warn" title="警告"><text>降级</text></alert>',
    '<alert tone="error" title="错误"><text>失败</text></alert>',
    '<progress label="发布进度" value={68} max={100} note="已灰度 68%"/>',
    '<codeblock lang="bash" code="echo hi"/>',
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  const badges = host.querySelectorAll(".iui-badge")
  assert.deepEqual(badges.map((node) => node.getAttribute("class")), ["iui-badge is-accent", "iui-badge is-warning", "iui-badge is-danger"])
  const alerts = host.querySelectorAll(".iui-alert")
  assert.equal(alerts[0]?.getAttribute("class"), "iui-alert is-warning")
  assert.equal(alerts[1]?.getAttribute("class"), "iui-alert is-danger")
  const note = host.querySelector(".iui-progress-note")
  assert.equal(note?.textContent, "已灰度 68%")
  assert.equal(note?.hidden, false)
  assert.equal(host.querySelector(".iui-codeblock-block")?.getAttribute("data-language"), "bash")
})

test("switching controls use latest option values, keyboard navigation and ARIA state", () => {
  const source = [
    "{@body const [tab, setTab] = useState(1)}",
    "{@body const [level, setLevel] = useState(1)}",
    '<tabs options={[{ label: "A", value: 1 }, { label: "B", value: 2 }]} value={tab} onChange={setTab}/>',
    '<text>视图：{tab}</text>',
    '<radiogroup label="档位" options={[{ label: "低", value: 1 }, { label: "高", value: 2 }]} value={level} onChange={setLevel}/>',
    '<text>档位：{level}</text>',
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  const group = host.querySelector(".iui-radio-group") as FakeElement
  assert.equal(group.getAttribute("role"), "radiogroup")
  assert.equal(group.getAttribute("aria-label"), "档位")
  const tabs = host.querySelectorAll(".iui-tab")
  let focused: FakeElement | null = null
  Object.assign(tabs[1] as FakeElement, { focus: () => { focused = tabs[1] as FakeElement } })
  const key = new FakeEvent("keydown") as FakeEvent & { key?: string }
  key.key = "ArrowRight"
  tabs[0]?.dispatchEvent(key)
  assert.equal(key.defaultPrevented, true)
  assert.equal(focused, tabs[1])
  assert.equal(host.querySelectorAll(".iui-tab")[1]?.getAttribute("aria-selected"), "true")
  assert.match(host.querySelectorAll(".iui-text")[0]?.textContent ?? "", /视图：2/)
  const updated = source.replace(/value: 1/g, "value: 10").replace(/value: 2/g, "value: 20")
  host.setAttribute("data-iui-src", updated)
  iuiPaint(host)
  fireEvent(host.querySelectorAll(".iui-tab")[1] as FakeElement, "click")
  assert.match(host.querySelectorAll(".iui-text")[0]?.textContent ?? "", /视图：20/)
  const high = host.querySelectorAll(".iui-radio")[1] as FakeElement
  high.checked = true
  fireEvent(high, "change")
  assert.match(host.querySelectorAll(".iui-text")[1]?.textContent ?? "", /档位：20/)
})

test("accordion toggle state and date change events update bound output", () => {
  const source = [
    "{@body const [open, setOpen] = useState(false)}",
    '{@body const [day, setDay] = useState("2026-12-22")}',
    '<accordion title="详情" open={open} onChange={setOpen}><text>内容 {open ? "展开" : "收起"}</text></accordion>',
    '<text>外部：{open ? "开" : "关"}</text>',
    '<date label="日期" value={day} onChange={setDay}/>',
    '<text>日期：{day}</text>',
  ].join("\n")
  const { host } = iuiHost(source)
  iuiPaint(host)
  const details = host.querySelector(".iui-accordion") as FakeElement & { open?: boolean }
  assert.equal(details.open, false)
  details.open = true
  fireEvent(details, "toggle")
  assert.equal(details.open, true)
  assert.match(host.querySelectorAll(".iui-text")[1]?.textContent ?? "", /外部：开/)
  assert.match(host.querySelectorAll(".iui-text")[0]?.textContent ?? "", /内容 展开/)
  details.open = false
  fireEvent(details, "toggle")
  assert.match(host.querySelectorAll(".iui-text")[1]?.textContent ?? "", /外部：关/)
  const date = host.querySelector(".iui-input") as FakeElement
  date.value = "2026-12-24"
  fireEvent(date, "change")
  assert.match(host.querySelectorAll(".iui-text")[2]?.textContent ?? "", /日期：2026-12-24/)
  date.value = ""
  fireEvent(date, "input")
  assert.match(host.querySelectorAll(".iui-text")[2]?.textContent ?? "", /日期：$/)
  date.value = "2026-12-24"
  fireEvent(date, "change")
  assert.match(host.querySelectorAll(".iui-text")[2]?.textContent ?? "", /日期：2026-12-24/)
})
