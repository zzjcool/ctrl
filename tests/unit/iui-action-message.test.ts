import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { makeDocument } from "../support/iui-dom.ts"
import {
  iuiActionFields,
  iuiActionValue,
  parseIuiActionMessage,
  renderIuiActionMessage,
} from "../../src/web/public/iui-action.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const LIVE_TEXT = '应用配置\n（OpenUI action：{"workers":17,"cache":false,"mode":"性能","note":"live 7333"}）'

test("new action messages parse both colons, whitespace and multiline titles", () => {
  const full = '应用配置：{"workers":24,"cache":true,"mode":"吞吐优先","note":"7333实测"}'
  const parsed = parseIuiActionMessage(full)
  assert.ok(parsed)
  assert.equal(parsed.title, "应用配置")
  assert.equal(parsed.raw, full)
  assert.equal(parsed.json, '{"workers":24,"cache":true,"mode":"吞吐优先","note":"7333实测"}')
  assert.deepEqual(
    parsed.fields.map((field) => [field.key, field.label, field.text, field.kind]),
    [
      ["workers", "并发数", "24", "number"],
      ["cache", "缓存", "开启", "boolean"],
      ["mode", "模式", "吞吐优先", "string"],
      ["note", "备注", "7333实测", "string"],
    ],
  )
  const half = ' 记录 BMI \n : \n {"height":165,"weight":70,"gender":"男","bmi":25.7} \n'
  const bmi = parseIuiActionMessage(half)
  assert.ok(bmi)
  assert.equal(bmi.title, "记录 BMI")
  assert.equal(bmi.raw, half)
  assert.deepEqual(
    bmi.fields.map((field) => [field.label, field.text]),
    [
      ["身高", "165"],
      ["体重", "70"],
      ["性别", "男"],
      ["BMI", "25.7"],
    ],
  )
  const colonTitle = 'Re: 提交扩缩容方案：{"level":"高"}'
  const colon = parseIuiActionMessage(colonTitle)
  assert.ok(colon)
  assert.equal(colon.title, "Re: 提交扩缩容方案")
  assert.equal(colon.fields[0]?.label, "档位")
  const array = parseIuiActionMessage('选择：[1,2,3]')
  assert.ok(array)
  assert.deepEqual(
    array.fields.map((field) => [field.key, field.label, field.text, field.kind]),
    [["value", "内容", "1、2、3", "list"]],
  )
})

test("legacy OpenUI action messages still parse with their raw text intact", () => {
  const parsed = parseIuiActionMessage(LIVE_TEXT)
  assert.ok(parsed)
  assert.equal(parsed.title, "应用配置")
  assert.equal(parsed.raw, LIVE_TEXT)
  assert.equal(parsed.json, '{"workers":17,"cache":false,"mode":"性能","note":"live 7333"}')
  assert.deepEqual(
    parsed.fields.map((field) => [field.key, field.label, field.text, field.kind]),
    [
      ["workers", "并发数", "17", "number"],
      ["cache", "缓存", "关闭", "boolean"],
      ["mode", "模式", "性能", "string"],
      ["note", "备注", "live 7333", "string"],
    ],
  )
  const single = '旧动作（OpenUI action：{"title":"旧"}）'
  const inline = parseIuiActionMessage(single)
  assert.ok(inline)
  assert.equal(inline.title, "旧动作")
  assert.equal(inline.raw, single)
  assert.equal(inline.fields[0]?.label, "标题")
  assert.equal(inline.fields[0]?.text, "旧")
  const residual = '应用配置\n@ToAssistant("应用配置", {"workers":17})\n（OpenUI action：{"workers":17}）'
  const residualParsed = parseIuiActionMessage(residual)
  assert.ok(residualParsed)
  assert.equal(residualParsed.title, "应用配置")
  assert.equal(residualParsed.raw, residual)
  assert.equal(residualParsed.fields[0]?.text, "17")
  const trailing = '应用配置\n（OpenUI action：{"workers":17}）\n@ToAssistant("应用配置", {"workers":17})'
  const trailingParsed = parseIuiActionMessage(trailing)
  assert.ok(trailingParsed)
  assert.equal(trailingParsed.title, "应用配置")
  assert.equal(trailingParsed.raw, trailing)
  const direct = '@ToAssistant("确认发布", {"threshold":3})'
  const directParsed = parseIuiActionMessage(direct)
  assert.ok(directParsed)
  assert.equal(directParsed.title, "确认发布")
  assert.equal(directParsed.raw, direct)
  assert.equal(directParsed.fields[0]?.text, "3")
})

test("common keys map to Chinese labels and unknown keys stay literal", () => {
  const context = {
    workers: 8,
    cache: true,
    mode: "均衡",
    note: "测试",
    height: 165,
    weight: 70,
    gender: "男",
    bmi: 25.7,
    range: "近 6 小时",
    level: "高",
    enabled: false,
    title: "配置",
    threshold: 3,
    custom_key: "x",
  }
  const parsed = parseIuiActionMessage(`全量配置：${JSON.stringify(context)}`)
  assert.ok(parsed)
  const labels = Object.fromEntries(parsed.fields.map((field) => [field.key, field.label]))
  assert.deepEqual(labels, {
    workers: "并发数",
    cache: "缓存",
    mode: "模式",
    note: "备注",
    height: "身高",
    weight: "体重",
    gender: "性别",
    bmi: "BMI",
    range: "时间范围",
    level: "档位",
    enabled: "启用",
    title: "标题",
    threshold: "阈值",
    custom_key: "custom_key",
  })
})

test("booleans, empty values, arrays, nested objects and deep values format safely", () => {
  const parsed = parseIuiActionMessage(
    '提交\n（OpenUI action：{"cache":true,"note":"","empty":null,"blank":"   ","enabled":false,"tags":["alpha","beta"],"list":[1,2,3],"none":[],"config":{"host":"a.example","port":80},"emptyObject":{},"long":"' +
      "x".repeat(300) +
      '"}）',
  )
  assert.ok(parsed)
  const byKey = new Map(parsed.fields.map((field) => [field.key, field]))
  assert.equal(byKey.get("cache")?.text, "开启")
  assert.equal(byKey.get("cache")?.kind, "boolean")
  assert.equal(byKey.get("cache")?.bool, true)
  assert.equal(byKey.get("enabled")?.text, "关闭")
  assert.equal(byKey.get("enabled")?.bool, false)
  assert.equal(byKey.get("note")?.text, "—")
  assert.equal(byKey.get("note")?.kind, "empty")
  assert.equal(byKey.get("empty")?.text, "—")
  assert.equal(byKey.get("blank")?.text, "—")
  assert.equal(byKey.get("emptyObject")?.text, "—")
  assert.equal(byKey.get("tags")?.text, "alpha、beta")
  assert.equal(byKey.get("tags")?.kind, "list")
  assert.equal(byKey.get("list")?.text, "1、2、3")
  assert.equal(byKey.get("none")?.text, "—")
  assert.equal(byKey.get("config.host")?.label, "config · host")
  assert.equal(byKey.get("config.host")?.text, "a.example")
  assert.equal(byKey.get("config.port")?.text, "80")
  assert.equal(byKey.get("long")?.text, "x".repeat(300))
  assert.equal(iuiActionValue(undefined).text, "—")
  assert.equal(iuiActionValue(Number.NaN).text, "—")
  assert.equal(iuiActionValue({}).text, "—")
  assert.equal(iuiActionValue([]).text, "—")
  const deep = parseIuiActionMessage(`深层：${JSON.stringify({ a: { b: { c: { d: { e: { f: 1 } } } } } })}`)
  assert.ok(deep)
  const leaf = deep.fields.find((field) => field.key === "a.b.c.d.e")
  assert.ok(leaf)
  assert.equal(leaf.text, '{"f":1}')
  assert.equal(leaf.kind, "nested")
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.doesNotThrow(() => iuiActionValue(cyclic))
  assert.doesNotThrow(() => iuiActionValue({ big: 1n, fn: () => 1 }))
  assert.equal(iuiActionFields([1, 2])[0]?.label, "内容")
})

test("malformed, empty and ordinary messages stay plain text", () => {
  assert.equal(parseIuiActionMessage(""), null)
  assert.equal(parseIuiActionMessage("   \n "), null)
  assert.equal(parseIuiActionMessage("普通消息"), null)
  assert.equal(parseIuiActionMessage("普通消息：今天 10 点开会"), null)
  assert.equal(parseIuiActionMessage("时间：12:30"), null)
  assert.equal(parseIuiActionMessage("：{\"workers\":17}"), null)
  assert.equal(parseIuiActionMessage('应用配置：{broken}'), null)
  assert.equal(parseIuiActionMessage('应用配置\n（OpenUI action：{broken）'), null)
  assert.equal(parseIuiActionMessage('\n（OpenUI action：{"workers":17}）'), null)
  assert.equal(parseIuiActionMessage('应用配置\n（OpenUI action：）'), null)
  assert.equal(parseIuiActionMessage('应用配置\n（OpenUI action：{"workers":17}） 尾部'), null)
  assert.equal(parseIuiActionMessage('@ToAssistant("确认发布", {workers: 17})'), null)
  assert.equal(parseIuiActionMessage(null), null)
  assert.equal(parseIuiActionMessage(42), null)
})

test("rendered cards default folded, contain fields, and keep raw folded", () => {
  const parsed = parseIuiActionMessage('应用配置：{"workers":24,"cache":true,"mode":"吞吐优先","note":"7333实测"}')
  assert.ok(parsed)
  const doc = makeDocument().doc
  const card = renderIuiActionMessage(parsed, doc)
  assert.ok(card)
  assert.equal(card.tagName, "DETAILS")
  assert.equal(card.className, "iui-action-message user-text")
  assert.equal(card.getAttribute("data-iui-action"), "message")
  assert.equal(card.hasAttribute("open"), false)
  assert.equal(card.querySelector(".iui-action-title")?.textContent, "应用配置")
  assert.equal(card.querySelector(".iui-action-peek")?.textContent, "并发数 24 · 缓存 开启 · 模式 吞吐优先")
  assert.ok(card.querySelector(".iui-action-chevron"))
  const fields = card.querySelectorAll(".iui-action-field")
  assert.deepEqual(
    fields.map((row: any) => [
      row.getAttribute("data-key"),
      row.querySelector(".iui-action-label")?.textContent,
      row.querySelector(".iui-action-value")?.textContent,
      row.querySelector(".iui-action-value")?.getAttribute("data-kind"),
    ]),
    [
      ["workers", "并发数", "24", "number"],
      ["cache", "缓存", "开启", "boolean"],
      ["mode", "模式", "吞吐优先", "string"],
      ["note", "备注", "7333实测", "string"],
    ],
  )
  assert.equal(fields[1]?.querySelector(".iui-action-value")?.getAttribute("data-bool"), "true")
  const raw = card.querySelector(".iui-action-raw")
  assert.ok(raw)
  assert.equal(raw.tagName, "DETAILS")
  assert.equal(raw.hasAttribute("open"), false)
  assert.equal(raw.querySelector("summary")?.textContent, "原始回传")
  assert.equal(raw.querySelector(".iui-action-raw-text")?.textContent, parsed.raw)
  assert.equal(card.querySelectorAll("script").length, 0)
  const empty = parseIuiActionMessage('确认发布：{}')
  assert.ok(empty)
  const emptyCard = renderIuiActionMessage(empty, doc)
  assert.ok(emptyCard)
  assert.equal(emptyCard.querySelector(".iui-action-empty")?.textContent, "未附带字段")
  assert.equal(emptyCard.querySelector(".iui-action-peek")?.textContent, "未附带字段")
  assert.equal(renderIuiActionMessage(null, doc), null)
})

test("hostile keys and values stay literal text and create no markup nodes", () => {
  const context = {
    note: "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>": "<b>bold</b>",
    dsl: '<button onClick="GenUI.issueNewTurn(1)">x</button>',
  }
  const text = `危险配置：${JSON.stringify(context)}`
  const parsed = parseIuiActionMessage(text)
  assert.ok(parsed)
  const doc = makeDocument().doc
  const card = renderIuiActionMessage(parsed, doc)
  assert.ok(card)
  assert.equal(card.querySelectorAll("script").length, 0)
  assert.equal(card.querySelectorAll("img").length, 0)
  assert.equal(card.querySelectorAll("b").length, 0)
  assert.equal(card.querySelectorAll("button").length, 0)
  const values = card.querySelectorAll(".iui-action-value").map((node: any) => node.textContent)
  assert.deepEqual(values, [
    "<script>alert(1)</script>",
    "<b>bold</b>",
    '<button onClick="GenUI.issueNewTurn(1)">x</button>',
  ])
  const labels = card.querySelectorAll(".iui-action-label").map((node: any) => node.textContent)
  assert.deepEqual(labels, ["备注", "<img src=x onerror=alert(1)>", "dsl"])
  assert.equal(card.querySelector(".iui-action-raw-text")?.textContent, text)
})

test("the action renderer has no markup sinks and does not evaluate DSL", () => {
  const source = readFileSync(path.join(repoRoot, "src/web/public/iui-action.js"), "utf8")
  assert.equal(source.includes("innerHTML"), false)
  assert.equal(source.includes("outerHTML"), false)
  assert.equal(source.includes("insertAdjacentHTML"), false)
  assert.equal(source.includes("document.write"), false)
  assert.equal(source.includes("eval("), false)
  assert.equal(source.includes("new Function"), false)
  assert.equal(source.includes("openui-action-"), false)
  const hostile = parseIuiActionMessage('执行：{"code":"globalThis.__iui_action_pwned = true"}')
  assert.ok(hostile)
  const card = renderIuiActionMessage(hostile, makeDocument().doc)
  assert.ok(card)
  assert.equal((globalThis as Record<string, unknown>).__iui_action_pwned, undefined)
  assert.match(card.querySelector(".iui-action-value")?.textContent ?? "", /globalThis\.__iui_action_pwned/)
})
