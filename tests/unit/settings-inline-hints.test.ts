import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
const settings = await moduleOf("settings.js")
const state = store.state as Record<string, any>

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function fire(target: FakeElement, type: string, extra: Record<string, unknown> = {}): void {
  const handlers = (target.handlers.get(type) ?? []) as Array<(event: unknown) => void>
  for (const handler of [...handlers]) handler({ type, target, ...extra })
}

function base(key: string, overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    key,
    group: "tuning",
    block: "observe",
    tier: "basic",
    kind: "int",
    value: 10,
    fallback: 10,
    label: key,
    notes: `${key} 的说明`,
    overridden: false,
    restartRequired: false,
    valueUnknown: false,
    ...overrides,
  }
}

function fixture(): Array<Record<string, unknown>> {
  return [
    base("observeMaxWorktrees", {
      min: 0,
      max: 999,
      unit: "个",
      value: 32,
      fallback: 10,
      label: "滞留 worktree 上限",
      notes: "观测页「滞留 worktree」告警和每日健康体检共用的上限，默认 10 个。",
      overridden: true,
    }),
    base("modelsUri", {
      block: "model",
      kind: "string",
      value: "",
      fallback: "",
      label: "模型列表地址",
      notes: "模型列表从哪里拉，默认留空。",
    }),
    base("focusMaxConcurrent", {
      block: "jobs",
      min: 0,
      max: 999,
      unit: "个",
      label: "同时在跑的 Focus 上限",
      notes: "",
      restartRequired: true,
    }),
    base("turnModel", {
      block: "model",
      kind: "enum",
      options: ["inherit", "workbuddy/deepseek-v4.1-flash"],
      value: "inherit",
      fallback: "inherit",
      label: "对话模型",
      notes: "每轮对话用哪个 model。",
    }),
  ]
}

function paint(rows: Array<Record<string, unknown>>): void {
  state.settings = rows
  state.settingsLoaded = true
  state.settingsError = ""
  state.settingsClamped = []
  state.settingsAdvanced = false
  state.settingsFolded = []
  state.settingsDrafts = {}
  state.settingsNotesOpen = {}
  settings.renderSettings()
}

function rows(): FakeElement[] {
  return node("settings-body").querySelectorAll(".setting-row") as FakeElement[]
}

function rowFor(key: string): FakeElement {
  const found = rows().find((row) => row.dataset.key === key)
  assert.ok(found, `missing setting row ${key}`)
  return found as FakeElement
}

function childClasses(target: FakeElement): string[] {
  return (target.children as FakeElement[]).map((child) => child.className)
}

test("settings rows drop the standalone hint line and keep range, default and status in the tooltip and placeholder", () => {
  paint(fixture())
  const body = node("settings-body")
  assert.equal(body.querySelectorAll(".setting-meta").length, 0, "no row carries the old standalone meta line")
  for (const row of rows()) {
    const bar = row.querySelector(".setting-bar") as FakeElement
    assert.ok(bar, "each row keeps its action band")
    assert.equal(bar.querySelectorAll(".setting-meta").length, 0, "the action band no longer holds the hint line")
    assert.deepEqual(childClasses(bar), ["btn-setting-save", "btn-setting-reset"], "the action band carries only its two controls")
  }

  const row = rowFor("observeMaxWorktrees")
  const head = row.querySelector(".setting-head") as FakeElement
  const label = row.querySelector(".setting-label") as FakeElement
  const more = row.querySelector(".setting-more") as FakeElement
  const wrap = row.querySelector(".setting-notes-wrap") as FakeElement
  const meta = row.querySelector(".setting-notes-meta") as FakeElement
  const input = row.querySelector(".setting-input") as FakeElement
  assert.deepEqual(childClasses(head), ["setting-label", "setting-badge", "setting-more"], "the changed chip rides the label line")
  assert.equal(flatText(head.children[1] as FakeElement), "已改", "已改 stays visible beside the label")
  assert.equal(label.tagName, "BUTTON", "the field name is a keyboard focusable button")
  assert.equal(label.type, "button")
  assert.equal(label.getAttribute("aria-describedby"), wrap.getAttribute("id"), "the field name describes the tooltip")
  assert.equal(label.getAttribute("aria-expanded"), "false")
  assert.equal(more.getAttribute("aria-describedby"), wrap.getAttribute("id"), "说明 describes the same tooltip")
  assert.equal(more.getAttribute("aria-label"), "说明")
  assert.equal(wrap.getAttribute("role"), "tooltip")
  assert.equal(wrap.hidden, true, "the tooltip starts shut")
  assert.deepEqual(childClasses(meta), ["setting-bounds", "setting-default", "setting-badge"], "the summary keeps one fixed order")
  assert.equal(flatText(meta.children[0] as FakeElement), "0 – 999 个", "the range carries its unit")
  assert.match(flatText(meta.children[1] as FakeElement), /默认 10/)
  assert.equal(flatText(meta.children[2] as FakeElement), "已改")
  assert.match(flatText(wrap), /观测页「滞留 worktree」告警/, "the original description stays in the same tooltip")
  assert.equal(input.placeholder, "0 – 999 个 · 默认 10", "the empty input placeholder carries range and default")
  assert.equal(input.value, "32", "the filled input keeps its value")
  assert.equal((row.querySelector(".btn-setting-reset") as FakeElement).hidden, false, "恢复默认 stays offered")
  assert.equal((row.querySelector(".setting-bar") as FakeElement).hidden, false, "the action band stays visible")

  input.value = ""
  fire(input, "input")
  assert.equal(input.placeholder, "0 – 999 个 · 默认 10", "clearing the field exposes the same placeholder")
  assert.equal((row.querySelector(".btn-setting-save") as FakeElement).hidden, false, "a draft offers 保存")
  assert.equal((row.querySelector(".setting-bar") as FakeElement).hidden, false)

  const stringRow = rowFor("modelsUri")
  const stringInput = stringRow.querySelector(".setting-input") as FakeElement
  assert.equal(stringInput.placeholder, "默认 空", "a string without range still has a placeholder default")
  assert.equal(stringInput.value, "")
  assert.equal((stringRow.querySelector(".setting-bar") as FakeElement).hidden, true, "a clean string row closes its action band")
  assert.match(flatText(stringRow.querySelector(".setting-notes-wrap") as FakeElement), /默认 空/)

  const restartRow = rowFor("focusMaxConcurrent")
  const restartHead = restartRow.querySelector(".setting-head") as FakeElement
  assert.deepEqual(childClasses(restartHead), ["setting-label", "setting-badge is-warn", "setting-more"], "a restart warning stays visible beside the label")
  assert.equal(flatText(restartHead.children[1] as FakeElement), "需重启")
  assert.match(flatText(restartRow.querySelector(".setting-notes-wrap") as FakeElement), /需重启/)
  assert.match((restartRow.querySelector(".setting-input") as FakeElement).placeholder, /^0 – 999 个 · 默认 10$/)
  assert.equal((restartRow.querySelector(".setting-bar") as FakeElement).hidden, true, "a clean default row hides its empty band")

  const enumRow = rowFor("turnModel")
  assert.equal((enumRow.querySelector(".setting-input") as FakeElement).tagName, "SELECT", "enum keeps its select control")
  assert.match(flatText(enumRow.querySelector(".setting-notes-wrap") as FakeElement), /默认 inherit/)
})

test("hover, focus, keyboard and touch control the merged tooltip without losing single-open state", () => {
  paint(fixture())
  const body = node("settings-body")
  const row = rowFor("observeMaxWorktrees")
  const label = row.querySelector(".setting-label") as FakeElement
  const more = row.querySelector(".setting-more") as FakeElement
  const wrap = row.querySelector(".setting-notes-wrap") as FakeElement
  assert.equal(wrap.hidden, true)

  fire(label, "pointerenter", { pointerType: "mouse" })
  assert.equal(wrap.hidden, false, "hovering the field name opens the tooltip")
  assert.equal(label.getAttribute("aria-expanded"), "true")
  assert.equal(more.getAttribute("aria-expanded"), "true")
  fire(label, "pointerleave", { pointerType: "mouse" })
  assert.equal(wrap.hidden, true, "leaving the field name closes it")

  fire(more, "pointerenter", { pointerType: "mouse" })
  assert.equal(wrap.hidden, false, "hovering 说明 opens the same tooltip")
  fire(more, "pointerleave", { pointerType: "mouse" })
  assert.equal(wrap.hidden, true)

  fire(label, "focus")
  assert.equal(wrap.hidden, false, "keyboard focus opens the tooltip")
  fire(label, "blur")
  assert.equal(wrap.hidden, true, "blur closes it")

  fire(more, "focus")
  assert.equal(wrap.hidden, false)
  fire(body, "keydown", { key: "Escape", stopPropagation: () => {} })
  assert.equal(wrap.hidden, true, "Escape closes the tooltip")

  fire(label, "pointerenter", { pointerType: "touch" })
  assert.equal(wrap.hidden, true, "touch does not depend on hover")
  fire(label, "pointerdown")
  fire(label, "focus")
  fire(label, "click")
  assert.equal(wrap.hidden, false, "a tap opens the tooltip")
  assert.equal(label.getAttribute("aria-expanded"), "true")
  fire(label, "click")
  assert.equal(wrap.hidden, true, "a second tap closes it")
  assert.equal(label.getAttribute("aria-expanded"), "false")

  const other = rowFor("modelsUri")
  const otherWrap = other.querySelector(".setting-notes-wrap") as FakeElement
  fire(label, "pointerdown")
  fire(label, "focus")
  fire(label, "click")
  assert.equal(wrap.hidden, false)
  fire(other.querySelector(".setting-label") as FakeElement, "pointerdown")
  fire(other.querySelector(".setting-label") as FakeElement, "focus")
  fire(other.querySelector(".setting-label") as FakeElement, "click")
  assert.equal(wrap.hidden, true, "opening another row closes the first tooltip")
  assert.equal(otherWrap.hidden, false)
  fire(body, "pointerdown", { target: body })
  assert.equal(otherWrap.hidden, true, "a press outside closes the open tooltip")
})

test("editing and changed state keep the action band and label marker in step", () => {
  paint(fixture())
  const row = rowFor("focusMaxConcurrent")
  const input = row.querySelector(".setting-input") as FakeElement
  const save = row.querySelector(".btn-setting-save") as FakeElement
  const reset = row.querySelector(".btn-setting-reset") as FakeElement
  const bar = row.querySelector(".setting-bar") as FakeElement
  assert.equal(save.hidden, true)
  assert.equal(reset.hidden, true)
  assert.equal(bar.hidden, true)

  input.value = "11"
  fire(input, "input")
  assert.equal(save.hidden, false, "a dirty int offers 保存")
  assert.equal(reset.hidden, false, "an off-default draft offers 恢复默认")
  assert.equal(bar.hidden, false, "the action band opens for the actions")

  input.value = "10"
  fire(input, "input")
  assert.equal(save.hidden, true, "returning to the stored value hides 保存")
  assert.equal(reset.hidden, true)
  assert.equal(bar.hidden, true, "a clean row folds the band away again")

  const changed = rowFor("observeMaxWorktrees")
  assert.equal(flatText((changed.querySelector(".setting-head") as FakeElement).children[1] as FakeElement), "已改")
  assert.equal((changed.querySelector(".btn-setting-reset") as FakeElement).hidden, false, "恢复默认 stays available for a changed value")
})
