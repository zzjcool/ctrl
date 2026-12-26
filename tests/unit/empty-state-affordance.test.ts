import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import zhCN from "../../src/web/public/i18n/zh-CN.json" with { type: "json" }

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const settings = readFileSync(path.join(repoRoot, "src/web/public/settings.js"), "utf8")

const EMPTY_IDS = ["observe-empty", "memory-empty"]

const REGION_WORD = new Map([
  ["observe-empty", "观测"],
  ["memory-empty", "记忆"],
])

const FILLER = ["暂无", "无数据", "没有数据", "空空", "待补充", "敬请期待"]

const ACTIONS = ["点", "按", "输入", "派", "创建", "新建", "发", "回车", "保存", "填"]

const ONE_LINE_MAX = 30

function emptyOf(id: string): { className: string; text: string } {
  const hit = new RegExp(`<p class="([^"]*)" id="${id}"[^>]*>([^<]*)</p>`).exec(html)
  assert.ok(hit !== null, `index.html has no ${id} empty state`)
  return { className: hit[1].trim(), text: hit[2].trim() }
}

function settingsEmpty(): string {
  const hit = /el\("p", "panel-empty", (?:t\("([^"]+)"\)|"([^"]+)")\)/.exec(settings)
  assert.ok(hit !== null, "settings.js still paints its empty answer on .panel-empty")
  if (hit[1]) return (zhCN as Record<string, string>)[hit[1]] ?? ""
  return hit[2]
}

function charCount(text: string): number {
  return [...text].length
}

function bodyOf(text: string): string {
  return text.endsWith("。") ? text.slice(0, -1) : text
}

function allEmptyCopies(): Array<readonly [string, string]> {
  const copies = EMPTY_IDS.map((id) => [id, emptyOf(id).text] as const)
  return [...copies, ["settings-body", settingsEmpty()] as const]
}

test("no empty state falls back to the filler line that says nothing", () => {
  for (const [id, text] of allEmptyCopies()) {
    assert.ok(charCount(text) > 4, `${id} must carry a sentence, not a stub: ${text}`)
    for (const filler of FILLER) {
      assert.equal(text.includes(filler), false, `${id} slipped back to filler '${filler}': ${text}`)
    }
  }
})

test("each empty state names the region it stands for", () => {
  for (const id of EMPTY_IDS) {
    const { text } = emptyOf(id)
    const word = REGION_WORD.get(id) ?? ""
    assert.ok(word !== "" && text.includes(word), `${id} must name its own region, got: ${text}`)
  }
})

test("each empty state whose list is created on screen points at the action that creates it", () => {
  for (const id of EMPTY_IDS) {
    const { text } = emptyOf(id)
    assert.ok(ACTIONS.some((verb) => text.includes(verb)), `${id} must point at an action, got: ${text}`)
    assert.ok(text.includes("对话"), `${id} must point at the on-screen place the action happens, got: ${text}`)
  }
})

test("an empty state stays one line and one sentence", () => {
  for (const id of EMPTY_IDS) {
    const { text } = emptyOf(id)
    assert.equal(text.includes("\n"), false, `${id} must stay one line, got: ${text}`)
    assert.ok(charCount(text) <= ONE_LINE_MAX, `${id} is ${charCount(text)} characters, an empty state is one short line: ${text}`)
    assert.equal(/[。！？；]/u.test(bodyOf(text)), false, `${id} grew a second sentence: ${text}`)
  }
  const settingsText = settingsEmpty()
  assert.equal(settingsText.includes("\n"), false, "the settings empty answer stays one line")
  assert.equal(/[。！？；]/u.test(bodyOf(settingsText)), false, `the settings empty answer grew a second sentence: ${settingsText}`)
})

test("an empty list keeps the empty class and never wears the failure class", () => {
  for (const id of EMPTY_IDS) {
    const { className } = emptyOf(id)
    assert.equal(className, "panel-empty", `${id} must stay on the class that means 'nothing here yet'`)
    assert.equal(className.includes("is-fail"), false, `${id} is not a failure`)
  }
  assert.match(settings, /el\("p", "panel-empty", /, "the settings empty answer keeps the empty class")
})
