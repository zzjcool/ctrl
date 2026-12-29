import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { isElement, loadApp, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const icons = (await import(new URL("../../src/web/public/icons.js", import.meta.url).href)) as Record<string, any>
const focusTag = (await import(new URL("../../src/web/public/focus-tag.js", import.meta.url).href)) as Record<string, any>
const focusCard = (await import(new URL("../../src/web/public/focus-card.js", import.meta.url).href)) as Record<string, any>
const focusMachine = (await import(new URL("../../src/web/public/focus-machine.js", import.meta.url).href)) as Record<string, any>
const i18n = (await import(new URL("../../src/web/public/i18n.js", import.meta.url).href)) as Record<string, any>

const doc = (globalThis as unknown as { document: any }).document
const questionCss = readFileSync(path.join(repoRoot, "src/web/public/focus-question.css"), "utf8")
const statsCss = readFileSync(path.join(repoRoot, "src/web/public/focus-stats.css"), "utf8")

function childrenOf(node: FakeElement): FakeElement[] {
  return (node.children as unknown[]).filter(isElement)
}

function tagOf(tags: FakeElement, kind: string): FakeElement {
  const found = childrenOf(tags).find((child) => child.dataset.tagKind === kind)
  assert.ok(found, `missing ${kind} tag`)
  return found
}

function iconOf(node: FakeElement): FakeElement {
  const found = childrenOf(node).find((child) => child.className.split(" ").includes("focus-tag-icon"))
  assert.ok(found, `missing icon in ${node.className}`)
  return found
}

function sampleItem(): Record<string, unknown> {
  return {
    id: "foc-tag",
    title: "标签图标",
    text: "摘要",
    state: "doing",
    roleId: "ctrl-expert",
    roleName: "CTRL 专家",
    triggerId: "skill",
    triggerName: "巡检",
    machineId: "gpu",
    machineName: "GPU",
    cwd: "/root",
    updatedAt: "2026-12-15T07:10:24.638Z",
  }
}

test("tag icons are inline currentColor SVGs with no external assets", () => {
  for (const name of ["roles", "machine", "folder", "trigger", "play", "pause", "circle", "ban", "clock", "eye", "state-check", "state-x"]) {
    const svg = icons.iconSvgMarkup(name)
    assert.match(svg, /^<svg viewBox="0 0 24 24" width="18" height="18" fill="none"/u, name)
    assert.match(svg, /stroke="currentColor"/u, name)
    assert.match(svg, /stroke-width="1.5"/u, name)
  }

  assert.equal(icons.iconSvgMarkup("missing"), "")
  assert.match(icons.iconMarkup("folder", "extra"), /aria-hidden="true"/u)
  assert.equal(focusTag.focusStateIconName("doing"), "play")
  assert.equal(focusTag.focusStateIconName("queued"), "clock")
  assert.equal(focusTag.focusStateIconName("blocked"), "pause")
  assert.equal(focusTag.focusStateIconName("review"), "eye")
  assert.equal(focusTag.focusStateIconName("done"), "state-check")
  assert.equal(focusTag.focusStateIconName("failed"), "state-x")
  assert.equal(focusTag.focusStateIconName("unknown"), "circle")
  for (const state of ["open", "queued", "waiting", "doing", "blocked", "review", "done", "dropped", "failed"]) {
    const name = focusTag.focusStateIconName(state)
    assert.match(icons.iconSvgMarkup(name), /stroke="currentColor"/u, `${state} icon keeps currentColor stroke`)
    assert.match(icons.iconSvgMarkup(name), /stroke-width="1.5"/u, `${state} icon keeps 1.5px stroke`)
  }
})

test("focus card tags carry icons, tooltip data and accessible names without native titles", () => {
  i18n.setLocale("zh-CN")
  const tags = focusCard.focusCardChipEl(sampleItem(), "在跑", "doing")
  const role = tagOf(tags, "role")
  const trigger = tagOf(tags, "trigger")
  const machine = tagOf(tags, "machine")
  const cwd = tagOf(tags, "cwd")
  const state = tagOf(tags, "state")
  assert.equal(role.textContent, "CTRL 专家")
  assert.equal(role.dataset.tagValue, "CTRL 专家")
  assert.equal(role.dataset.roleId, "ctrl-expert")
  assert.equal(role.tabIndex, 0)
  assert.equal(role.getAttribute("aria-label"), "角色：CTRL 专家")
  assert.equal(role.title, "")
  assert.equal(trigger.dataset.triggerId, "skill")
  assert.equal(trigger.getAttribute("aria-label"), "触发器：巡检")
  assert.equal(machine.textContent, "GPU")
  assert.equal(machine.dataset.machineId, "gpu")
  assert.equal(machine.getAttribute("aria-label"), "运行机器：GPU")
  assert.equal(machine.title, "")
  assert.equal(cwd.textContent, "/root")
  assert.equal(cwd.dataset.cwd, "/root")
  assert.equal(cwd.getAttribute("aria-label"), "工作目录：/root")
  assert.equal(cwd.title, "")
  assert.equal(state.className, "focus-state is-running")
  assert.equal(state.dataset.tagState, "doing")
  assert.equal(state.dataset.tagValue, "在跑")
  assert.equal(state.getAttribute("aria-label"), "状态：在跑 · 查看实时数据")
  assert.equal(state.getAttribute("role"), "button")
  assert.equal(state.tabIndex, 0)
  for (const node of [role, trigger, machine, cwd, state]) {
    assert.equal(node.dataset.focusTag, undefined)
    assert.match(iconOf(node).innerHTML, /<svg/u)
  }
  const header = focusMachine.focusMachineHeaderNodes(sampleItem())
  assert.equal(header.length, 2)
  assert.equal(header[0].dataset.tagKind, "machine")
  assert.equal(header[1].dataset.tagKind, "cwd")
  assert.equal(iconOf(header[0]).innerHTML, iconOf(machine).innerHTML)
})

test("tag tooltip copy is bilingual and explains each tag kind and state", () => {
  i18n.setLocale("zh-CN")
  const tags = focusCard.focusCardChipEl(sampleItem(), "在跑", "doing")
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(tags, "role")), { title: "角色：CTRL 专家", desc: "负责执行此 Focus 的角色" })
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(tags, "trigger")), { title: "触发器：巡检", desc: "创建此 Focus 的触发器" })
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(tags, "machine")), { title: "运行机器：GPU", desc: "此 Focus 的执行机器" })
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(tags, "cwd")), { title: "工作目录：/root", desc: "Focus 默认执行目录" })
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(tags, "state")), { title: "状态：在跑", desc: "Focus 正在运行" })
  const doingLocal = tagOf(tags, "machine")
  doingLocal.dataset.tagLocal = "1"
  assert.deepEqual(focusTag.focusTagTipCopy(doingLocal), { title: "运行机器：本机", desc: "在 ctrl 所在的本机执行" })
  for (const [state, title, desc] of [
    ["blocked", "状态：等你处理", "Focus 等待你处理"],
    ["review", "状态：待复核", "Focus 等待复核"],
    ["done", "状态：已完成", "Focus 已完成"],
    ["dropped", "状态：已放弃", "Focus 已放弃"],
    ["failed", "状态：已失败", "Focus 已失败"],
    ["open", "状态：待做", "Focus 等待开始"],
    ["queued", "状态：排队中", "Focus 正在排队，等待空闲槽位"],
    ["waiting", "状态：等待中", "Focus 正在等待"],
  ]) {
    const node = doc.createElement("span")
    node.dataset.tagKind = "state"
    node.dataset.tagState = state
    assert.deepEqual(focusTag.focusTagTipCopy(node), { title, desc })
  }
  const unread = doc.createElement("span")
  unread.dataset.tagKind = "state"
  unread.dataset.tagState = "done"
  unread.dataset.tagUnread = "1"
  assert.deepEqual(focusTag.focusTagTipCopy(unread), { title: "状态：刚交付 · 未读", desc: "Focus 已完成并交付，尚未标记已读" })
  assert.equal(focusTag.focusTagTipCopy(doc.createElement("span")), null)
  i18n.setLocale("en-US")
  const enTags = focusCard.focusCardChipEl(sampleItem(), "Running", "doing")
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(enTags, "role")), { title: "Role: CTRL 专家", desc: "The role that runs this Focus" })
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(enTags, "machine")), { title: "Machine: GPU", desc: "The machine this Focus runs on" })
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(enTags, "cwd")), { title: "Working directory: /root", desc: "Default working directory for this Focus" })
  assert.deepEqual(focusTag.focusTagTipCopy(tagOf(enTags, "state")), { title: "Status: Running", desc: "Focus is running" })
  assert.equal(tagOf(enTags, "state").getAttribute("aria-label"), "Status: Running · View Live data")
  i18n.setLocale("zh-CN")
})

test("tag icon and tooltip styles stay on tokens with no gradients", () => {
  assert.match(questionCss, /\.focus-tag-icon\s*\{[^}]*width:\s*var\(--space-4\)/s)
  assert.match(questionCss, /\.focus-tag-icon\s*\{[^}]*height:\s*var\(--space-4\)/s)
  assert.match(questionCss, /\.focus-tag-icon\s*\{[^}]*color:\s*currentColor/s)
  assert.match(questionCss, /\.focus-tag-icon\s*\{[^}]*pointer-events:\s*none/s)
  assert.match(questionCss, /\.focus-tag-icon svg\s*\{[^}]*width:\s*var\(--space-4\)/s)
  assert.match(questionCss, /\.focus-tag-icon svg\s*\{[^}]*height:\s*var\(--space-4\)/s)
  assert.match(questionCss, /\.focus-state\[data-tag-kind\]::before[^{]*\{[^}]*display:\s*none/s)
  assert.match(questionCss, /\[data-tag-kind\]:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/s)
  assert.match(questionCss, /\[data-tag-kind\]:focus-visible\s*\{[^}]*outline-offset:\s*2px/s)
  assert.match(statsCss, /\.focus-tag-tip\s*\{[^}]*position:\s*fixed/s)
  assert.match(statsCss, /\.focus-tag-tip\s*\{[^}]*z-index:\s*55/s)
  assert.match(statsCss, /\.focus-tag-tip\s*\{[^}]*pointer-events:\s*none/s)
  assert.match(statsCss, /\.focus-tag-tip\s*\{[^}]*background:\s*var\(--panel\)/s)
  assert.match(statsCss, /\.focus-tag-tip\s*\{[^}]*border:\s*1px solid var\(--line\)/s)
  assert.match(statsCss, /\.focus-tag-tip\s*\{[^}]*border-radius:\s*var\(--radius-sm\)/s)
  assert.match(statsCss, /\.focus-tag-tip\s*\{[^}]*box-shadow:\s*var\(--shadow-overlay\)/s)
  assert.match(statsCss, /\.focus-tag-tip\s*\{[^}]*max-width:\s*min\(320px, calc\(100vw - 16px\)\)/s)
  assert.match(statsCss, /\.focus-tag-tip\[hidden\]\s*\{\s*display:\s*none;\s*\}/)
  assert.doesNotMatch(questionCss + statsCss, /gradient\(/u)
})
