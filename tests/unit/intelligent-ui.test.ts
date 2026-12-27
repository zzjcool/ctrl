import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { IUI_SOURCE_LIMIT } from "../../src/web/public/iui-base.js"
import { iuiBuiltinScope, iuiEval, iuiInvoke, iuiScope, iuiBind } from "../../src/web/public/iui-eval.js"
import { parseExpressionSource, parseIuiStatement } from "../../src/web/public/iui-expr.js"
import { iuiCheck, parseIui } from "../../src/web/public/iui-parse.js"
import { iuiHostOf, renderMarkdown } from "../../src/web/public/markdown.js"
import { IUI_CATALOG, IUI_ICON_NAMES } from "../../src/web/public/iui-catalog.js"
import { IUI_PROMPT_COMPONENT_KEYS, IUI_PROMPT_ICON_NAMES } from "../../src/shared/iui-prompt.ts"
import { agentSystemPrompt, checkSystemPrompt } from "../../src/server/system-prompt.ts"
import { buildFocusSystemPrompt } from "../../src/focus/service-helpers.ts"
import { iuiPaint, setIuiMainSender } from "../../src/web/public/iui.js"
import { iuiHost, makeDocument } from "../support/iui-dom.ts"

const SAMPLE = [
  "## 产能配置",
  "",
  "拖动滑块查看 **预计吞吐**，然后提交配置。",
  "",
  "{@body const [workers, setWorkers] = useState(12)}",
  "{@body const [cache, setCache] = useState(false)}",
  '{@body const [mode, setMode] = useState("均衡")}',
  '{@body const [note, setNote] = useState("")}',
  "{@body const limit = workers * 1.4}",
  "<metric label=\"预计吞吐\" value={limit + 35} unit=\"单/秒\" note={cache ? \"缓存已开启\" : \"缓存关闭\"}/>",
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

function evalSource(source: string, bindings: Record<string, unknown> = {}): unknown {
  const scope = iuiScope(iuiBuiltinScope())
  for (const [key, value] of Object.entries(bindings)) iuiBind(scope, key, value)
  return iuiEval(parseExpressionSource(source), scope)
}

test("expressions cover arithmetic, logic, collections, methods, templates and closures", () => {
  const bindings = { seats: 12, cache: false, mode: "均衡", items: [1, 2, 3] }
  assert.equal(evalSource("seats * 29", bindings), 348)
  assert.equal(evalSource('cache ? "on" : "off"', bindings), "off")
  assert.equal(evalSource('seats > 10 && mode === "均衡"', bindings), true)
  assert.equal(evalSource('seats > 20 || mode !== "均衡"', bindings), false)
  assert.equal(evalSource("null ?? 7", bindings), 7)
  assert.deepEqual(evalSource("[seats, seats / 2, 1 + 2]", bindings), [12, 6, 3])
  assert.deepEqual(evalSource("{seats, cache, label: mode}", bindings), { seats: 12, cache: false, label: "均衡" })
  assert.equal(evalSource("`值 ${seats} ${mode}`", bindings), "值 12 均衡")
  assert.deepEqual(evalSource("items.map((x) => x * 2)", bindings), [2, 4, 6])
  assert.equal(evalSource("items.filter((x) => x > 1).join(\"-\")", bindings), "2-3")
  assert.equal(evalSource("items.includes(2)", bindings), true)
  assert.equal(evalSource("Math.round(51.8)", bindings), 52)
  assert.equal(evalSource('JSON.stringify({seats, mode})', bindings), '{"seats":12,"mode":"均衡"}')
  assert.equal(evalSource('"abc".toUpperCase()', bindings), "ABC")
  assert.equal(iuiInvoke(evalSource("(a, b) => a + b", bindings), [2, 3]), 5)
  assert.ok(Number.isNaN(evalSource("missing * 2", bindings)))
  assert.throws(() => evalSource("({}).constructor", bindings))
  assert.throws(() => evalSource("[1,2].forEach((x) => x)", bindings))
  assert.throws(() => evalSource("Math.max.constructor", bindings))
})

test("statement parser accepts both hook spellings and const declarations", () => {
  const hook = parseIuiStatement("const [seats, setSeats] = DIL.useState(8)")
  assert.equal(hook.ok, true)
  assert.equal(hook.ok && hook.kind, "state")
  assert.equal(hook.ok && hook.kind === "state" ? hook.name : "", "seats")
  assert.equal(hook.ok && hook.kind === "state" ? hook.setter : "", "setSeats")
  const shortHook = parseIuiStatement("const [n, setN] = useState(10, { key: \"count\" })")
  assert.equal(shortHook.ok && shortHook.kind === "state" ? shortHook.key : "", "count")
  const derived = parseIuiStatement("const price = seats * 29")
  assert.equal(derived.ok && derived.kind, "const")
  assert.equal(parseIuiStatement("seats = 2").ok, false)
})

test("parser reads markdown, statements, elements, conditionals, each and inline expressions", () => {
  const source = [
    "## 标题",
    "",
    "{@body const [n, setN] = useState(2)}",
    "{@body const items = [\"a\", \"b\"]}",
    '<box border padding={3} gap={2}>',
    "  <title size=\"xl\">标题 <bold>重点</bold> {n}</title>",
    "  {#if n > 1}<text>big {n}</text>{:else}<text>small</text>{/if}",
    "  {#each items as item, i}<text>{i}:{item}</text>{:each}",
    "</box>",
  ].join("\n").replace("{:each}", "{/each}")
  const parsed = parseIui(source)
  assert.equal(parsed.fatal, false)
  assert.equal(parsed.recovery.length, 0)
  assert.equal(parsed.statements.length, 2)
  assert.deepEqual(parsed.nodes.map((node) => (node as { type: string }).type), ["mdHeading", "element"])
  assert.equal(iuiCheck(source).ok, true)
  const box = parsed.nodes[1] as { children: Array<{ type: string; name?: string }> }
  assert.deepEqual(box.children.map((node) => `${node.type}:${node.name ?? ""}`), ["element:title", "if:", "each:"])
})

test("streaming parser trims incomplete constructs and auto-closes open elements", () => {
  const partial = '## 标题\n<box border>\n<metric label="A" value={1}/>\n<slider min={1'
  const parsed = parseIui(partial, { streaming: true })
  assert.equal(parsed.fatal, false)
  assert.equal(parsed.recovery.includes("unterminated_tag"), true)
  assert.equal(parsed.recovery.includes("unclosed_tag"), true)
  const box = parsed.nodes[1] as { children: Array<{ name?: string }> }
  assert.deepEqual(box.children.map((node) => node.name), ["metric"])
  const unclosedValue = parseIui("## 标题\n<text>值 {workers *", { streaming: true })
  assert.equal(unclosedValue.fatal, false)
  const textElement = unclosedValue.nodes[1] as { children: Array<{ type: string; text?: string }> }
  assert.deepEqual(textElement.children.map((item) => item.text ?? item.type), ["值 "])
  const brokenClosed = parseIui('<box><title>hi</box>', { streaming: false })
  assert.equal(brokenClosed.recovery.includes("unclosed_tag"), true)
  assert.equal(iuiCheck('<box><title>hi').ok, false)
  assert.equal(iuiCheck("").ok, false)
  assert.equal(iuiCheck("   ").ok, false)
  assert.equal(iuiCheck("<bogus/>").ok, true)
})

test("source limit, hostile markup and unbalanced syntax degrade safely", () => {
  const host = iuiHost("<img src=x onerror=alert(1)>")
  iuiPaint(host.host)
  assert.equal(host.host.querySelectorAll("img").length, 0)
  const huge = parseIui("a".repeat(IUI_SOURCE_LIMIT + 1))
  assert.equal(huge.fatal, true)
  assert.match(huge.note, /UI 源超过/)
  const hostile = '## Hi\n<text>{"<img src=x onerror=alert(1)>"}</text>\n<image src="javascript:alert(1)" alt="bad"/>'
  const rendered = renderMarkdown(`\`\`\`intelligent-ui\n${hostile}\n\`\`\``)
  assert.ok(rendered.includes("data-iui-src="))
  const { host: painted } = (() => {
    const made = iuiHost(hostile)
    iuiPaint(made.host)
    return made
  })()
  assert.equal(painted.querySelectorAll("img").length, 0)
  assert.equal(painted.querySelectorAll("script").length, 0)
  assert.ok(painted.textContent.includes("<img src=x onerror=alert(1)>"))
  assert.equal(painted.querySelector(".iui-image-invalid")?.textContent, "图片地址无效")
})

test("markdown fence hosts stream, escape raw source, and leave legacy fences as code", () => {
  const closed = renderMarkdown(`前文\n\n\`\`\`intelligent-ui\n<text>{"a & b"}</text>\n\`\`\`\n\n后文`)
  assert.ok(closed.includes('<div class="fence fence-iui" data-iui-state="pending" data-iui-streaming="0"'))
  assert.ok(closed.includes("data-iui-src="))
  assert.ok(!closed.includes('data-iui-state="invalid"'))
  const host = iuiHostOf(closed)
  assert.notEqual(host, null)
  assert.equal(host?.streaming, false)
  assert.equal(host?.source, '<text>{"a & b"}</text>')
  const partial = renderMarkdown("```intelligent-ui\n<box>\n<metric label=\"A\" value={1}/>")
  assert.ok(partial.includes('data-iui-streaming="1"'))
  assert.equal(iuiHostOf(partial)?.streaming, true)
  const invalid = renderMarkdown("```intelligent-ui\n<box><title>hi\n```")
  assert.ok(invalid.includes('data-iui-state="invalid"'))
  assert.ok(invalid.includes('class="fence-note disclosure-label"'))
  assert.ok(!invalid.includes("data-iui-src="))
  const huge = renderMarkdown(`\`\`\`intelligent-ui\n${"a".repeat(IUI_SOURCE_LIMIT + 1)}\n\`\`\``)
  assert.ok(huge.includes('data-iui-state="invalid"'))
  assert.match(huge, /字符/)
  const quoted = '## T\n<text>{"x"} & "q"</text>'
  const escaped = renderMarkdown(`\`\`\`intelligent-ui\n${quoted}\n\`\`\``)
  assert.ok(escaped.includes("&lt;") || escaped.includes("&quot;"))
  assert.equal(iuiHostOf(escaped)?.source, quoted)
  const legacy = renderMarkdown("```openui\nroot = Stack([TextContent(\"旧界面\")])\n```")
  assert.ok(!legacy.includes("fence-iui"))
  assert.ok(!legacy.includes("data-iui-src"))
  assert.ok(legacy.includes("openui"))
  assert.ok(legacy.includes("TextContent"))
  const legacyPartial = renderMarkdown("```openui\nroot = Stack([")
  assert.ok(!legacyPartial.includes("fence-iui"))
  assert.ok(legacyPartial.includes("root = Stack(["))
})

test("system prompt teaches the Intelligent UI protocol and drops OpenUI", () => {
  const prompt = agentSystemPrompt({ name: "main", cwd: "/srv/ctrl" })
  assert.match(prompt, /intelligent-ui fence/)
  assert.match(prompt, /\{@body const \[workers, setWorkers\] = useState\(12\)\}/)
  assert.match(prompt, /GenUI\.issueNewTurn/)
  assert.match(prompt, /barchart/)
  assert.match(prompt, /linechart/)
  assert.match(prompt, /piechart/)
  assert.match(prompt, /progress/)
  assert.match(prompt, /alert/)
  assert.match(prompt, /tabs/)
  assert.match(prompt, /accordion/)
  assert.match(prompt, /items=\[\[title, content\]/)
  assert.match(prompt, /radiogroup/)
  assert.match(prompt, /date/)
  assert.match(prompt, /checkbox\/toggle/)
  assert.match(prompt, /Every control must drive a visible metric/)
  assert.match(prompt, /chart\(title, labels, values\)/)
  assert.match(prompt, /icon\(name: one of arrow-right\|/)
  assert.match(prompt, /32,768 characters/)
  assert.match(prompt, /finalReply/)
  assert.match(prompt, /reply with that finalReply verbatim/)
  assert.deepEqual(Object.keys(IUI_CATALOG).sort(), [...IUI_PROMPT_COMPONENT_KEYS].sort())
  assert.deepEqual([...IUI_ICON_NAMES].sort(), [...IUI_PROMPT_ICON_NAMES].sort())
  const check = checkSystemPrompt(prompt)
  assert.equal(check.ok, true, check.problems.join("; "))
  assert.deepEqual(check.problems, [])
  assert.doesNotMatch(prompt, /openui/i)
  assert.doesNotMatch(prompt, /@ToAssistant|@Reset/)
  const focusPrompt = buildFocusSystemPrompt()
  assert.match(focusPrompt, /intelligent-ui/)
  assert.match(focusPrompt, /GenUI\.issueNewTurn/)
  assert.match(focusPrompt, /当前对话 agent/)
})

test("the prompt self-check reports missing UI or tool context", () => {
  const prompt = agentSystemPrompt({ name: "main", cwd: "/srv/ctrl" })
  const withoutUi = checkSystemPrompt(prompt.replaceAll("intelligent-ui fence", "plain fence"))
  assert.equal(withoutUi.ok, false)
  assert.ok(withoutUi.problems.includes("missing prompt marker: intelligent-ui fence"))
  const withoutTool = checkSystemPrompt(prompt.replace("- preview —", "- preview_removed —"))
  assert.equal(withoutTool.ok, false)
  assert.ok(withoutTool.problems.some((problem) => problem.includes("preview")))
  const withoutChart = checkSystemPrompt(prompt.replace("barchart/chart(title, labels, values)", "barchart(title, labels, values)"))
  assert.equal(withoutChart.ok, false)
  assert.ok(withoutChart.problems.includes("missing UI component: chart"))
  const withoutReportPolicy = checkSystemPrompt(prompt.replace("HTML report policy", "report policy removed"))
  assert.equal(withoutReportPolicy.ok, false)
  assert.ok(withoutReportPolicy.problems.includes("missing prompt marker: HTML report policy"))
})

test("markdown fence rendering remains pure for normal code fences", () => {
  const normal = renderMarkdown("```js\nconst x = 1\n```")
  assert.ok(!normal.includes("fence-iui"))
  assert.ok(normal.includes('class="fence"'))
})

test("document helper exposes a clean fake document", () => {
  const { doc } = makeDocument()
  assert.equal(doc.body.tagName, "BODY")
})
