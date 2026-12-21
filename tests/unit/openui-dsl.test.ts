import assert from "node:assert/strict"
import { test } from "node:test"
import {
  OPENUI_ACTION_CONTEXT_LIMIT,
  OPENUI_ACTION_MESSAGE_LIMIT,
  OPENUI_NODE_LIMIT,
  OPENUI_SOURCE_LIMIT,
  OPENUI_STATEMENT_LIMIT,
} from "../../src/web/public/openui-base.js"
import {
  isOpenuiPending,
  isSafeOpenUrl,
  openuiNumberOf,
  openuiCheck,
  openuiEvaluateAction,
  openuiFormatAction,
  openuiFormatMetric,
  openuiFormatNumber,
  openuiLoad,
  plainValue,
  textOf,
} from "../../src/web/public/openui-dsl.js"
import { openuiHostOf, renderMarkdown } from "../../src/web/public/markdown.js"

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

test("valid DSL evaluates states, expressions, comparisons, indexing and references", () => {
  const loaded = openuiLoad(SAMPLE)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.root.name, "Stack")
  assert.equal(loaded.root.args[0].length, 6)
  assert.equal(loaded.defaults.get("$workers"), 12)
  assert.equal(loaded.defaults.get("$cache"), false)
  assert.equal(loaded.defaults.get("$mode"), "均衡")
  assert.equal(loaded.defaults.get("$note"), "")
  assert.equal(loaded.root.args[0][0].name, "TextContent")
  assert.equal(loaded.root.args[0][1].args[1], 51.8)
  assert.equal(loaded.root.args[0][1].args[3], "未开启缓存")
  const changed = openuiLoad(SAMPLE, { state: new Map<string, unknown>([["$workers", 20], ["$cache", true]]) })
  assert.equal(changed.root.args[0][1].args[1], 63)
  assert.equal(changed.root.args[0][1].args[3], "已开启缓存")
  assert.deepEqual(changed.root.args[0][2].args[2], [40, 60, 80])
  const controls = changed.root.args[0][4]
  assert.equal(controls.name, "Card")
  assert.equal(controls.args[0][1].stateName, "$workers")
  assert.equal(controls.args[0][2].args[0][0].stateName, "$cache")
  assert.equal(controls.args[0][2].args[0][1].stateName, "$mode")
  assert.equal(controls.args[0][2].args[0][2].stateName, "$note")
  const buttons = changed.root.args[0][5]
  assert.equal(buttons.args[0][0].action.name, "ToAssistant")
  assert.equal(buttons.args[0][1].action.name, "Reset")
  assert.equal(buttons.name, "Row")
})

test("strings, escapes, arithmetic, ternary, booleans and nested objects evaluate", () => {
  const source = [
    "$a = 2",
    "$b = [10, 20, 30]",
    '$obj = {name: "x", nested: {ok: true}}',
    "val = $b[1] + ($a > 1 ? 5 : 0) + (true && !false ? 1 : 0)",
    'root = Stack([TextContent($obj.name + "-" + val), TextContent("a\\n\\t\\"b\\" \\u4e2d")])',
  ].join("\n")
  const loaded = openuiLoad(source)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.root.args[0][0].args[0], "x-26")
  assert.equal(loaded.root.args[0][1].args[0], 'a\n\t"b" 中')
  const precedence = openuiLoad('root = Stack([TextContent(1 + 2 * 3 % 4 - 1), TextContent("a" + (2 >= 2 ? "b" : "c"))])')
  assert.equal(precedence.root.args[0][0].args[0], 2)
  assert.equal(precedence.root.args[0][1].args[0], "ab")
  const p = openuiLoad('root = Stack([TextContent("x")])')
  assert.equal(p.ok, true)
  assert.equal(isOpenuiPending(p.root), false)
})

test("closed syntax errors, missing roots, cycles and bad arguments fail cleanly", () => {
  const cases = [
    'root = Stack([TextContent("x")',
    "",
    "a = b\nb = a\nroot = Stack([TextContent(a)])",
    "root = Stack([missing])",
    "root = Card()",
    "root = Stack()",
    'root = Stack([Button("x")])',
    'root = Stack([Slider("x", 1, 2, 1, 5)])',
    '__proto__ = 1\nroot = Stack([])',
    "root = Stack([TextContent({__proto__: 1})])",
  ]
  for (const source of cases) {
    const loaded = openuiLoad(source)
    assert.equal(loaded.ok, false, source)
    assert.equal(typeof loaded.note, "string")
    assert.ok(loaded.note.length > 0)
    assert.equal(openuiCheck(source).ok, false)
  }
  const unknownAction = openuiLoad('root = Stack([Button("x", @Explode())])')
  assert.equal(unknownAction.ok, false)
  assert.match(unknownAction.note, /按钮动作/)
})

test("streaming ignores the trailing partial line and tolerates unresolved refs", () => {
  const partial = 'root = Stack([TextContent("a")'
  const parsing = openuiLoad(partial, { streaming: true })
  assert.equal(parsing.ok, true)
  assert.equal(parsing.root, null)
  assert.equal(parsing.pending, true)
  const incomplete = 'root = Stack([TextContent("a"), missing])'
  const waiting = openuiLoad(incomplete, { streaming: true })
  assert.equal(waiting.ok, true)
  assert.equal(waiting.root.args[0][0].name, "TextContent")
  assert.equal(isOpenuiPending(waiting.root.args[0][1]), true)
  const resolved = openuiLoad(`${incomplete}\nmissing = TextContent("b")`, { streaming: true })
  assert.equal(resolved.root.args[0][1].name, "TextContent")
  assert.equal(resolved.root.args[0][1].args[0], "b")
  const closedMalformed = 'root = Stack([TextContent("a")])\nbad line here\nroot = Stack([TextContent("b")])'
  assert.equal(openuiLoad(closedMalformed).ok, false)
  const streamingMalformed = openuiLoad(closedMalformed, { streaming: true })
  assert.equal(streamingMalformed.ok, true)
  assert.equal(streamingMalformed.root.args[0][0].args[0], "b")
})

test("streaming ignores non-last malformed lines and later completes", () => {
  const chunks = [
    "$workers = 12",
    "root = Stack([Metric(\"人数\", $workers)]",
    "root = Stack([Metric(\"人数\", $workers)])",
    "extra = TextContent(\"尾部\")",
  ]
  let source = ""
  for (const line of chunks) {
    source = source === "" ? line : `${source}\n${line}`
    const loaded = openuiLoad(source, { streaming: true })
    assert.equal(loaded.ok, true, source)
  }
  const final = openuiLoad(source, { streaming: true })
  assert.equal(final.root.name, "Stack")
  assert.equal(final.root.args[0][0].args[1], 12)
})

test("implicit state defaults work before the control that binds them", () => {
  const source = 'root = Stack([Metric("人数", $workers * 2), Slider("并发", 3, 10, 1, $workers), Toggle("开关", $on), Select("模式", ["甲", "乙"], $mode)])'
  const loaded = openuiLoad(source)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.root.args[0][0].args[1], 6)
  assert.equal(loaded.root.args[0][1].args[4], 3)
  assert.equal(loaded.root.args[0][2].args[1], false)
  assert.equal(loaded.root.args[0][3].args[2], "甲")
  assert.equal(loaded.defaults.get("$workers"), 3)
  assert.equal(loaded.defaults.get("$on"), false)
  assert.equal(loaded.defaults.get("$mode"), "甲")
})

test("unknown components stay safe and are ignored by evaluation", () => {
  const loaded = openuiLoad('root = Stack([TextContent("a"), Unknown("b"), TextContent("c")])')
  assert.equal(loaded.ok, true)
  assert.equal(loaded.root.args[0][1].type, "unknown")
  assert.equal(loaded.root.args[0][2].args[0], "c")
})

test("limits reject oversized source, statements, nodes and depth", () => {
  const huge = openuiLoad("a".repeat(OPENUI_SOURCE_LIMIT + 1))
  assert.equal(huge.ok, false)
  assert.equal(huge.fatal, true)
  const statements = Array.from({ length: OPENUI_STATEMENT_LIMIT }, (_, index) => `s${index} = 1`)
  const tooMany = openuiLoad(`${statements.join("\n")}\nroot = Stack([TextContent("x")])`)
  assert.equal(tooMany.ok, false)
  assert.equal(tooMany.fatal, true)
  const children = Array.from({ length: OPENUI_NODE_LIMIT + 1 }, () => 'TextContent("x")')
  const tooManyNodes = openuiLoad(`root = Stack([${children.join(",")}])`)
  assert.equal(tooManyNodes.ok, false)
  assert.equal(tooManyNodes.fatal, true)
  const deep = `root = ${"Stack([".repeat(17)}TextContent("x")${"])".repeat(17)}`
  const tooDeep = openuiLoad(deep)
  assert.equal(tooDeep.ok, false)
})

test("formatting, plain values and action payload validation work", () => {
  assert.equal(openuiFormatNumber(2), "2")
  assert.equal(openuiFormatNumber(2.25), "2.3")
  assert.equal(openuiFormatNumber(Number.NaN), "—")
  assert.equal(openuiFormatMetric(null), "—")
  assert.equal(openuiFormatMetric(true), "true")
  assert.equal(openuiFormatMetric(3.14159), "3.1")
  assert.equal(openuiNumberOf("12"), 12)
  assert.equal(isOpenuiPending(openuiNumberOf("nope", { streaming: true })), true)
  assert.equal(textOf([1, "a"]), "1, a")
  const formatted = openuiFormatAction("hello", { a: 1, ok: true })
  assert.equal(formatted.ok, true)
  assert.equal(formatted.text, 'hello\n（OpenUI action：{"a":1,"ok":true}）')
  assert.equal(openuiFormatAction("").ok, false)
  assert.equal(openuiFormatAction("x".repeat(OPENUI_ACTION_MESSAGE_LIMIT + 1)).ok, false)
  assert.equal(openuiFormatAction("hi", { blob: "x".repeat(OPENUI_ACTION_CONTEXT_LIMIT + 1) }).ok, false)
  assert.equal(openuiFormatAction("hi", { constructor: 1 }).ok, false)
  assert.equal(openuiFormatAction("hi", { nested: { type: "component" } }).ok, false)
  assert.equal(openuiFormatAction("x".repeat(8001)).ok, false)
  assert.throws(() => plainValue({ constructor: 1 }))
  assert.throws(() => plainValue(Number.POSITIVE_INFINITY))
  assert.equal(plainValue(undefined), undefined)
  assert.deepEqual(plainValue([1, { a: "b" }]), [1, { a: "b" }])
})

test("action evaluation handles ToAssistant, Reset, Set and URL safety", () => {
  const loaded = openuiLoad(SAMPLE)
  const state = new Map<string, unknown>([["$workers", 20], ["$cache", true], ["$mode", "吞吐优先"], ["$note", "备注"]])
  const buttons = loaded.root.args[0][5].args[0]
  const assistant = openuiEvaluateAction(loaded.program, buttons[0].action, state)
  assert.equal(assistant.ok, true)
  assert.equal(assistant.kind, "assistant")
  assert.equal(assistant.event.type, "continue_conversation")
  assert.equal(assistant.event.humanFriendlyMessage, "应用配置")
  assert.deepEqual(assistant.event.params.context, { workers: 20, cache: true, mode: "吞吐优先", note: "备注" })
  assert.equal(assistant.event.formState.$workers, 20)
  assert.ok(assistant.text.includes("（OpenUI action："))
  const reset = openuiEvaluateAction(loaded.program, buttons[1].action, state)
  assert.equal(reset.ok, true)
  assert.deepEqual(reset.names, ["$workers", "$cache", "$mode", "$note"])
  const setSource = '$on = false\nset = @Set($on, true)\nroot = Stack([Button("开", set)])'
  const setLoaded = openuiLoad(setSource)
  const set = openuiEvaluateAction(setLoaded.program, setLoaded.root.args[0][0].action, new Map())
  assert.deepEqual(set, { ok: true, kind: "set", name: "$on", value: true })
  assert.equal(openuiEvaluateAction(loaded.program, { type: "action", name: "Nope", args: [] }, state).ok, false)
  assert.equal(openuiEvaluateAction(null, buttons[0].action, state).ok, false)
  const openSource = 'root = Stack([Button("o", @OpenUrl("https://example.com/a")), Button("bad", @OpenUrl("javascript:alert(1)"))])'
  const openLoaded = openuiLoad(openSource)
  const good = openuiEvaluateAction(openLoaded.program, openLoaded.root.args[0][0].action, new Map())
  assert.deepEqual(good, { ok: true, kind: "open", url: "https://example.com/a" })
  const bad = openuiEvaluateAction(openLoaded.program, openLoaded.root.args[0][1].action, new Map())
  assert.equal(bad.ok, false)
  assert.match(bad.note, /链接被拒绝/)
})

test("URL whitelist accepts http, https and relative paths only", () => {
  for (const url of ["https://example.com", "http://a.dev/x", "relative/path", "./a", "#hash", "/abs", "?q=1"]) {
    assert.equal(isSafeOpenUrl(url), true, url)
  }
  for (const url of ["javascript:alert(1)", "data:text/html,x", "vbscript:x", "file:///etc/passwd", "//evil.dev/x", "https://a.dev\\x", "https://a.dev/\n", "", "   ", "x".repeat(2049)]) {
    assert.equal(isSafeOpenUrl(url), false, url)
  }
  assert.equal(isSafeOpenUrl("  https://example.com  "), true)
})

test("markdown renders valid, streaming and invalid openui fences safely", () => {
  const validHtml = renderMarkdown(`前文\n\n\`\`\`openui\n${SAMPLE}\n\`\`\`\n\n后文`)
  assert.ok(validHtml.includes('<div class="fence fence-openui" data-openui-state="pending" data-openui-streaming="0"'))
  assert.ok(validHtml.includes("data-openui-src="))
  assert.ok(!validHtml.includes("&lt;div class=\"fence fence-openui\" data-openui-state=\"pending\""))
  const host = openuiHostOf(validHtml)
  assert.notEqual(host, null)
  assert.equal(host?.source, SAMPLE)
  assert.equal(host?.streaming, false)
  const partial = renderMarkdown('```openui\nroot = Stack([TextContent("hi")')
  assert.ok(partial.includes('data-openui-streaming="1"'))
  assert.equal(openuiHostOf(partial)?.streaming, true)
  assert.equal(openuiHostOf(partial)?.source, 'root = Stack([TextContent("hi")')
  const invalid = renderMarkdown('```openui\nroot = Stack([TextContent("hi")\n```')
  assert.ok(invalid.includes('data-openui-state="invalid"'))
  assert.ok(invalid.includes('class="fence-note disclosure-label"'))
  assert.ok(!invalid.includes("data-openui-src="))
  assert.equal(openuiHostOf(invalid), null)
  const hostileSource = 'root = Stack([TextContent("<img src=x onerror=alert(1)> \\"quoted\\"")])'
  const hostileHtml = renderMarkdown(`\`\`\`openui\n${hostileSource}\n\`\`\``)
  assert.ok(!hostileHtml.includes("<img"))
  assert.ok(hostileHtml.includes("&lt;img"))
  assert.equal(openuiHostOf(hostileHtml)?.source, hostileSource)
  const oversized = renderMarkdown(`\`\`\`openui\n${"a".repeat(OPENUI_SOURCE_LIMIT + 1)}\n\`\`\``)
  assert.ok(oversized.includes('data-openui-state="invalid"'))
  assert.ok(oversized.includes("字符"))
  const empty = renderMarkdown("```openui\n```")
  assert.ok(empty.includes('data-openui-state="invalid"'))
  const normal = renderMarkdown("```js\nconst x = 1\n```")
  assert.ok(!normal.includes("fence-openui"))
  assert.ok(normal.includes('class="fence"'))
})

test("empty streaming and invalid streaming degrade without throwing", () => {
  const empty = openuiLoad("", { streaming: true })
  assert.equal(empty.ok, true)
  assert.equal(empty.root, null)
  assert.equal(empty.pending, true)
  const badLast = openuiLoad("root = Stack([", { streaming: true })
  assert.equal(badLast.ok, true)
  assert.equal(badLast.root, null)
  const huge = openuiLoad("a".repeat(OPENUI_SOURCE_LIMIT + 1), { streaming: true })
  assert.equal(huge.ok, false)
  assert.equal(huge.fatal, true)
})
