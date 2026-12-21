import assert from "node:assert/strict"
import { test } from "node:test"
import { makeDocument, openuiHost } from "../support/openui-dom.ts"
import {
  openuiActionFields,
  openuiActionValue,
  parseOpenuiActionMessage,
  renderOpenuiActionMessage,
} from "../../src/web/public/openui-action.js"

const LIVE_TEXT = '应用配置\n（OpenUI action：{"workers":17,"cache":false,"mode":"性能","note":"live 7333"}）'

test("old and new OpenUI action messages parse into friendly labels and values", () => {
  const parsed = parseOpenuiActionMessage(LIVE_TEXT)
  assert.ok(parsed)
  assert.equal(parsed.title, "应用配置")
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
})

test("booleans, empty values and unknown keys stay readable", () => {
  const parsed = parseOpenuiActionMessage(
    '提交\n（OpenUI action：{"cache":true,"note":"","empty":null,"blank":"   ","threshold":3,"enabled":false}）',
  )
  assert.ok(parsed)
  const byKey = new Map(parsed.fields.map((field) => [field.key, field]))
  assert.equal(byKey.get("cache")?.label, "缓存")
  assert.equal(byKey.get("cache")?.text, "开启")
  assert.equal(byKey.get("cache")?.kind, "boolean")
  assert.equal(byKey.get("cache")?.bool, true)
  assert.equal(byKey.get("note")?.text, "—")
  assert.equal(byKey.get("note")?.kind, "empty")
  assert.equal(byKey.get("empty")?.text, "—")
  assert.equal(byKey.get("blank")?.text, "—")
  assert.equal(byKey.get("threshold")?.label, "threshold")
  assert.equal(byKey.get("threshold")?.text, "3")
  assert.equal(byKey.get("enabled")?.text, "关闭")
  assert.equal(byKey.get("enabled")?.bool, false)
})

test("nested objects, arrays and long values flatten without throwing", () => {
  const long = "x".repeat(300)
  const parsed = parseOpenuiActionMessage(
    `复杂配置\n（OpenUI action：${JSON.stringify({
      config: { host: "a.example", port: 80 },
      tags: ["alpha", "beta"],
      list: [1, 2, 3],
      empty: [],
      blank: "   ",
      long,
    })}）`,
  )
  assert.ok(parsed)
  const fields = new Map(parsed.fields.map((field) => [field.key, field]))
  assert.equal(fields.get("config.host")?.label, "config · host")
  assert.equal(fields.get("config.host")?.text, "a.example")
  assert.equal(fields.get("config.port")?.text, "80")
  assert.equal(fields.get("tags")?.text, "alpha、beta")
  assert.equal(fields.get("tags")?.kind, "list")
  assert.equal(fields.get("list")?.text, "1、2、3")
  assert.equal(fields.get("empty")?.text, "—")
  assert.equal(fields.get("blank")?.text, "—")
  assert.equal(fields.get("long")?.text, long)
  assert.equal(openuiActionValue(undefined).text, "—")
  assert.equal(openuiActionValue(Number.NaN).text, "—")
})

test("malformed, partial and ambiguous messages stay plain text", () => {
  assert.equal(parseOpenuiActionMessage(""), null)
  assert.equal(parseOpenuiActionMessage("普通消息"), null)
  assert.equal(parseOpenuiActionMessage("应用配置（OpenUI action：{\"workers\":17}）"), null)
  assert.equal(parseOpenuiActionMessage("应用配置\n（OpenUI action：{broken）"), null)
  assert.equal(parseOpenuiActionMessage("\n（OpenUI action：{\"workers\":17}）"), null)
  assert.equal(parseOpenuiActionMessage("应用配置\n（OpenUI action：）"), null)
  assert.equal(parseOpenuiActionMessage("应用配置\n（OpenUI action：{\"workers\":17}） 尾部"), null)
})

test("empty contexts and primitive contexts render a safe fallback", () => {
  const empty = parseOpenuiActionMessage("确认\n（OpenUI action：{}）")
  assert.ok(empty)
  assert.deepEqual(openuiActionFields({}), [])
  const emptyDoc = makeDocument().doc
  const emptyCard = renderOpenuiActionMessage(empty, emptyDoc)
  assert.ok(emptyCard)
  assert.equal(emptyCard.querySelector(".openui-action-empty")?.textContent, "未附带字段")
  assert.equal(emptyCard.querySelector(".openui-action-peek")?.textContent, "未附带字段")
  const array = parseOpenuiActionMessage('选择\n（OpenUI action：[1,2,3]）')
  assert.ok(array)
  assert.deepEqual(
    array.fields.map((field) => [field.key, field.label, field.text]),
    [["value", "内容", "1、2、3"]],
  )
})

test("rendered card shows labels and values without exposing raw JSON by default", () => {
  const parsed = parseOpenuiActionMessage(LIVE_TEXT)
  assert.ok(parsed)
  const doc = makeDocument().doc
  const card = renderOpenuiActionMessage(parsed, doc)
  assert.ok(card)
  assert.equal(card.tagName, "DETAILS")
  assert.equal(card.getAttribute("data-openui-action"), "message")
  assert.equal(card.hasAttribute("open"), true)
  assert.equal(card.querySelector(".openui-action-title")?.textContent, "应用配置")
  assert.match(card.querySelector(".openui-action-peek")?.textContent ?? "", /并发数 17 · 缓存 关闭 · 模式 性能/)
  const fields = card.querySelectorAll(".openui-action-field")
  assert.deepEqual(
    fields.map((row: any) => [
      row.getAttribute("data-key"),
      row.querySelector(".openui-action-label")?.textContent,
      row.querySelector(".openui-action-value")?.textContent,
      row.querySelector(".openui-action-value")?.getAttribute("data-kind"),
    ]),
    [
      ["workers", "并发数", "17", "number"],
      ["cache", "缓存", "关闭", "boolean"],
      ["mode", "模式", "性能", "string"],
      ["note", "备注", "live 7333", "string"],
    ],
  )
  assert.equal(fields[1]?.querySelector(".openui-action-value")?.getAttribute("data-bool"), "false")
  const raw = card.querySelector(".openui-action-raw")
  assert.ok(raw)
  assert.equal(raw.tagName, "DETAILS")
  assert.equal(raw.hasAttribute("open"), false)
  assert.equal(raw.querySelector(".openui-action-raw-text")?.textContent, LIVE_TEXT)
  assert.equal(card.querySelectorAll("script").length, 0)
})

test("hostile keys and values stay literal text and never create markup", () => {
  const context = {
    note: "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>": "<b>bold</b>",
  }
  const text = `危险配置\n（OpenUI action：${JSON.stringify(context)}）`
  const parsed = parseOpenuiActionMessage(text)
  assert.ok(parsed)
  const doc = makeDocument().doc
  const card = renderOpenuiActionMessage(parsed, doc)
  assert.ok(card)
  assert.equal(card.querySelectorAll("script").length, 0)
  assert.equal(card.querySelectorAll("img").length, 0)
  assert.equal(card.querySelectorAll("b").length, 0)
  const values = card.querySelectorAll(".openui-action-value").map((node: any) => node.textContent)
  assert.deepEqual(values, ["<script>alert(1)</script>", "<b>bold</b>"])
  const labels = card.querySelectorAll(".openui-action-label").map((node: any) => node.textContent)
  assert.deepEqual(labels, ["备注", "<img src=x onerror=alert(1)>"])
  assert.equal(card.querySelector(".openui-action-raw-text")?.textContent, text)
})

test("OpenUI action idempotency keys differ across separate page loads", async () => {
  const source = [
    "$workers = 12",
    'action = @ToAssistant("应用配置", {workers: $workers})',
    'button = Button("应用", action)',
    "root = Stack([button])",
  ].join("\n")
  const keys: string[] = []
  for (const name of ["fresh-page-a", "fresh-page-b"]) {
    const mod = (await import(new URL(`../../src/web/public/openui.js?${name}`, import.meta.url).href)) as {
      openuiPaint: (host: unknown) => unknown
      setOpenuiMainSender: (handler: ((payload: { idempotencyKey: string }) => unknown) | null) => void
    }
    mod.setOpenuiMainSender((payload) => {
      keys.push(payload.idempotencyKey)
      return { ok: true }
    })
    const { host } = openuiHost(source)
    mod.openuiPaint(host)
    const button = host.querySelector(".openui-button")
    assert.ok(button)
    button.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    mod.setOpenuiMainSender(null)
  }
  assert.equal(keys.length, 2)
  assert.notEqual(keys[0], keys[1])
  assert.ok(keys.every((key) => key.startsWith("openui-")))
})
