import { messageOf, request, toast } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { clearLoading } from "./skeleton.js"
import { machineDetailSkeleton } from "./machines-skeleton.js"
import { el, fill } from "./web-utils.js"
import { closeDetail, openDetail, setDetailTitle } from "./work.js"
import { isRemoteMachine, machineNameOf, machineStateLabel, machineStateTone, normalizeMachine, parseTagInput, validRemotePath } from "./machine-common.js"
import { formatHash } from "./route.js"
import { absoluteTime } from "./time-format.js"
import { actionLabel, auditDetailText, conflictReasons, credentialText, healthSummary, hostKeyText, rootsText, stepTone, stepWord } from "./machines-format.js"

let detail = null
const hooks = {
  applyMachine: () => {},
  removeMachine: () => {},
  machineById: () => null,
}

function configureMachineDetail(next) {
  if (!next || typeof next !== "object") return
  if (typeof next.applyMachine === "function") hooks.applyMachine = next.applyMachine
  if (typeof next.removeMachine === "function") hooks.removeMachine = next.removeMachine
  if (typeof next.machineById === "function") hooks.machineById = next.machineById
}

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function detailState(id, machine) {
  return {
    id,
    machine,
    audit: { items: [], loaded: false, loading: true, error: "" },
    test: null,
    probe: null,
    status: "",
    error: "",
    busy: "",
    editing: false,
    draft: null,
    confirmingDelete: false,
    credentialOpen: false,
    credentialType: "agent",
    credentialError: "",
    trust: null,
    refs: {},
  }
}

function machineAuditPath(id) {
  return `${MACHINES_API}/${encodeURIComponent(id)}/audit`
}

function machinePath(id) {
  return `${MACHINES_API}/${encodeURIComponent(id)}`
}





function sectionNode(title, children) {
  const section = el("section", "machine-detail-section")
  section.append(el("h3", "machine-detail-section-title", title))
  for (const child of children) if (child !== null && child !== undefined) section.append(child)
  return section
}

function infoRow(label, value, title) {
  const row = el("div", "machine-detail-row")
  const key = el("span", "machine-detail-key", label)
  const val = el("span", "machine-detail-value", value)
  if (title) val.title = title
  row.append(key, val)
  return row
}



function testStepsNode(result) {
  const steps = result && result.steps && typeof result.steps === "object" ? result.steps : {}
  const wrap = el("div", "machine-test-steps")
  const specs = [
    ["reach", "可达", steps.reach && typeof steps.reach.latencyMs === "number" ? `${stepWord(steps.reach)} · ${steps.reach.latencyMs}ms` : stepWord(steps.reach), stepTone(steps.reach)],
    ["hostKey", "主机密钥", stepWord(steps.hostKey) + (steps.hostKey && steps.hostKey.state ? ` · ${steps.hostKey.state}` : ""), stepTone(steps.hostKey)],
    ["auth", "登录", stepWord(steps.auth), stepTone(steps.auth)],
    ["probe", "探测", stepWord(steps.probe), stepTone(steps.probe)],
  ]
  for (const [key, label, word, tone] of specs) {
    const row = el("div", "machine-step")
    row.dataset.step = key
    row.dataset.tone = tone
    row.append(el("span", "machine-step-label", label), el("span", "machine-step-state", word))
    wrap.append(row)
  }
  return wrap
}

function testNode(state) {
  const wrap = el("div", "machine-test-result")
  if (state.test) {
    wrap.append(testStepsNode(state.test))
    if (typeof state.test.error === "string" && state.test.error !== "") {
      wrap.append(el("p", "panel-note is-fail machine-test-error", state.test.error))
    }
  }
  if (state.trust && typeof state.trust.fingerprint === "string") {
    const box = el("div", "machine-trust-box")
    box.append(el("p", "machine-trust-text", "首次连接需要人工确认主机密钥。确认这是你要连接的机器后才会信任："))
    const fp = el("code", "machine-fingerprint", state.trust.fingerprint)
    box.append(fp)
    const button = el("button", "machine-btn machine-btn-primary machine-trust-confirm", "信任并继续")
    button.type = "button"
    button.addEventListener("click", () => void trustFingerprint(state, state.trust.fingerprint))
    box.append(button)
    wrap.append(box)
  }
  return wrap
}

function credentialForm(state) {
  const box = el("div", "machine-credential-form")
  const select = el("select", "machines-input machines-select", null)
  select.id = "machine-credential-type"
  select.setAttribute("aria-label", "凭据类型")
  for (const [value, label] of [["agent", "使用本机 ssh-agent"], ["key", "导入私钥"]]) {
    const option = el("option", null, label)
    option.value = value
    select.append(option)
  }
  select.value = state.credentialType
  const keyBox = el("textarea", "machines-input machines-key-input")
  keyBox.id = "machine-credential-key"
  keyBox.setAttribute("aria-label", "SSH 私钥")
  keyBox.rows = 4
  keyBox.placeholder = "粘贴 SSH 私钥（保存后不回显）"
  keyBox.spellcheck = false
  keyBox.autocomplete = "off"
  keyBox.hidden = state.credentialType !== "key"
  select.addEventListener("change", () => {
    state.credentialType = select.value === "key" ? "key" : "agent"
    keyBox.hidden = state.credentialType !== "key"
    if (state.credentialType !== "key") keyBox.value = ""
  })
  const error = el("p", "panel-note is-fail machine-credential-error")
  error.setAttribute("role", "alert")
  error.hidden = state.credentialError === ""
  error.textContent = state.credentialError
  const save = el("button", "machine-btn machine-btn-primary", "保存凭据")
  save.type = "button"
  save.addEventListener("click", () => void saveCredential(state, select, keyBox, error))
  const cancel = el("button", "machine-btn", "取消")
  cancel.type = "button"
  cancel.addEventListener("click", () => {
    state.credentialOpen = false
    state.credentialError = ""
    keyBox.value = ""
    renderDetail(state)
  })
  const actions = el("div", "machine-detail-actions")
  actions.append(cancel, save)
  box.append(select, keyBox, error, actions)
  return box
}

function connectionSection(state) {
  const machine = state.machine
  const children = []
  if (machine.kind === "local") {
    children.push(infoRow("连接", "本机 · 内置虚拟机器"))
  } else {
    children.push(infoRow("连接", `SSH · ${machine.username}@${machine.host}:${machine.port}`))
    children.push(infoRow("认证", credentialText(machine)))
    children.push(infoRow("主机密钥", hostKeyText(machine)))
    children.push(infoRow("最近探测", healthSummary(machine)))
    children.push(el("p", "machine-detail-note", `bash 以远端用户 ${machine.username} 的 OS 权限运行；目录限制只约束文件工具，不能当作 shell 沙箱。`))
  }
  if (isRemoteMachine(machine)) {
    children.push(testNode(state))
    const editCred = el("button", "machine-btn machine-credential-open", state.credentialOpen ? "收起凭据" : "更新凭据")
    editCred.type = "button"
    editCred.addEventListener("click", () => {
      state.credentialOpen = !state.credentialOpen
      state.credentialError = ""
      if (state.credentialOpen) state.credentialType = machine.authType === "key" ? "key" : "agent"
      renderDetail(state)
    })
    children.push(editCred)
    if (state.credentialOpen) children.push(credentialForm(state))
  }
  return sectionNode("连接", children)
}

function rootsSection(state) {
  const machine = state.machine
  const children = [
    infoRow("目录与权限", rootsText(machine)),
    infoRow("默认目录", machine.defaultRoot || "（未设置）"),
    infoRow("标签", machine.tags.length > 0 ? machine.tags.join("、") : "（无）"),
    el("p", "machine-detail-note", "roots 限制 read/write/edit 等文件工具；shell 与远端 OS 用户权限不受 roots 限制。"),
  ]
  return sectionNode("目录与权限", children)
}

function rolesSection(state) {
  const machine = state.machine
  const children = []
  if (machine.associatedRoles.length === 0) {
    children.push(el("p", "machine-detail-note", "还没有角色使用这台机器。"))
  } else {
    const list = el("ul", "machine-role-list")
    for (const role of machine.associatedRoles) {
      const item = el("li", "machine-role-item")
      const link = el("a", "machine-role-link", role.name)
      link.href = formatHash("roles", role.id)
      item.append(link)
      list.append(item)
    }
    children.push(list)
  }
  return sectionNode("关联角色", children)
}


function auditSection(state) {
  const audit = state.audit
  const children = []
  if (audit.loading && !audit.loaded) {
    children.push(el("p", "machine-detail-note", "正在读取审计…"))
    return sectionNode("审计", children)
  }
  if (audit.error !== "") {
    const fail = el("p", "panel-note is-fail", `审计加载失败：${audit.error}`)
    children.push(fail)
  }
  if (audit.items.length === 0 && audit.error === "") {
    children.push(el("p", "machine-detail-note", "还没有审计记录。"))
    return sectionNode("审计", children)
  }
  const list = el("ul", "machine-audit-list")
  for (const item of audit.items) {
    const row = el("li", "machine-audit-row")
    const time = typeof item.ts === "string" ? absoluteTime(item.ts) : ""
    const action = actionLabel(item.action)
    const head = el("span", "machine-audit-head", `${time} · ${item.actor || "human"} · ${action} · ${item.ok ? "成功" : "失败"}`)
    row.append(head)
    const detail = auditDetailText(item.detail)
    if (detail !== "") row.append(el("span", "machine-audit-detail", detail))
    list.append(row)
  }
  children.push(list)
  return sectionNode("审计", children)
}

function headerNode(state) {
  const machine = state.machine
  const head = el("div", "machine-detail-head")
  const titleRow = el("div", "machine-detail-title-row")
  const name = el("h2", "machine-detail-name", machine.name)
  const stateChip = el("span", "machine-state")
  stateChip.dataset.state = machine.state
  stateChip.dataset.chip = machineStateTone(machine.state)
  const dot = el("span", "machine-state-dot")
  dot.setAttribute("aria-hidden", "true")
  stateChip.append(dot, document.createTextNode(machineStateLabel(machine.state)))
  titleRow.append(name, stateChip)
  head.append(titleRow)
  const actions = el("div", "machine-detail-actions")
  const test = el("button", "machine-btn machine-detail-test", "测试连接")
  test.type = "button"
  test.disabled = state.busy !== ""
  test.addEventListener("click", () => void runTest(state))
  actions.append(test)
  if (isRemoteMachine(machine)) {
    const disabled = machine.policy.disabled || machine.state === "disabled"
    const toggle = el("button", "machine-btn machine-detail-toggle", disabled ? "启用" : "禁用")
    toggle.type = "button"
    toggle.disabled = state.busy !== ""
    toggle.addEventListener("click", () => void toggleDisabled(state, !disabled))
    const edit = el("button", "machine-btn machine-detail-edit", state.editing ? "收起编辑" : "编辑")
    edit.type = "button"
    edit.disabled = state.busy !== ""
    edit.addEventListener("click", () => openEdit(state))
    const remove = el("button", "machine-btn machine-detail-delete", "删除")
    remove.type = "button"
    remove.disabled = state.busy !== ""
    remove.addEventListener("click", () => {
      state.confirmingDelete = true
      state.error = ""
      renderDetail(state)
    })
    actions.append(toggle, edit, remove)
  }
  head.append(actions)
  const status = el("p", "machine-detail-status", state.status)
  status.setAttribute("role", "status")
  status.hidden = state.status === ""
  head.append(status)
  const error = el("p", "panel-note is-fail machine-detail-error")
  error.setAttribute("role", "alert")
  error.hidden = state.error === ""
  error.textContent = state.error
  head.append(error)
  return head
}

function editRootRow(root, onRemove) {
  const row = el("div", "machine-root-row")
  const pathInput = el("input", "machines-input machine-root-path")
  pathInput.type = "text"
  pathInput.value = root.path
  pathInput.placeholder = "/srv/app"
  pathInput.setAttribute("aria-label", "远端目录")
  const access = el("select", "machines-input machines-select machine-root-access")
  access.setAttribute("aria-label", "访问权限")
  for (const value of ["rw", "ro"]) {
    const option = el("option", null, value)
    option.value = value
    access.append(option)
  }
  access.value = root.access === "ro" ? "ro" : "rw"
  const label = el("input", "machines-input machine-root-label")
  label.type = "text"
  label.value = root.label || ""
  label.placeholder = "标签（可选）"
  label.setAttribute("aria-label", "目录标签")
  const remove = el("button", "machine-btn machine-root-remove", "移除")
  remove.type = "button"
  remove.addEventListener("click", onRemove)
  row.append(pathInput, access, label, remove)
  return { row, pathInput, access, label }
}

function buildRootEditor(draft, rerender, rootRefs) {
  const wrap = el("div", "machine-root-editor")
  const rootRows = []
  const syncRows = () => {
    if (!Array.isArray(rootRefs)) return
    rootRefs.forEach((built, at) => {
      if (!draft.roots[at]) return
      draft.roots[at].path = built.pathInput.value
      draft.roots[at].access = built.access.value === "ro" ? "ro" : "rw"
      draft.roots[at].label = built.label.value
    })
  }
  draft.roots.forEach((root, index) => {
    const built = editRootRow(root, () => {
      syncRows()
      draft.roots.splice(index, 1)
      rerender()
    })
    if (Array.isArray(rootRefs)) rootRefs.push(built)
    built.pathInput.addEventListener("input", () => {
      draft.roots[index].path = built.pathInput.value
    })
    built.access.addEventListener("change", () => {
      draft.roots[index].access = built.access.value === "ro" ? "ro" : "rw"
    })
    built.label.addEventListener("input", () => {
      draft.roots[index].label = built.label.value
    })
    rootRows.push(built)
    wrap.append(built.row)
  })
  const add = el("button", "machine-btn machine-root-add", "添加目录")
  add.type = "button"
  add.addEventListener("click", () => {
    syncRows()
    draft.roots.push({ path: "", access: "rw", label: "" })
    rerender()
  })
  wrap.append(add)
  return wrap
}

function editForm(state) {
  const draft = state.draft
  if (!draft) return null
  const form = el("form", "machine-edit-form")
  form.setAttribute("novalidate", "")
  const nameInput = el("input", "machines-input machine-edit-name")
  nameInput.type = "text"
  nameInput.value = draft.name
  nameInput.maxLength = 80
  nameInput.setAttribute("aria-label", "机器名称")
  const tagsInput = el("input", "machines-input machine-edit-tags")
  tagsInput.type = "text"
  tagsInput.value = draft.tags
  tagsInput.placeholder = "dev, staging"
  tagsInput.setAttribute("aria-label", "标签")
  const defaultInput = el("input", "machines-input machine-edit-default-root")
  defaultInput.type = "text"
  defaultInput.value = draft.defaultRoot
  defaultInput.placeholder = "/srv/app"
  defaultInput.setAttribute("aria-label", "默认目录")
  const rerender = () => {
    draft.name = nameInput.value
    draft.tags = tagsInput.value
    draft.defaultRoot = defaultInput.value
    state.draft = draft
    renderDetail(state)
  }
  const rootRefs = []
  const rootEditor = buildRootEditor(draft, rerender, rootRefs)
  const error = el("p", "panel-note is-fail machine-edit-error")
  error.setAttribute("role", "alert")
  error.hidden = draft.error === ""
  error.textContent = draft.error || ""
  const save = el("button", "machine-btn machine-btn-primary", "保存")
  save.type = "submit"
  save.disabled = state.busy !== ""
  const cancel = el("button", "machine-btn", "取消")
  cancel.type = "button"
  cancel.addEventListener("click", () => {
    state.editing = false
    state.draft = null
    renderDetail(state)
  })
  const actions = el("div", "machine-detail-actions")
  actions.append(cancel, save)
  form.append(
    el("label", "machine-edit-field", "名称"),
    nameInput,
    el("label", "machine-edit-field", "标签（逗号分隔）"),
    tagsInput,
    el("span", "machine-edit-field", "目录与权限"),
    rootEditor,
    el("label", "machine-edit-field", "默认目录"),
    defaultInput,
    error,
    actions,
  )
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    draft.name = nameInput.value
    draft.tags = tagsInput.value
    draft.defaultRoot = defaultInput.value
    rootRefs.forEach((built, index) => {
      if (!draft.roots[index]) return
      draft.roots[index].path = built.pathInput.value
      draft.roots[index].access = built.access.value === "ro" ? "ro" : "rw"
      draft.roots[index].label = built.label.value
    })
    void saveEdit(state)
  })
  return form
}

function deleteConfirm(state) {
  if (!state.confirmingDelete) return null
  const box = el("div", "machine-delete-confirm")
  box.append(el("span", "machine-delete-text", "删除这台机器？角色引用或运行中的 Focus 会阻止删除。"))
  const cancel = el("button", "machine-btn machine-btn-quiet", "取消")
  cancel.type = "button"
  cancel.addEventListener("click", () => {
    state.confirmingDelete = false
    renderDetail(state)
  })
  const confirm = el("button", "machine-btn machine-btn-danger", "确认删除")
  confirm.type = "button"
  confirm.disabled = state.busy !== ""
  confirm.addEventListener("click", () => void deleteMachine(state))
  box.append(cancel, confirm)
  return box
}

function renderDetail(state) {
  const host = byId("machines-detail")
  if (!host || detail !== state) return
  clearLoading(host)
  const wrap = el("div", "machine-detail")
  wrap.append(headerNode(state))
  if (state.confirmingDelete) wrap.append(deleteConfirm(state))
  if (state.editing) wrap.append(editForm(state))
  wrap.append(connectionSection(state))
  wrap.append(rootsSection(state))
  wrap.append(rolesSection(state))
  wrap.append(auditSection(state))
  fill(host, [wrap])
}

function setStatus(state, text) {
  state.status = text
  renderDetail(state)
}

function setError(state, text) {
  state.error = text
  renderDetail(state)
}

function applyMachine(state, raw) {
  const machine = normalizeMachine(raw)
  state.machine = machine
  hooks.applyMachine(machine)
  const title = machineNameOf(machine) || machine.name || "本机"
  setDetailTitle(title)
}

async function loadAudit(state) {
  state.audit.loading = true
  try {
    const data = await request(machineAuditPath(state.id))
    if (detail !== state) return
    const items = data && Array.isArray(data.items) ? data.items : []
    state.audit = { items, loaded: true, loading: false, error: "" }
  } catch (error) {
    if (detail !== state) return
    state.audit = { items: state.audit.items, loaded: state.audit.loaded, loading: false, error: messageOf(error) }
  }
}

async function loadDetail(state) {
  try {
    const [raw, audit] = await Promise.all([
      request(machinePath(state.id)),
      request(machineAuditPath(state.id)).then((data) => ({ data, error: "" })).catch((error) => ({ data: null, error: messageOf(error) })),
    ])
    if (detail !== state) return
    const machine = normalizeMachine(raw)
    state.machine = machine
    hooks.applyMachine(machine)
    const items = audit.data && Array.isArray(audit.data.items) ? audit.data.items : []
    state.audit = { items, loaded: true, loading: false, error: audit.error }
    setDetailTitle(machineNameOf(machine) || machine.name || "本机")
    renderDetail(state)
  } catch (error) {
    if (detail !== state) return
    if (state.machine) {
      state.audit = { items: [], loaded: true, loading: false, error: messageOf(error) }
      renderDetail(state)
      return
    }
    renderDetailError(host(), `机器详情加载失败：${messageOf(error)}`, () => void openMachineDetail(state.id))
  }
}

function host() {
  return byId("machines-detail")
}

function renderDetailError(target, message, onRetry) {
  clearLoading(target)
  const wrap = el("div", "machine-detail")
  const fail = el("p", "panel-note is-fail machine-state-fail")
  fail.setAttribute("role", "alert")
  fail.append(el("span", null, message))
  const retry = el("button", "machine-btn", "重试")
  retry.type = "button"
  retry.addEventListener("click", onRetry)
  fail.append(retry)
  wrap.append(fail)
  fill(target, [wrap])
}

export async function openMachineDetail(id) {
  const key = String(id === undefined || id === null ? "" : id).trim()
  if (key === "") return false
  const existing = hooks.machineById(key)
  const machine = existing ? normalizeMachine(existing) : null
  const opened = openDetail("machines", key, () => {
    detail = null
  }, machine ? machine.name : "机器")
  if (!opened) return false
  const state = detailState(key, machine)
  detail = state
  const target = host()
  if (target === null) return true
  if (machine) {
    fill(target, [machineDetailSkeleton()])
    renderDetail(state)
  } else {
    fill(target, [machineDetailSkeleton()])
  }
  void loadDetail(state)
  return true
}

async function runTest(state) {
  if (state.busy !== "") return
  state.busy = "test"
  state.error = ""
  state.status = "正在测试连接…"
  renderDetail(state)
  try {
    const result = await request(`${machinePath(state.id)}/test`, { method: "POST" })
    if (detail !== state) return
    state.test = result && typeof result === "object" ? result : null
    state.busy = ""
    state.status = result && result.ok ? "连接正常" : "测试未通过"
    const fingerprint = result && typeof result.fingerprint === "string" ? result.fingerprint : (result && result.steps && result.steps.hostKey && result.steps.hostKey.fingerprint) || ""
    state.trust = result && result.needsTrust && fingerprint !== "" && result.state !== "host_key_changed" && result.errorCode !== "HOST_KEY_CHANGED"
      ? { fingerprint }
      : null
    if (result && result.machine) applyMachine(state, result.machine)
    else if (result && typeof result.state === "string") {
      const probe = result.steps && result.steps.probe && typeof result.steps.probe === "object" ? result.steps.probe : null
      const health = probe && state.machine ? { ...(state.machine.health || {}), ...probe } : state.machine ? state.machine.health : undefined
      state.machine = normalizeMachine({ ...state.machine, state: result.state, ...(health === undefined ? {} : { health }) })
      hooks.applyMachine(state.machine)
    }
    renderDetail(state)
    void refreshAudit(state)
  } catch (error) {
    if (detail !== state) return
    state.busy = ""
    state.status = ""
    state.error = `测试连接失败：${messageOf(error)}`
    renderDetail(state)
  }
}

async function refreshAudit(state) {
  await loadAudit(state)
  if (detail !== state) return
  renderDetail(state)
}

async function trustFingerprint(state, fingerprint) {
  if (state.busy !== "") return
  state.busy = "trust"
  state.error = ""
  renderDetail(state)
  try {
    const result = await request(`${machinePath(state.id)}/trust`, { method: "POST", body: { fingerprint } })
    if (detail !== state) return
    state.busy = ""
    state.trust = null
    state.status = "主机密钥已信任"
    if (result && typeof result === "object" && result.machine) applyMachine(state, result.machine)
    else if (state.machine) {
      const hostKey = result && typeof result.fingerprint === "string"
        ? { algo: result.algo || state.machine.hostKey?.algo || "", fingerprint: result.fingerprint, fingerprintMasked: result.fingerprint, trustedAt: new Date().toISOString() }
        : state.machine.hostKey
      state.machine = normalizeMachine({ ...state.machine, ...(hostKey === undefined ? {} : { hostKey }) })
      hooks.applyMachine(state.machine)
    }
    renderDetail(state)
    void refreshAudit(state)
  } catch (error) {
    if (detail !== state) return
    state.busy = ""
    state.error = `信任失败：${messageOf(error)}`
    renderDetail(state)
  }
}

async function toggleDisabled(state, disabled) {
  if (state.busy !== "") return
  state.busy = "toggle"
  state.error = ""
  renderDetail(state)
  try {
    const raw = await request(machinePath(state.id), { method: "PATCH", body: { disabled } })
    if (detail !== state) return
    state.busy = ""
    applyMachine(state, raw)
    state.status = disabled ? "机器已禁用" : "机器已启用"
    renderDetail(state)
    void refreshAudit(state)
  } catch (error) {
    if (detail !== state) return
    state.busy = ""
    state.error = `操作失败：${messageOf(error)}`
    renderDetail(state)
  }
}

function openEdit(state) {
  if (state.editing) {
    state.editing = false
    state.draft = null
    renderDetail(state)
    return
  }
  const machine = state.machine
  state.editing = true
  state.credentialOpen = false
  state.confirmingDelete = false
  state.error = ""
  state.draft = {
    name: machine.name,
    tags: machine.tags.join(", "),
    defaultRoot: machine.defaultRoot,
    roots: machine.roots.map((root) => ({ path: root.path, access: root.access, label: root.label || "" })),
    error: "",
  }
  renderDetail(state)
}

async function saveEdit(state) {
  if (state.busy !== "" || !state.draft || detail !== state) return
  const draft = state.draft
  const roots = []
  for (const root of draft.roots) {
    const rawPath = String(root.path || "").trim()
    const label = String(root.label || "").trim()
    if (rawPath === "" && label === "") continue
    const problem = validRemotePath(rawPath)
    if (problem !== "") {
      draft.error = `目录：${problem}`
      renderDetail(state)
      return
    }
    roots.push({ path: rawPath.replace(/\/+$/u, "") || "/", access: root.access === "ro" ? "ro" : "rw", ...(label === "" ? {} : { label }) })
  }
  const defaultRoot = String(draft.defaultRoot || "").trim()
  const defaultProblem = defaultRoot === "" ? "" : validRemotePath(defaultRoot)
  if (defaultProblem !== "") {
    draft.error = `默认目录：${defaultProblem}`
    renderDetail(state)
    return
  }
  state.busy = "save"
  draft.error = ""
  renderDetail(state)
  try {
    const raw = await request(machinePath(state.id), {
      method: "PATCH",
      body: { name: String(draft.name || "").trim(), tags: parseTagInput(draft.tags), roots, defaultRoot },
    })
    if (detail !== state) return
    state.busy = ""
    state.editing = false
    state.draft = null
    applyMachine(state, raw)
    state.status = "已保存"
    renderDetail(state)
    void refreshAudit(state)
  } catch (error) {
    if (detail !== state) return
    state.busy = ""
    draft.error = `保存失败：${messageOf(error)}`
    state.error = ""
    renderDetail(state)
  }
}


async function deleteMachine(state) {
  if (state.busy !== "") return
  state.busy = "delete"
  state.error = ""
  renderDetail(state)
  try {
    await request(machinePath(state.id), { method: "DELETE" })
    if (detail !== state) return
    state.busy = ""
    hooks.removeMachine(state.id)
    toast("机器已删除")
    closeDetail()
  } catch (error) {
    if (detail !== state) return
    state.busy = ""
    const reasons = conflictReasons(error)
    const suffix = reasons.length > 0 ? `：${reasons.join("；")}` : ""
    state.error = `删除失败：${messageOf(error)}${suffix}`
    renderDetail(state)
  }
}

async function saveCredential(state, select, keyBox, errorNode) {
  if (state.busy !== "") return
  const privateKey = keyBox.value
  const type = select.value === "key" || privateKey.trim() !== "" ? "key" : "agent"
  if (type === "key" && privateKey.trim() === "") {
    state.credentialError = "请粘贴 SSH 私钥"
    errorNode.hidden = false
    errorNode.textContent = state.credentialError
    return
  }
  state.busy = "credential"
  state.credentialError = ""
  renderDetail(state)
  try {
    const body = type === "key" ? { type: "key", privateKey } : { type: "agent" }
    const raw = await request(`${machinePath(state.id)}/credential`, { method: "POST", body })
    keyBox.value = ""
    if (detail !== state) return
    state.busy = ""
    state.credentialOpen = false
    applyMachine(state, raw)
    state.status = "凭据已更新"
    renderDetail(state)
    void refreshAudit(state)
  } catch (error) {
    keyBox.value = ""
    if (detail !== state) return
    state.busy = ""
    state.credentialError = `更新凭据失败：${messageOf(error)}`
    state.error = ""
    renderDetail(state)
  }
}

export { configureMachineDetail, machineDetailSkeleton }
