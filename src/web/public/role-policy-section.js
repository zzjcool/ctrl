import { el } from "./web-utils.js"
import { machineOptionLabel, normalizePolicy, payloadPolicy, effectSummary } from "./roles-policy.js"
import { isRemoteMachine, parseTagInput } from "./machine-common.js"

const TOOL_TEXT = {
  read: "read 读取",
  grep: "grep 搜索",
  find: "find 找文件",
  ls: "ls 列目录",
  write: "write 写文件",
  edit: "edit 编辑",
  bash: "bash 执行命令",
  codemode: "codemode 脚本",
}

const APPROVAL_TEXT = {
  allow: "allow 允许",
  deny: "deny 拒绝",
  ask: "ask（P2，只读，暂不可用）",
}

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function tagsToText(tags) {
  return Array.isArray(tags) ? tags.join(", ") : ""
}

function parseTags(value) {
  return parseTagInput(value)
}

function rawJson(policy) {
  return JSON.stringify(payloadPolicy(policy), null, 2)
}

function policyWorkdirText(state) {
  const workdir = typeof state.form.workdir === "string" ? state.form.workdir.trim() : ""
  return workdir === "" ? "工作目录：未设置（默认使用机器目录）" : `工作目录：${workdir}`
}

function updateDerived(state) {
  const refs = state.refs.policy
  if (!refs) return
  if (refs.summary) refs.summary.textContent = effectSummary(state.policy, state.machines)
  if (refs.raw) refs.raw.textContent = rawJson(state.policy)
  if (refs.workdir) refs.workdir.textContent = policyWorkdirText(state)
}

function modeSelect(state, rerender) {
  const select = el("select", "role-policy-input role-policy-select role-policy-mode")
  select.setAttribute("aria-label", "工作机器模式")
  const options = [
    ["local-only", "仅本机（默认）"],
    ["selected", "固定机器"],
    ["tagged", "按标签"],
    ["any", "任意远程机器"],
  ]
  for (const [value, label] of options) {
    const option = el("option", null, label)
    option.value = value
    select.append(option)
  }
  select.value = state.policy.machines.mode
  state.refs.policy = state.refs.policy || {}
  state.refs.policy.modeSelect = select
  select.addEventListener("change", () => {
    const mode = select.value
    const machines = state.policy.machines
    machines.mode = mode
    if (mode === "local-only") {
      machines.ids = []
      machines.tags = []
      machines.default = "local"
    } else {
      if (machines.default === "local" || machines.default === "") machines.default = ""
      if (mode === "selected" && machines.ids.length > 0 && machines.default === "") machines.default = machines.ids[0]
    }
    state.legacyPolicy = false
    rerender()
  })
  return select
}

function fieldShell(labelText, control, hint) {
  const field = el("label", "role-policy-field")
  const label = el("span", "role-policy-label", labelText)
  field.append(label, control)
  if (hint) field.append(el("span", "role-policy-hint", hint))
  return field
}

function machineChecks(state, rerender) {
  const wrap = el("div", "role-policy-machines")
  const remote = state.machines.filter((machine) => isRemoteMachine(machine))
  if (state.machinesError !== "") {
    wrap.append(el("p", "panel-note is-fail role-policy-error", `机器列表加载失败：${state.machinesError}`))
    return wrap
  }
  if (remote.length === 0) {
    wrap.append(el("p", "panel-note role-policy-empty", "还没有远端机器，可先到机器页添加。"))
    return wrap
  }
  const selected = new Set(state.policy.machines.ids)
  for (const machine of remote) {
    const label = el("label", "role-policy-check")
    const input = el("input", "role-machine-check role-choice-input")
    input.type = "checkbox"
    input.value = machine.id
    input.checked = selected.has(machine.id)
    input.setAttribute("aria-label", `允许机器 ${machine.name}`)
    state.refs.policy = state.refs.policy || {}
    state.refs.policy.machineChecks = state.refs.policy.machineChecks || {}
    state.refs.policy.machineChecks[machine.id] = input
    input.addEventListener("change", () => {
      const next = new Set(state.policy.machines.ids)
      if (input.checked) next.add(machine.id)
      else next.delete(machine.id)
      state.policy.machines.ids = [...next]
      if (input.checked && state.policy.machines.default === "") state.policy.machines.default = machine.id
      if (!next.has(state.policy.machines.default) && state.policy.machines.default !== "local") {
        state.policy.machines.default = next.size > 0 ? [...next][0] : "local"
      }
      state.legacyPolicy = false
      rerender()
    })
    const text = el("span", "role-policy-check-text")
    text.append(el("span", "role-policy-check-name", machineOptionLabel(machine)))
    const status = el("span", "role-policy-check-meta", `${machine.state || "unknown"}${machine.defaultRoot ? ` · ${machine.defaultRoot}` : ""}`)
    text.append(status)
    label.append(input, text)
    wrap.append(label)
  }
  return wrap
}

function defaultSelect(state, rerender) {
  const select = el("select", "role-policy-input role-policy-select role-machine-default")
  select.setAttribute("aria-label", "默认机器")
  const local = el("option", null, "本机")
  local.value = "local"
  select.append(local)
  const none = el("option", null, "未指定")
  none.value = ""
  if (state.policy.machines.default === "") select.append(none)
  let pool = state.machines.filter((machine) => isRemoteMachine(machine))
  if (state.policy.machines.mode === "selected") {
    pool = pool.filter((machine) => state.policy.machines.ids.includes(machine.id))
  }
  if (state.policy.machines.mode === "tagged") {
    const tags = state.policy.machines.tags
    pool = pool.filter((machine) => machine.tags.some((tag) => tags.includes(tag)))
  }
  let found = false
  for (const machine of pool) {
    const option = el("option", null, machineOptionLabel(machine))
    option.value = machine.id
    if (machine.id === state.policy.machines.default) {
      option.selected = true
      found = true
    }
    select.append(option)
  }
  if (!found && state.policy.machines.default !== "" && state.policy.machines.default !== "local") {
    const missing = el("option", null, `未知机器 ${state.policy.machines.default}`)
    missing.value = state.policy.machines.default
    missing.selected = true
    select.append(missing)
  }
  select.value = state.policy.machines.default === "" ? "" : state.policy.machines.default
  if (state.policy.machines.default === "local") select.value = "local"
  select.disabled = state.policy.machines.mode === "local-only"
  state.refs.policy = state.refs.policy || {}
  state.refs.policy.defaultSelect = select
  select.addEventListener("change", () => {
    state.policy.machines.default = select.value
    state.legacyPolicy = false
    updateDerived(state)
  })
  return select
}

function tagsInput(state) {
  const input = el("input", "role-policy-input role-policy-tags-input")
  input.type = "text"
  input.value = tagsToText(state.policy.machines.tags)
  input.placeholder = "dev, staging"
  input.autocomplete = "off"
  input.spellcheck = false
  input.setAttribute("aria-label", "机器标签")
  input.addEventListener("input", () => {
    state.policy.machines.tags = parseTags(input.value)
    state.legacyPolicy = false
    updateDerived(state)
  })
  state.refs.policy = state.refs.policy || {}
  state.refs.policy.tags = input
  return input
}

function modeDetail(state, rerender) {
  const mode = state.policy.machines.mode
  const wrap = el("div", "role-policy-mode-detail")
  if (mode === "local-only") {
    wrap.append(el("p", "role-policy-hint", "远程机器与远程工具保持关闭；本机工作区照常使用。"))
    return wrap
  }
  if (mode === "selected") {
    wrap.append(el("span", "role-policy-label", "允许的固定机器"), machineChecks(state, rerender))
  }
  if (mode === "tagged") {
    wrap.append(fieldShell("命中标签（逗号分隔）", tagsInput(state), "机器标签命中任意一个即可被这个角色使用。"))
  }
  wrap.append(fieldShell("默认机器", defaultSelect(state, rerender), "留空时由 Focus 明确指定机器；显式选择 remote focus 才离开本机。"))
  return wrap
}

function rawDetails(state, pre) {
  const details = el("details", "role-policy-raw")
  details.append(el("summary", "role-policy-raw-summary", "策略 JSON"))
  pre.textContent = rawJson(state.policy)
  details.append(pre)
  return details
}

function createMachinePolicySection(state, rerender) {
  state.refs.policy = {}
  const section = el("section", "role-policy-section")
  section.dataset.roleSection = "machines"
  section.setAttribute("aria-label", "工作机器")
  section.append(el("h3", "role-policy-title", "工作机器"))
  if (state.legacyPolicy) {
    section.append(el("p", "role-policy-legacy", "仅本机（默认）"))
  }
  const head = el("div", "role-policy-row")
  head.append(modeSelect(state, rerender))
  section.append(head, modeDetail(state, rerender))
  const workdir = el("p", "role-policy-workdir", policyWorkdirText(state))
  const summary = el("p", "role-policy-summary", effectSummary(state.policy, state.machines))
  const raw = el("pre", "role-policy-json")
  const details = rawDetails(state, raw)
  section.append(workdir, summary, details)
  state.refs.policy.workdir = workdir
  state.refs.policy.summary = summary
  state.refs.policy.raw = raw
  return section
}

function toolCheckbox(state, key) {
  const label = el("label", "role-tool-option")
  const input = el("input", "role-tool-check role-choice-input")
  input.type = "checkbox"
  input.dataset.tool = key
  input.checked = state.policy.tools[key] === true
  state.refs.policy = state.refs.policy || {}
  state.refs.policy.toolChecks = state.refs.policy.toolChecks || {}
  state.refs.policy.toolChecks[key] = input
  input.addEventListener("change", () => {
    state.policy.tools[key] = input.checked
    state.legacyPolicy = false
    updateDerived(state)
  })
  const text = el("span", "role-tool-label", TOOL_TEXT[key] || key)
  label.append(input, text)
  return label
}

function approvalSelect(state, key, labelText) {
  const select = el("select", "role-policy-input role-policy-select role-tool-approval")
  select.dataset.approval = key
  select.setAttribute("aria-label", labelText)
  const current = state.policy.approval[key]
  for (const value of ["allow", "deny"]) {
    const option = el("option", null, APPROVAL_TEXT[value])
    option.value = value
    select.append(option)
  }
  const ask = el("option", null, APPROVAL_TEXT.ask)
  ask.value = "ask"
  ask.disabled = true
  select.append(ask)
  select.value = current
  select.addEventListener("change", () => {
    state.policy.approval[key] = select.value === "allow" ? "allow" : "deny"
    state.legacyPolicy = false
    updateDerived(state)
  })
  return select
}

function limitInput(state, key, min, max, labelText) {
  const input = el("input", "role-policy-input role-limit-input")
  input.type = "number"
  input.min = String(min)
  input.max = String(max)
  input.step = "1"
  input.dataset.limit = key
  input.value = String(state.policy.limits[key])
  input.setAttribute("aria-label", labelText)
  input.addEventListener("input", () => {
    const parsed = Number.parseInt(input.value, 10)
    state.policy.limits[key] = Number.isInteger(parsed) ? parsed : Number.NaN
    state.legacyPolicy = false
    updateDerived(state)
  })
  state.refs.policy = state.refs.policy || {}
  state.refs.policy[key] = input
  return input
}

function createToolPolicySection(state, rerender) {
  const section = el("section", "role-policy-section")
  section.dataset.roleSection = "tools"
  section.setAttribute("aria-label", "工具与权限")
  section.append(el("h3", "role-policy-title", "工具与权限"))
  const tools = el("div", "role-tool-grid")
  for (const key of ["read", "grep", "find", "ls", "write", "edit", "bash", "codemode"]) {
    tools.append(toolCheckbox(state, key))
  }
  section.append(tools)
  const approvals = el("div", "role-policy-mode-detail")
  approvals.append(fieldShell("远程 bash 审批", approvalSelect(state, "remoteBash", "远程 bash 审批")))
  approvals.append(fieldShell("远程写文件审批", approvalSelect(state, "remoteWrite", "远程写文件审批")))
  approvals.append(el("p", "role-policy-note", "P2：ask 逐命令审批暂不可用（只读）；P1 仅支持 allow / deny，选择 ask 会被保存校验拒绝。"))
  approvals.append(fieldShell("bash 超时（秒，1–600）", limitInput(state, "bashTimeoutSec", 1, 600, "bash 超时秒数")))
  approvals.append(fieldShell("最大并发（1–16）", limitInput(state, "maxConcurrent", 1, 16, "最大并发数")))
  section.append(approvals)
  const denied = el("p", "role-policy-denied", "machine_manage：禁止（机器管理始终 deny）")
  section.append(denied)
  const summary = state.refs.policy && state.refs.policy.summary ? state.refs.policy.summary : null
  const raw = state.refs.policy && state.refs.policy.raw ? state.refs.policy.raw : null
  if (summary && raw) {
    summary.textContent = effectSummary(state.policy, state.machines)
    raw.textContent = rawJson(state.policy)
  }
  return section
}

function buildPolicySections(state, rerender) {
  return [createMachinePolicySection(state, rerender), createToolPolicySection(state, rerender)]
}

function syncPolicyInputs(state) {
  const refs = state.refs.policy
  if (!refs) return
  if (refs.tags) state.policy.machines.tags = parseTags(refs.tags.value)
  if (refs.modeSelect && typeof refs.modeSelect.value === "string") state.policy.machines.mode = refs.modeSelect.value || state.policy.machines.mode
  if (refs.machineChecks) {
    const ids = []
    for (const [id, input] of Object.entries(refs.machineChecks)) if (input && input.checked === true) ids.push(id)
    if (state.policy.machines.mode === "selected") state.policy.machines.ids = ids
  }
  if (refs.defaultSelect && typeof refs.defaultSelect.value === "string") state.policy.machines.default = refs.defaultSelect.value
  if (refs.toolChecks) {
    for (const [key, input] of Object.entries(refs.toolChecks)) if (input) state.policy.tools[key] = input.checked === true
  }
  for (const key of ["bashTimeoutSec", "maxConcurrent"]) {
    const input = refs[key]
    if (!input) continue
    const parsed = Number.parseInt(input.value, 10)
    state.policy.limits[key] = Number.isInteger(parsed) ? parsed : Number.NaN
  }
}

function normalizeStatePolicy(state) {
  state.policy = normalizePolicy(state.policy)
  return state.policy
}

export { buildPolicySections, updateDerived, syncPolicyInputs, normalizeStatePolicy, rawJson }
