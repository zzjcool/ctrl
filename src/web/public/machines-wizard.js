import { messageOf, request, toast } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { normalizeMachine, parseTagInput, validRemotePath } from "./machine-common.js"
import { stepTone, stepWord } from "./machines-format.js"
import { el, fill } from "./web-utils.js"

const STEP_LABELS = [
  ["1", "连接"],
  ["2", "测试/主机密钥"],
  ["3", "探测"],
  ["4", "目录"],
]

function blankState() {
  return {
    step: 1,
    form: {
      name: "",
      host: "",
      port: "22",
      username: "",
      authType: "agent",
      authChoice: "",
      privateKey: "",
      tags: "",
      roots: [{ path: "", access: "rw", label: "" }],
      defaultRoot: "",
    },
    machine: null,
    test: null,
    probe: null,
    trust: null,
    busy: "",
    error: "",
    status: "",
    probeFor: "",
    refs: {},
  }
}

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function machinePath(id) {
  return `${MACHINES_API}/${encodeURIComponent(id)}`
}

function authTypeOf(state) {
  return state.form.authType === "agent" ? "agent" : "key"
}

function fieldShell(labelText, control, hint) {
  const field = el("label", "machine-wizard-field")
  field.append(el("span", "machine-wizard-label", labelText), control)
  if (hint) field.append(el("span", "machine-wizard-hint", hint))
  return field
}

function textInput(name, value, placeholder, className, maxLength) {
  const input = el("input", className ? `machines-input ${className}` : "machines-input")
  input.type = "text"
  input.name = name
  input.value = value
  input.placeholder = placeholder
  input.autocomplete = "off"
  input.spellcheck = false
  if (maxLength) input.maxLength = maxLength
  return input
}

function authChoice(state, value, label) {
  const item = el("label", "machine-auth-option")
  const radio = el("input", "machine-auth-radio machine-choice-input")
  radio.type = "radio"
  radio.name = "machine-auth-type"
  radio.value = value
  radio.checked = state.form.authType === value
  state.refs[value === "agent" ? "authAgent" : "authKey"] = radio
  radio.addEventListener("change", () => {
    if (!radio.checked) return
    state.form.authType = value
    state.form.authChoice = value
    const key = state.refs.privateKey
    if (key) key.hidden = value !== "key"
  })
  if (value === "agent") state.refs.authAgent = radio
  item.append(radio, document.createTextNode(label))
  return item
}

function authSection(state) {
  const wrap = el("div", "machine-wizard-field")
  const group = el("div", "machine-auth-group")
  group.setAttribute("role", "radiogroup")
  group.setAttribute("aria-label", "认证方式")
  group.append(authChoice(state, "key", "导入私钥"), authChoice(state, "agent", "使用本机 ssh-agent"))
  const key = el("textarea", "machines-input machines-key-input")
  key.id = "machine-private-key"
  key.name = "privateKey"
  key.setAttribute("aria-label", "SSH 私钥")
  key.rows = 4
  key.placeholder = "粘贴 SSH 私钥（提交后不回显）"
  key.spellcheck = false
  key.autocomplete = "off"
  key.value = state.form.privateKey
  key.hidden = state.form.authType !== "key"
  state.refs.privateKey = key
  wrap.append(el("span", "machine-wizard-label", "认证"), group, key, el("span", "machine-wizard-hint", "密钥内容只写不读，创建后仅显示尾 4 位；P1 不支持口令登录。"))
  return wrap
}

function rootRow(root, onChange, onRemove) {
  const row = el("div", "machine-root-row")
  const path = textInput("rootPath", root.path, "/srv/app", "machine-root-path", 4096)
  path.setAttribute("aria-label", "远端目录")
  path.addEventListener("input", () => onChange({ path: path.value }))
  const access = el("select", "machines-input machines-select machine-root-access")
  access.setAttribute("aria-label", "访问权限")
  for (const value of ["rw", "ro"]) {
    const option = el("option", null, value)
    option.value = value
    access.append(option)
  }
  access.value = root.access === "ro" ? "ro" : "rw"
  access.addEventListener("change", () => onChange({ access: access.value === "ro" ? "ro" : "rw" }))
  const label = textInput("rootLabel", root.label || "", "标签（可选）", "machine-root-label", 80)
  label.setAttribute("aria-label", "目录标签")
  label.addEventListener("input", () => onChange({ label: label.value }))
  const remove = el("button", "machine-btn machine-root-remove", "移除")
  remove.type = "button"
  remove.addEventListener("click", onRemove)
  row.append(path, access, label, remove)
  row._refs = { path, access, label }
  return row
}

function rootEditor(state, onMutate) {
  const wrap = el("div", "machine-root-editor")
  const refs = []
  const makeRow = (root, index) => {
    const row = rootRow(root, (patch) => Object.assign(root, patch), () => {
      syncRoots(state)
      state.form.roots.splice(index, 1)
      if (state.form.roots.length === 0) state.form.roots.push({ path: "", access: "rw", label: "" })
      onMutate()
    })
    refs.push(row._refs)
    return row
  }
  state.form.roots.forEach((root, index) => wrap.append(makeRow(root, index)))
  state.refs.roots = refs
  const add = el("button", "machine-btn machine-root-add", "添加目录")
  add.type = "button"
  add.addEventListener("click", () => {
    syncRoots(state)
    state.form.roots.push({ path: "", access: "rw", label: "" })
    onMutate()
  })
  wrap.append(add)
  return wrap
}

function stepsBar(state) {
  const bar = el("ol", "machine-steps")
  for (const [number, label] of STEP_LABELS) {
    const item = el("li", "machine-step-tab")
    item.dataset.step = number
    const active = String(state.step) === number
    item.setAttribute("aria-current", active ? "step" : "false")
    if (Number(number) < state.step) item.classList.add("is-done")
    item.append(el("span", "machine-step-number", number), el("span", "machine-step-label", label))
    bar.append(item)
  }
  return bar
}

function wizardHeader(state, title, subtitle) {
  const head = el("div", "machine-wizard-head")
  const top = el("div", "machine-wizard-top")
  top.append(el("h2", "machine-wizard-title", title))
  const name = state.machine && state.machine.name ? state.machine.name : state.form.name
  if (name) top.append(el("span", "machine-wizard-machine", name))
  head.append(top, stepsBar(state))
  if (subtitle) head.append(el("p", "machine-wizard-subtitle", subtitle))
  return head
}

function statusBlock(state) {
  const wrap = el("div", "machine-wizard-status")
  if (state.error !== "") {
    const error = el("p", "panel-note is-fail machine-wizard-error")
    error.setAttribute("role", "alert")
    error.textContent = state.error
    wrap.append(error)
  }
  if (state.status !== "") {
    const status = el("p", "machine-wizard-note", state.status)
    status.setAttribute("role", "status")
    wrap.append(status)
  }
  return wrap
}

function syncStepOne(state, includeRoots = true) {
  const refs = state.refs
  state.form.name = refs.name ? refs.name.value : state.form.name
  state.form.host = refs.host ? refs.host.value : state.form.host
  state.form.port = refs.port ? refs.port.value : state.form.port
  state.form.username = refs.username ? refs.username.value : state.form.username
  state.form.tags = refs.tags ? refs.tags.value : state.form.tags
  state.form.defaultRoot = refs.defaultRoot ? refs.defaultRoot.value : state.form.defaultRoot
  const agentChecked = Boolean(refs.authAgent && refs.authAgent.checked)
  const keyChecked = Boolean(refs.authKey && refs.authKey.checked)
  if (refs.privateKey) state.form.privateKey = refs.privateKey.value
  const chosen = state.form.authChoice
  if (chosen === "agent") state.form.authType = "agent"
  else if (chosen === "key" || keyChecked) state.form.authType = "key"
  else if (state.form.privateKey.trim() !== "") state.form.authType = "key"
  else if (agentChecked) state.form.authType = "agent"
  if (includeRoots) syncRoots(state)
}

function stepOneBody(state, rerender) {
  const form = el("form", "machine-wizard-form")
  form.id = "machine-wizard-form"
  form.setAttribute("novalidate", "")
  state.refs.name = textInput("name", state.form.name, "例如：dev-box", "machine-name", 80)
  state.refs.name.id = "machine-name"
  state.refs.host = textInput("host", state.form.host, "10.0.0.5 或主机名", "machine-host", 255)
  state.refs.host.id = "machine-host"
  state.refs.port = textInput("port", state.form.port, "22", "machine-port", 5)
  state.refs.port.id = "machine-port"
  state.refs.username = textInput("username", state.form.username, "dev", "machine-username", 64)
  state.refs.username.id = "machine-username"
  state.refs.tags = textInput("tags", state.form.tags, "dev, staging", "machine-tags", 400)
  state.refs.tags.id = "machine-tags"
  state.refs.defaultRoot = textInput("defaultRoot", state.form.defaultRoot, "/srv/app（可留空）", "machine-default-root", 4096)
  state.refs.defaultRoot.id = "machine-default-root"
  const usernameRow = el("div", "machine-wizard-grid")
  usernameRow.append(fieldShell("用户名", state.refs.username))
  const portRow = fieldShell("端口", state.refs.port)
  const hostRow = el("div", "machine-wizard-grid")
  hostRow.append(fieldShell("主机地址", state.refs.host), portRow)
  const auth = authSection(state)
  form.append(
    wizardHeader(state, "连接机器", "SSH 直连（无需入站端口）；私钥只写不读，P1 不支持口令登录。"),
    fieldShell("名称", state.refs.name),
    hostRow,
    usernameRow,
    auth,
    fieldShell("标签（逗号分隔）", state.refs.tags),
    el("span", "machine-wizard-label", "目录与权限"),
    rootEditor(state, () => {
      syncStepOne(state, false)
      rerender()
    }),
    fieldShell("默认目录", state.refs.defaultRoot, "默认目录必须是某个目录内路径；留空时服务端取第一个 rw 目录。"),
  )
  const buttons = el("div", "machine-wizard-actions")
  const cancel = el("button", "machine-btn", "取消")
  cancel.type = "button"
  cancel.addEventListener("click", () => void cancelWizard(state))
  const next = el("button", "machine-btn machine-btn-primary machine-wizard-next", state.busy === "create" ? "创建中…" : "创建并测试")
  next.type = "submit"
  next.id = "machine-wizard-next"
  next.disabled = state.busy !== ""
  buttons.append(cancel, next)
  form.append(statusBlock(state), buttons)
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    void submitStepOne(state)
  })
  return form
}

function validateStepOne(state) {
  const name = state.form.name.trim()
  const host = state.form.host.trim()
  const username = state.form.username.trim()
  const port = Number.parseInt(state.form.port, 10)
  if (name === "") return "请填写机器名称"
  if (host === "") return "请填写主机地址"
  if (username === "") return "请填写用户名"
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "端口必须是 1–65535 的整数"
  if (state.form.authType !== "agent" && state.form.privateKey.trim() === "") return "导入私钥需要粘贴私钥内容，或改用 ssh-agent"
  for (const root of state.form.roots) {
    const raw = root.path.trim()
    if (raw === "" && (root.label || "").trim() === "") continue
    const problem = validRemotePath(raw)
    if (problem !== "") return `目录：${problem}`
  }
  const def = state.form.defaultRoot.trim()
  if (def !== "") {
    const problem = validRemotePath(def)
    if (problem !== "") return `默认目录：${problem}`
  }
  return ""
}

function createPayload(state) {
  const roots = []
  for (const root of state.form.roots) {
    const raw = root.path.trim()
    const label = (root.label || "").trim()
    if (raw === "" && label === "") continue
    roots.push({ path: raw.replace(/\/+$/u, "") || "/", access: root.access === "ro" ? "ro" : "rw", ...(label === "" ? {} : { label }) })
  }
  const body = {
    name: state.form.name.trim(),
    kind: "ssh",
    host: state.form.host.trim(),
    port: Number.parseInt(state.form.port, 10),
    username: state.form.username.trim(),
    auth: authTypeOf(state) === "key" ? { type: "key", privateKey: state.form.privateKey } : { type: "agent" },
    tags: parseTagInput(state.form.tags),
    roots,
  }
  const def = state.form.defaultRoot.trim()
  if (def !== "") body.defaultRoot = def
  return body
}

async function submitStepOne(state) {
  if (state.busy !== "") return
  syncStepOne(state)
  const problem = validateStepOne(state)
  if (problem !== "") {
    state.error = problem
    renderWizard(state)
    return
  }
  state.busy = "create"
  state.error = ""
  state.status = "正在创建机器…"
  renderWizard(state)
  try {
    const raw = await request(MACHINES_API, { method: "POST", body: createPayload(state) })
    state.machine = normalizeMachine(raw)
    state.form.privateKey = ""
    state.busy = ""
    state.step = 2
    state.error = ""
    state.status = ""
    renderWizard(state)
    await runTest(state)
  } catch (error) {
    state.busy = ""
    state.status = ""
    state.error = `创建失败：${messageOf(error)}`
    renderWizard(state)
  }
}

function syncRoots(state) {
  const refs = state.refs
  if (!refs.roots) return
  refs.roots.forEach((row, index) => {
    const root = state.form.roots[index]
    if (!root) return
    root.path = row.path.value
    root.access = row.access.value === "ro" ? "ro" : "rw"
    root.label = row.label.value
  })
}

function stepTwoBody(state, rerender) {
  const wrap = el("div", "machine-wizard-form")
  wrap.append(wizardHeader(state, "测试与主机密钥", "检查可达性、主机密钥、登录与探测；首次连接需要人工确认指纹。"))
  const content = el("div", "machine-wizard-panel")
  if (state.busy === "test") content.append(el("p", "machine-wizard-note", "正在测试连接…"))
  else if (state.test) content.append(testSteps(state))
  else content.append(el("p", "machine-wizard-note", "尚未测试连接。"))
  if (state.trust && state.trust.fingerprint) content.append(trustBox(state, rerender))
  wrap.append(content, statusBlock(state))
  const buttons = el("div", "machine-wizard-actions")
  const cancel = el("button", "machine-btn", "取消")
  cancel.type = "button"
  cancel.addEventListener("click", () => void cancelWizard(state))
  buttons.append(cancel)
  const retest = el("button", "machine-btn machine-wizard-retest", "重试测试")
  retest.type = "button"
  retest.disabled = state.busy !== ""
  retest.addEventListener("click", () => void runTest(state))
  buttons.append(retest)
  if (state.test && state.test.ok && !state.trust) {
    const next = el("button", "machine-btn machine-btn-primary machine-wizard-next", "下一步：探测")
    next.type = "button"
    next.disabled = state.busy !== ""
    next.addEventListener("click", () => void goProbe(state))
    buttons.append(next)
  }
  wrap.append(buttons)
  return wrap
}

function testSteps(state) {
  const result = state.test || {}
  const steps = result.steps && typeof result.steps === "object" ? result.steps : {}
  const wrap = el("div", "machine-test-steps")
  const specs = [
    ["reach", "可达", steps.reach && typeof steps.reach.latencyMs === "number" ? `${stepWord(steps.reach)} · ${steps.reach.latencyMs}ms` : stepWord(steps.reach), stepTone(steps.reach)],
    ["hostKey", "主机密钥", `${stepWord(steps.hostKey)}${steps.hostKey && steps.hostKey.state ? ` · ${steps.hostKey.state}` : ""}`, stepTone(steps.hostKey)],
    ["auth", "登录", stepWord(steps.auth), stepTone(steps.auth)],
    ["probe", "探测", stepWord(steps.probe), stepTone(steps.probe)],
  ]
  for (const [step, label, text, tone] of specs) {
    const row = el("div", "machine-step")
    row.dataset.step = step
    row.dataset.tone = tone
    row.append(el("span", "machine-step-label", label), el("span", "machine-step-state", text))
    wrap.append(row)
  }
  if (typeof result.error === "string" && result.error !== "") wrap.append(el("p", "panel-note is-fail machine-test-error", result.error))
  if (result.state === "host_key_changed" || result.errorCode === "HOST_KEY_CHANGED") {
    wrap.append(el("p", "panel-note is-fail machine-hostkey-blocked", "主机密钥已变化，已阻断连接；请人工核对后另行处理。"))
  }
  return wrap
}

function trustBox(state, rerender) {
  const fingerprint = state.trust.fingerprint
  const box = el("div", "machine-trust-box")
  box.append(el("p", "machine-trust-text", "首次连接必须由人类确认主机密钥指纹。请确认这是你要连接的机器："))
  const fp = el("code", "machine-fingerprint", fingerprint)
  box.append(fp)
  const buttons = el("div", "machine-wizard-actions")
  const cancel = el("button", "machine-btn", "取消")
  cancel.type = "button"
  cancel.addEventListener("click", () => void cancelWizard(state))
  const trust = el("button", "machine-btn machine-btn-primary machine-wizard-trust", state.busy === "trust" ? "信任中…" : "信任并继续")
  trust.type = "button"
  trust.disabled = state.busy !== ""
  trust.addEventListener("click", () => void confirmTrust(state, fingerprint, rerender))
  buttons.append(cancel, trust)
  box.append(buttons)
  return box
}

function stepThreeBody(state, rerender) {
  const wrap = el("div", "machine-wizard-form")
  wrap.append(wizardHeader(state, "探测主机", "读取系统、架构、home、shell 与延迟。"))
  const panel = el("div", "machine-wizard-panel")
  const machine = state.machine ? state.machine : { state: "unknown" }
  const probeOk = Boolean(state.probe && state.probe.ok)
  const status = el("p", "machine-wizard-note", `连接状态：${probeOk ? "online（探测成功）" : machine.state || "unknown"}（${state.probe ? "本次探测完成" : machine.health ? "已有探测记录" : "等待探测"}）`)
  panel.append(status)
  if (state.busy === "probe") panel.append(el("p", "machine-wizard-note", "正在探测…"))
  else if (state.probe) panel.append(probeResult(state.probe))
  else if (state.machine && state.machine.health) panel.append(healthRows(state.machine.health))
  else panel.append(el("p", "machine-wizard-note", "尚未探测。"))
  wrap.append(panel, statusBlock(state))
  const buttons = el("div", "machine-wizard-actions")
  const cancel = el("button", "machine-btn", "取消")
  cancel.type = "button"
  cancel.addEventListener("click", () => void cancelWizard(state))
  const back = el("button", "machine-btn machine-wizard-back", "上一步")
  back.type = "button"
  back.disabled = state.busy !== ""
  back.addEventListener("click", () => {
    state.step = 2
    state.error = ""
    renderWizard(state)
  })
  const reprobe = el("button", "machine-btn machine-wizard-reprobe", "重新探测")
  reprobe.type = "button"
  reprobe.disabled = state.busy !== ""
  reprobe.addEventListener("click", () => void runProbe(state, true))
  const next = el("button", "machine-btn machine-btn-primary machine-wizard-next", "下一步：目录")
  next.type = "button"
  next.disabled = state.busy !== ""
  next.addEventListener("click", () => {
    state.step = 4
    state.error = ""
    renderWizard(state)
  })
  buttons.append(cancel, back, reprobe, next)
  wrap.append(buttons)
  return wrap
}

function detailRows(rows) {
  const list = el("dl", "machine-wizard-facts")
  for (const [key, value] of rows) {
    if (value === undefined || value === null || value === "") continue
    list.append(el("dt", "machine-wizard-fact-key", key), el("dd", "machine-wizard-fact-value", String(value)))
  }
  return list
}

function healthRows(health) {
  return detailRows([
    ["系统", health.os],
    ["架构", health.arch],
    ["home", health.home],
    ["shell", health.shell],
    ["cwd", health.cwd],
    ["延迟", typeof health.latencyMs === "number" ? `${health.latencyMs}ms` : ""],
  ])
}

function probeResult(probe) {
  if (!probe.ok) {
    const fail = el("p", "panel-note is-fail machine-probe-error", probe.error || probe.errorCode || "探测失败")
    return fail
  }
  return healthRows(probe)
}

function stepFourBody(state, rerender) {
  const wrap = el("form", "machine-wizard-form")
  wrap.setAttribute("novalidate", "")
  wrap.append(wizardHeader(state, "确认目录与默认目录", "roots 限制文件工具；bash 以 SSH 用户权限运行，不能当作 shell 沙箱。"))
  const panel = el("div", "machine-wizard-panel")
  const roots = rootEditor(state, () => {
    syncRoots(state)
    if (state.refs.defaultRoot) state.form.defaultRoot = state.refs.defaultRoot.value
    rerender()
  })
  panel.append(el("span", "machine-wizard-label", "目录与权限"), roots)
  const defaultRoot = textInput("defaultRoot", state.form.defaultRoot, "/srv/app（可留空）", "machine-default-root", 4096)
  defaultRoot.id = "machine-default-root"
  defaultRoot.addEventListener("input", () => {
    state.form.defaultRoot = defaultRoot.value
  })
  state.refs.defaultRoot = defaultRoot
  panel.append(fieldShell("默认目录", defaultRoot), el("p", "machine-detail-note", "roots 只约束文件工具；bash 以远端登录用户权限运行，可能绕过 roots。"))
  wrap.append(panel, statusBlock(state))
  const buttons = el("div", "machine-wizard-actions")
  const cancel = el("button", "machine-btn", "取消")
  cancel.type = "button"
  cancel.addEventListener("click", () => void cancelWizard(state))
  const back = el("button", "machine-btn machine-wizard-back", "上一步")
  back.type = "button"
  back.disabled = state.busy !== ""
  back.addEventListener("click", () => {
    state.step = 3
    state.error = ""
    renderWizard(state)
  })
  const finish = el("button", "machine-btn machine-btn-primary machine-wizard-finish", state.busy === "save" ? "保存中…" : "保存并完成")
  finish.type = "submit"
  finish.disabled = state.busy !== ""
  buttons.append(cancel, back, finish)
  wrap.append(buttons)
  wrap.addEventListener("submit", (event) => {
    event.preventDefault()
    void finishWizard(state)
  })
  return wrap
}

function renderWizard(state) {
  const host = byId("machines-wizard")
  if (!host) return
  state.refs = {}
  let view = null
  if (state.step === 1) view = stepOneBody(state, () => renderWizard(state))
  else if (state.step === 2) view = stepTwoBody(state, () => renderWizard(state))
  else if (state.step === 3) view = stepThreeBody(state, () => renderWizard(state))
  else view = stepFourBody(state, () => renderWizard(state))
  fill(host, [view])
  host.hidden = false
}

async function runTest(state) {
  if (!state.machine || state.busy !== "") return
  state.busy = "test"
  state.error = ""
  state.status = ""
  state.trust = null
  renderWizard(state)
  try {
    const result = await request(`${machinePath(state.machine.id)}/test`, { method: "POST" })
    state.test = result && typeof result === "object" ? result : null
    state.busy = ""
    const fingerprint = result && typeof result.fingerprint === "string"
      ? result.fingerprint
      : (result && result.steps && result.steps.hostKey && result.steps.hostKey.fingerprint) || ""
    const blocked = result && (result.state === "host_key_changed" || result.errorCode === "HOST_KEY_CHANGED")
    if (result && result.needsTrust && fingerprint !== "" && !blocked) {
      state.trust = { fingerprint }
      state.status = "主机密钥待确认"
    } else if (blocked) {
      state.status = "主机密钥已变化，已阻断"
      state.error = "HOST_KEY_CHANGED：主机密钥与已信任记录不一致，已阻断连接"
    } else if (result && result.ok) {
      state.status = "测试通过"
    } else {
      state.status = ""
      state.error = (result && (result.error || result.errorCode)) || "连接测试未通过"
    }
    if (result && result.machine) state.machine = normalizeMachine(result.machine)
    renderWizard(state)
  } catch (error) {
    state.busy = ""
    state.status = ""
    state.error = `测试连接失败：${messageOf(error)}`
    renderWizard(state)
  }
}

async function confirmTrust(state, fingerprint, rerender) {
  if (!state.machine || state.busy !== "") return
  state.busy = "trust"
  state.error = ""
  renderWizard(state)
  try {
    const result = await request(`${machinePath(state.machine.id)}/trust`, { method: "POST", body: { fingerprint: fingerprint } })
    state.trust = null
    state.busy = ""
    state.status = "主机密钥已信任"
    if (result && typeof result === "object" && result.machine) state.machine = normalizeMachine(result.machine)
    state.step = 3
    renderWizard(state)
    await runProbe(state, true)
  } catch (error) {
    state.busy = ""
    state.status = ""
    state.error = `信任失败：${messageOf(error)}`
    renderWizard(state)
  }
}

async function goProbe(state) {
  state.step = 3
  state.error = ""
  state.status = ""
  renderWizard(state)
  await runProbe(state, true)
}

async function runProbe(state, force) {
  if (!state.machine || state.busy !== "") return
  if (!force && state.probeFor === state.machine.id) return
  state.busy = "probe"
  state.error = ""
  renderWizard(state)
  try {
    const result = await request(`${machinePath(state.machine.id)}/probe`, { method: "POST" })
    state.probe = result && typeof result === "object" ? result : null
    state.probeFor = state.machine.id
    state.busy = ""
    state.status = result && result.ok ? "探测完成" : ""
    if (!result || !result.ok) state.error = (result && (result.error || result.errorCode)) || "探测失败"
    renderWizard(state)
  } catch (error) {
    state.busy = ""
    state.status = ""
    state.error = `探测失败：${messageOf(error)}`
    renderWizard(state)
  }
}

async function finishWizard(state) {
  if (!state.machine || state.busy !== "") return
  if (state.step === 4) {
    syncRoots(state)
    if (state.refs.defaultRoot) state.form.defaultRoot = state.refs.defaultRoot.value
  }
  const def = state.form.defaultRoot.trim()
  if (def !== "") {
    const problem = validRemotePath(def)
    if (problem !== "") {
      state.error = `默认目录：${problem}`
      renderWizard(state)
      return
    }
  }
  const roots = []
  for (const root of state.form.roots) {
    const raw = root.path.trim()
    const label = (root.label || "").trim()
    if (raw === "" && label === "") continue
    const problem = validRemotePath(raw)
    if (problem !== "") {
      state.error = `目录：${problem}`
      renderWizard(state)
      return
    }
    roots.push({ path: raw.replace(/\/+$/u, "") || "/", access: root.access === "ro" ? "ro" : "rw", ...(label === "" ? {} : { label }) })
  }
  state.busy = "save"
  state.error = ""
  renderWizard(state)
  try {
    const raw = await request(machinePath(state.machine.id), { method: "PATCH", body: { roots, defaultRoot: def } })
    const machine = normalizeMachine(raw)
    const done = state.onDone
    state.busy = ""
    toast("机器已保存")
    if (typeof done === "function") done(machine)
  } catch (error) {
    state.busy = ""
    state.error = `保存目录失败：${messageOf(error)}`
    renderWizard(state)
  }
}

async function cancelWizard(state) {
  if (state.busy === "delete") return
  const id = state.machine && state.machine.id ? state.machine.id : ""
  state.form.privateKey = ""
  if (id !== "") {
    state.busy = "delete"
    state.error = ""
    renderWizard(state)
    try {
      await request(machinePath(id), { method: "DELETE" })
    } catch {}
  }
  const cancel = state.onCancel
  if (typeof cancel === "function") cancel()
}

export function mountMachineWizard(options) {
  const host = byId("machines-wizard")
  if (!host) return false
  const opts = options && typeof options === "object" ? options : {}
  const state = blankState()
  state.onCancel = opts.onCancel
  state.onDone = opts.onDone
  host.replaceChildren()
  host.hidden = false
  renderWizard(state)
  return true
}
