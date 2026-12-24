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

test("settings rows carry the compact meta line and open their description inline on demand", () => {
  paint(fixture())
  const body = node("settings-body")
  assert.equal(body.querySelectorAll(".setting-meta").length, 4, "each row carries its key and default meta line")
  assert.equal(body.querySelectorAll(".setting-head").length, 0, "the old heading class is gone")
  assert.equal(body.querySelectorAll(".setting-notes-wrap").length, 0, "no floating tooltip layer survives")
  for (const row of rows()) {
    const actions = row.querySelector(".setting-actions") as FakeElement
    assert.ok(actions, "each row keeps its action band")
    assert.deepEqual(childClasses(actions), ["row-feedback", "btn-setting-save", "btn-setting-reset"], "the action band carries its status line and two controls")
  }

  const row = rowFor("observeMaxWorktrees")
  const line = row.querySelector(".setting-label-line") as FakeElement
  const label = row.querySelector(".setting-label") as FakeElement
  const more = row.querySelector(".setting-more") as FakeElement
  const desc = row.querySelector(".setting-desc") as FakeElement
  const meta = row.querySelector(".setting-meta") as FakeElement
  const input = row.querySelector(".setting-input") as FakeElement
  assert.deepEqual(childClasses(line), ["setting-label", "setting-tag is-changed", "setting-help setting-more"], "the changed chip rides the label line next to the help icon")
  assert.equal(flatText(line.children[1] as FakeElement), "已改", "已改 stays visible beside the label")
  assert.equal(label.tagName, "BUTTON", "the field name is a keyboard focusable button")
  assert.equal(label.type, "button")
  assert.equal(label.getAttribute("aria-controls"), desc.getAttribute("id"), "the field name controls the inline description")
  assert.equal(label.getAttribute("aria-describedby"), desc.getAttribute("id"), "the field name describes the inline description")
  assert.equal(label.getAttribute("aria-expanded"), "false")
  assert.equal(more.getAttribute("aria-label"), "说明：滞留 worktree 上限", "说明 names the field it belongs to")
  assert.equal(more.getAttribute("aria-controls"), desc.getAttribute("id"), "说明 controls the same inline description")
  assert.equal(more.getAttribute("aria-expanded"), "false")
  assert.equal(desc.hidden, true, "the description starts shut")
  assert.equal((row.querySelector(".setting-error") as FakeElement).hidden, true, "the row error starts shut")
  assert.equal(flatText(meta.querySelector(".setting-key") as FakeElement), "observeMaxWorktrees", "the meta line carries the setting key")
  assert.match(flatText(meta), /0 – 999 个/, "the meta line carries the range with its unit")
  assert.match(flatText(meta), /默认 10/, "the meta line carries the default")
  assert.match(flatText(desc), /观测页「滞留 worktree」告警/, "the inline description carries the note")
  assert.equal(input.placeholder, "0 – 999 个 · 默认 10", "the empty input placeholder carries range and default")
  assert.equal(input.value, "32", "the filled input keeps its value")
  assert.equal((row.querySelector(".btn-setting-reset") as FakeElement).hidden, false, "恢复默认 stays offered")
  assert.equal((row.querySelector(".setting-actions") as FakeElement).hidden, false, "the action band stays visible")

  input.value = ""
  fire(input, "input")
  assert.equal(input.placeholder, "0 – 999 个 · 默认 10", "clearing the field exposes the same placeholder")
  assert.equal((row.querySelector(".btn-setting-save") as FakeElement).hidden, false, "a draft offers 保存")
  assert.equal((row.querySelector(".setting-actions") as FakeElement).hidden, false)

  const stringRow = rowFor("modelsUri")
  const stringInput = stringRow.querySelector(".setting-input") as FakeElement
  assert.equal(stringInput.placeholder, "默认 空", "a string without range still has a placeholder default")
  assert.equal(stringInput.value, "")
  assert.equal((stringRow.querySelector(".setting-actions") as FakeElement).hidden, true, "a clean string row closes its action band")
  assert.match(flatText(stringRow.querySelector(".setting-meta") as FakeElement), /默认 空/)

  const restartRow = rowFor("focusMaxConcurrent")
  const restartLine = restartRow.querySelector(".setting-label-line") as FakeElement
  assert.deepEqual(childClasses(restartLine), ["setting-label", "setting-tag is-changed", "setting-tag is-warn", "setting-help setting-more"], "a restart warning stays visible beside the label")
  assert.equal((restartLine.children[1] as FakeElement).hidden, true, "the changed marker stays hidden on a clean row")
  assert.equal(flatText(restartLine.children[2] as FakeElement), "需重启")
  assert.equal((restartRow.querySelector(".setting-desc") as FakeElement).hidden, true)
  assert.match(flatText(restartRow.querySelector(".setting-meta") as FakeElement), /默认 10/)
  assert.match((restartRow.querySelector(".setting-input") as FakeElement).placeholder, /^0 – 999 个 · 默认 10$/)
  assert.equal((restartRow.querySelector(".setting-actions") as FakeElement).hidden, true, "a clean default row hides its empty band")

  const enumRow = rowFor("turnModel")
  assert.equal((enumRow.querySelector(".setting-input") as FakeElement).tagName, "SELECT", "enum keeps its select control")
  assert.match(flatText(enumRow.querySelector(".setting-meta") as FakeElement), /默认 inherit/)
})

test("clicking the label or help icon toggles one inline description at a time and Escape closes it", () => {
  paint(fixture())
  const body = node("settings-body")
  const row = rowFor("observeMaxWorktrees")
  const label = row.querySelector(".setting-label") as FakeElement
  const more = row.querySelector(".setting-more") as FakeElement
  const desc = row.querySelector(".setting-desc") as FakeElement
  assert.equal(desc.hidden, true)

  fire(label, "click")
  assert.equal(desc.hidden, false, "clicking the label opens the description")
  assert.equal(label.getAttribute("aria-expanded"), "true")
  assert.equal(more.getAttribute("aria-expanded"), "true")
  fire(label, "click")
  assert.equal(desc.hidden, true, "clicking it again closes the description")
  assert.equal(label.getAttribute("aria-expanded"), "false")

  fire(more, "click")
  assert.equal(desc.hidden, false, "clicking 说明 opens the same description")
  fire(body, "keydown", { key: "Escape", stopPropagation: () => {} })
  assert.equal(desc.hidden, true, "Escape closes the description")
  assert.equal(label.getAttribute("aria-expanded"), "false")

  const other = rowFor("modelsUri")
  const otherDesc = other.querySelector(".setting-desc") as FakeElement
  fire(label, "click")
  assert.equal(desc.hidden, false)
  fire(other.querySelector(".setting-label") as FakeElement, "click")
  assert.equal(desc.hidden, true, "opening another row closes the first description")
  assert.equal(otherDesc.hidden, false)
  fire(body, "pointerdown", { target: body })
  assert.equal(otherDesc.hidden, true, "a press outside closes the open description")
})

test("editing and changed state keep the action band and label marker in step", () => {
  paint(fixture())
  const row = rowFor("focusMaxConcurrent")
  const input = row.querySelector(".setting-input") as FakeElement
  const save = row.querySelector(".btn-setting-save") as FakeElement
  const reset = row.querySelector(".btn-setting-reset") as FakeElement
  const actions = row.querySelector(".setting-actions") as FakeElement
  const changedTag = row.querySelector(".setting-tag") as FakeElement
  assert.equal(save.hidden, true)
  assert.equal(reset.hidden, true)
  assert.equal(actions.hidden, true)
  assert.equal(changedTag.hidden, true)

  input.value = "11"
  fire(input, "input")
  assert.equal(save.hidden, false, "a dirty int offers 保存")
  assert.equal(reset.hidden, false, "an off-default draft offers 恢复默认")
  assert.equal(actions.hidden, false, "the action band opens for the actions")
  assert.equal(changedTag.hidden, false, "a draft marks the row as changed")

  input.value = "10"
  fire(input, "input")
  assert.equal(save.hidden, true, "returning to the stored value hides 保存")
  assert.equal(reset.hidden, true)
  assert.equal(actions.hidden, true, "a clean row folds the band away again")
  assert.equal(changedTag.hidden, true)

  const changed = rowFor("observeMaxWorktrees")
  assert.equal(flatText(changed.querySelector(".setting-tag") as FakeElement), "已改")
  assert.equal((changed.querySelector(".btn-setting-reset") as FakeElement).hidden, false, "恢复默认 stays available for a changed value")
  assert.equal((changed.querySelector(".setting-tag") as FakeElement).hidden, false)
})
