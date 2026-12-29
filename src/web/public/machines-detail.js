import { t } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { clearLoading } from "./skeleton.js"
import { machineDetailSkeleton } from "./machines-skeleton.js"
import { el, fill } from "./web-utils.js"
import { closeDetail, openDetail, setDetailTitle } from "./work.js"
import { isRemoteMachine, machineNameOf, machineStateLabel, machineStateTone, normalizeMachine, parseTagInput } from "./machine-common.js"
import { formatHash } from "./route.js"
import { absoluteTime } from "./time-format.js"
import { actionLabel, auditDetailText, conflictReasons, credentialText, fetchLocalSshStatus, fetchSshAgentStatus, healthSummary, hostKeyText, localSshHintText, proxySummary, sshAgentHintText, stepTone, stepWord } from "./machines-format.js"
import { machineCredentialForm, machineEditForm, editDraftProblem } from "./machines-edit-ui.js"
import { machineForwardsSection } from "./machines-forwards.js"
import { machineErrorDetail } from "./machines-draft-test.js"
import { createVirtualList } from "./virtual-list.js"
import { proxyFieldsFrom, proxyPayload } from "./machines-proxy.js"

const AUDIT_DEFAULT_VISIBLE = 3
const AUDIT_PAGE_LIMIT = 200
const AUDIT_VIRTUAL_THRESHOLD = 40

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
    audit: { items: [], total: 0, loaded: false, loading: true, error: "", expanded: false, loadingMore: false },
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
    agentStatus: null,
    localSshStatus: null,
    credentialDraftKey: "",
    editDraftTest: { result: null, error: "", seq: 0, confirmed: null },
    credentialDraftTest: { result: null, error: "", seq: 0, confirmed: null },
    editAbort: null,
    credentialAbort: null,
    trust: null,
    auditVirtual: null,
    refs: {},
    forwardsNode: null,
  }
}

function machineAuditPath(id, limit, offset) {
  const params = new URLSearchParams()
  if (typeof limit === "number" && Number.isFinite(limit)) params.set("limit", String(Math.max(1, Math.floor(limit))))
  if (typeof offset === "number" && Number.isFinite(offset) && offset > 0) params.set("offset", String(Math.floor(offset)))
  const query = params.toString()
  return `${MACHINES_API}/${encodeURIComponent(id)}/audit${query === "" ? "" : `?${query}`}`
}
function auditPayload(data) {
  const value = data !== null && typeof data === "object" ? data : {}
  const items = Array.isArray(value.items) ? value.items : []
  const total = typeof value.total === "number" && Number.isFinite(value.total) ? Math.max(items.length, Math.floor(value.total)) : items.length
  return { items, total }
}
function auditRowNode(item) {
  const row = el("li", "machine-audit-row")
  if (item && item.id !== undefined && item.id !== null) row.dataset.auditId = String(item.id)
  const time = item && typeof item.ts === "string" ? absoluteTime(item.ts) : ""
  const action = actionLabel(item && item.action)
  const head = el("span", "machine-audit-head", `${time} · ${(item && item.actor) || "human"} · ${action} · ${item && item.ok ? t("machines.success") : t("tools.failed")}`)
  row.append(head)
  const detail = auditDetailText(item ? item.detail : undefined)
  if (detail !== "") row.append(el("span", "machine-audit-detail", detail))
  return row
}
async function fetchAllAudit(id) {
  const seen = new Map()
  let offset = 0
  let total = 0
  let guard = 0
  for (;;) {
    const payload = auditPayload(await request(machineAuditPath(id, AUDIT_PAGE_LIMIT, offset)))
    total = Math.max(total, payload.total)
    for (const item of payload.items) {
      const key = item && item.id !== undefined && item.id !== null ? `id:${String(item.id)}` : `${offset}:${seen.size}`
      if (!seen.has(key)) seen.set(key, item)
    }
    offset += payload.items.length
    guard += 1
    if (payload.items.length === 0 || offset >= total || guard >= 1000) break
  }
  const items = Array.from(seen.values())
  return { items, total: Math.max(total, items.length) }
}

function machinePath(id) {
  return `${MACHINES_API}/${encodeURIComponent(id)}`
}

function stopForwardsPolling(state) { if (state && state.forwardsNode && state.forwardsNode.stopForwardsPolling) state.forwardsNode.stopForwardsPolling() }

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
    ["reach", t("machines.reachable"), steps.reach && typeof steps.reach.latencyMs === "number" ? `${stepWord(steps.reach)} · ${steps.reach.latencyMs}ms` : stepWord(steps.reach), stepTone(steps.reach)],
    ["hostKey", t("machines.host-key"), stepWord(steps.hostKey) + (steps.hostKey && steps.hostKey.state ? ` · ${steps.hostKey.state}` : ""), stepTone(steps.hostKey)],
    ["auth", t("machines.sign-in"), stepWord(steps.auth), stepTone(steps.auth)],
    ["probe", t("machines.probe"), stepWord(steps.probe), stepTone(steps.probe)],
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
    const testError = machineErrorDetail(state.test)
    if (testError !== "") {
      wrap.append(el("p", "panel-note is-fail machine-test-error", testError))
    }
  }
  if (state.trust && typeof state.trust.fingerprint === "string") {
    const box = el("div", "machine-trust-box")
    box.append(el("p", "machine-trust-text", t("machines.the-first-connection-requires-manual-host-ke")))
    const fp = el("code", "machine-fingerprint", state.trust.fingerprint)
    box.append(fp)
    const button = el("button", "machine-btn machine-btn-primary machine-trust-confirm", t("machines.trust-and-continue"))
    button.type = "button"
    button.addEventListener("click", () => void trustFingerprint(state, state.trust.fingerprint))
    box.append(button)
    wrap.append(box)
  }
  return wrap
}

function connectionSection(state) {
  const machine = state.machine
  const children = []
  if (machine.kind === "local") {
    children.push(infoRow(t("machines.connection"), t("machines.local-built-in-virtual-machine")))
  } else {
    children.push(infoRow(t("machines.connection"), `SSH · ${machine.username}@${machine.host}:${machine.port}`))
    children.push(infoRow(t("machines.authentication"), credentialText(machine)))
    if (machine.proxy) children.push(infoRow(t("machines.ssh-proxy"), proxySummary(machine.proxy)))
    children.push(infoRow(t("machines.host-key"), hostKeyText(machine)))
    children.push(infoRow(t("machines.last-probe"), healthSummary(machine)))
    children.push(el("p", "machine-detail-note", t("machines.bash-runs-with-the-os-permissions-of-remote", [machine.username])))
  }
  children.push(infoRow(t("machines.tags"), machine.tags.length > 0 ? machine.tags.join(t("format.listSeparator")) : t("machines.none")))
  if (isRemoteMachine(machine)) {
    children.push(testNode(state))
    const editCred = el("button", "machine-btn machine-credential-open", state.credentialOpen ? t("machines.hide-credentials") : t("machines.update-credentials"))
    editCred.type = "button"
    editCred.addEventListener("click", () => {
      state.credentialOpen = !state.credentialOpen
      state.credentialError = ""
      state.credentialDraftKey = ""
      if (state.busy === "credential-test") state.busy = ""
      if (state.credentialAbort) state.credentialAbort.abort()
      state.credentialDraftTest = { ...state.credentialDraftTest, seq: state.credentialDraftTest.seq + 1, result: null, error: "", confirmed: null }
      if (state.credentialOpen) state.credentialType = machine.authType === "key" ? "key" : machine.authType === "local" ? "local" : "agent"
      renderDetail(state)
    })
    children.push(editCred)
    if (state.credentialOpen) {
      children.push(machineCredentialForm(state, {
        render: renderDetail,
        saveCredential,
        closeCredential: (target) => {
          target.credentialOpen = false
          target.credentialError = ""
          target.credentialDraftKey = ""
          if (target.busy === "credential-test") target.busy = ""
          if (target.credentialAbort) target.credentialAbort.abort()
          target.credentialDraftTest = { ...target.credentialDraftTest, seq: target.credentialDraftTest.seq + 1, result: null, error: "", confirmed: null }
          renderDetail(target)
        },
      }))
    }
  }
  return sectionNode(t("machines.connection"), children)
}

function rolesSection(state) {
  const machine = state.machine
  const children = []
  if (machine.associatedRoles.length === 0) {
    children.push(el("p", "machine-detail-note", t("machines.no-roles-use-this-machine-yet")))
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
  return sectionNode(t("machines.linked-role"), children)
}

function auditSection(state) {
  const audit = state.audit
  const section = el("section", "machine-detail-section")
  const head = el("div", "machine-detail-section-head")
  head.append(el("h3", "machine-detail-section-title", t("machines.audit")))
  if (audit.loaded && audit.total > 0) head.append(el("span", "machine-audit-count", t("machines.audit-count-0", [audit.total])))
  section.append(head)
  if (audit.loading && !audit.loaded) {
    section.append(el("p", "machine-detail-note", t("machines.loading-audit")))
    return section
  }
  if (audit.error !== "") {
    section.append(el("p", "panel-note is-fail", t("machines.failed-to-load-audit-0", [audit.error])))
  }
  if (audit.items.length === 0) {
    if (audit.error === "" && audit.loaded) section.append(el("p", "machine-detail-note", t("machines.no-audit-records-yet")))
    return section
  }
  const expanded = audit.expanded === true
  const visible = expanded ? audit.items : audit.items.slice(0, AUDIT_DEFAULT_VISIBLE)
  const list = el("ul", "machine-audit-list")
  list.id = "machine-audit-list"
  const deferredVirtual = expanded && visible.length > AUDIT_VIRTUAL_THRESHOLD
  if (!deferredVirtual) {
    for (const item of visible) list.append(auditRowNode(item))
  }
  section.append(list)
  if (audit.total > AUDIT_DEFAULT_VISIBLE || expanded) {
    const toggle = el("button", "machine-btn machine-btn-quiet machine-audit-toggle")
    toggle.type = "button"
    toggle.setAttribute("aria-controls", "machine-audit-list")
    toggle.setAttribute("aria-expanded", expanded ? "true" : "false")
    toggle.setAttribute("aria-busy", audit.loadingMore ? "true" : "false")
    toggle.textContent = audit.loadingMore ? t("iui.loading") : expanded ? t("machines.collapse-audit") : t("machines.show-all-audit-0", [audit.total])
    toggle.addEventListener("click", () => void toggleAudit(state))
    section.append(toggle)
  }
  return section
}

function destroyAuditVirtual(state) {
  if (state.auditVirtual) {
    state.auditVirtual.destroy()
    state.auditVirtual = null
  }
}

function mountAuditVirtual(state, host) {
  destroyAuditVirtual(state)
  const audit = state.audit
  if (!audit.expanded || audit.items.length <= AUDIT_VIRTUAL_THRESHOLD) return
  const list = host.querySelector("#machine-audit-list")
  if (list === null) return
  const virtual = createVirtualList({
    host: list,
    scroller: null,
    threshold: AUDIT_VIRTUAL_THRESHOLD,
    overscan: 6,
    estimateHeight: 48,
    keyOf: (item, index) => `${item && item.id !== undefined && item.id !== null ? String(item.id) : "audit"}-${index}`,
    renderItem: (item) => auditRowNode(item),
  })
  state.auditVirtual = virtual
  virtual.sync(audit.items, { reset: true, immediate: true })
}

async function toggleAudit(state) {
  const audit = state.audit
  if (audit.loadingMore) return
  if (audit.expanded) {
    audit.expanded = false
    audit.error = ""
    renderDetail(state)
    return
  }
  audit.expanded = true
  audit.error = ""
  if (audit.items.length >= audit.total) {
    renderDetail(state)
    return
  }
  audit.loadingMore = true
  renderDetail(state)
  try {
    const all = await fetchAllAudit(state.id)
    if (detail !== state) return
    state.audit = { ...state.audit, items: all.items, total: all.total, loaded: true, loading: false, loadingMore: false, error: "" }
    renderDetail(state)
  } catch (error) {
    if (detail !== state) return
    state.audit = { ...state.audit, expanded: false, loadingMore: false, error: messageOf(error) }
    renderDetail(state)
  }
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
  const terminal = el("button", "machine-btn machine-detail-terminal", t("terminal.terminal"))
  terminal.type = "button"
  terminal.disabled = state.busy !== ""
  terminal.addEventListener("click", () => { void import("./terminal.js").then((mod) => mod.openMachineTerminal(machine)) })
  actions.append(terminal)
  const test = el("button", "machine-btn machine-detail-test", t("machines.test-connection"))
  test.type = "button"
  test.disabled = state.busy !== ""
  test.addEventListener("click", () => void runTest(state))
  actions.append(test)
  if (isRemoteMachine(machine)) {
    const disabled = machine.policy.disabled || machine.state === "disabled"
    const toggle = el("button", "machine-btn machine-detail-toggle", disabled ? t("capabilities.enable") : t("machines.disable"))
    toggle.type = "button"
    toggle.disabled = state.busy !== ""
    toggle.addEventListener("click", () => void toggleDisabled(state, !disabled))
    const edit = el("button", "machine-btn machine-detail-edit", state.editing ? t("machines.done-editing") : t("machines.edit"))
    edit.type = "button"
    edit.disabled = state.busy !== ""
    edit.addEventListener("click", () => openEdit(state))
    const remove = el("button", "machine-btn machine-detail-delete", t("capabilities.delete-2"))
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

function deleteConfirm(state) {
  if (!state.confirmingDelete) return null
  const box = el("div", "machine-delete-confirm")
  box.append(el("span", "machine-delete-text", t("machines.delete-this-machine-role-references-or-runni")))
  const cancel = el("button", "machine-btn machine-btn-quiet", t("capabilities.cancel"))
  cancel.type = "button"
  cancel.addEventListener("click", () => {
    state.confirmingDelete = false
    renderDetail(state)
  })
  const confirm = el("button", "machine-btn machine-btn-danger", t("capabilities.delete"))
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
  stopForwardsPolling(state)
  state.forwardsNode = null
  const active = typeof document === "undefined" ? null : document.activeElement
  const restoreAuditFocus = Boolean(active && active.classList && active.classList.contains("machine-audit-toggle"))
  const wrap = el("div", "machine-detail")
  wrap.append(headerNode(state))
  if (state.confirmingDelete) wrap.append(deleteConfirm(state))
  if (state.editing) {
    wrap.append(machineEditForm(state, {
      render: renderDetail,
      saveEdit,
      closeEdit: closeEditForm,
    }))
  }
  wrap.append(connectionSection(state))
  if (isRemoteMachine(state.machine)) {
    state.forwardsNode = machineForwardsSection(state, {
      refreshAudit: () => void refreshAudit(state),
      isActive: () => detail === state,
    })
    wrap.append(state.forwardsNode)
  }
  wrap.append(rolesSection(state))
  wrap.append(auditSection(state))
  destroyAuditVirtual(state)
  fill(host, [wrap])
  mountAuditVirtual(state, host)
  if (restoreAuditFocus) {
    const next = host.querySelector(".machine-audit-toggle")
    if (next && typeof next.focus === "function") next.focus({ preventScroll: true })
  }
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
  const title = machineNameOf(machine) || machine.name || t("focus.local-machine")
  setDetailTitle(title)
}

async function loadAudit(state) {
  const expanded = state.audit.expanded === true
  state.audit.loading = true
  try {
    let items = []
    let total = 0
    if (expanded) {
      const all = await fetchAllAudit(state.id)
      items = all.items
      total = all.total
    } else {
      const payload = auditPayload(await request(machineAuditPath(state.id, AUDIT_DEFAULT_VISIBLE, 0)))
      items = payload.items
      total = payload.total
    }
    if (detail !== state) return
    state.audit = { ...state.audit, items, total, loaded: true, loading: false, loadingMore: false, error: "" }
  } catch (error) {
    if (detail !== state) return
    state.audit = { ...state.audit, loading: false, error: messageOf(error) }
  }
}

async function loadDetail(state) {
  try {
    const [raw, audit] = await Promise.all([
      request(machinePath(state.id)),
      request(machineAuditPath(state.id, AUDIT_DEFAULT_VISIBLE, 0)).then((data) => ({ data, error: "" })).catch((error) => ({ data: null, error: messageOf(error) })),
    ])
    if (detail !== state) return
    const machine = normalizeMachine(raw)
    state.machine = machine
    hooks.applyMachine(machine)
    const payload = auditPayload(audit.data)
    state.audit = { ...state.audit, items: payload.items, total: payload.total, loaded: true, loading: false, loadingMore: false, error: audit.error }
    setDetailTitle(machineNameOf(machine) || machine.name || t("focus.local-machine"))
    renderDetail(state)
  } catch (error) {
    if (detail !== state) return
    if (state.machine) {
      state.audit = { ...state.audit, items: [], total: 0, loaded: true, loading: false, loadingMore: false, error: messageOf(error) }
      renderDetail(state)
      return
    }
    renderDetailError(host(), t("machines.failed-to-load-machine-details-0", [messageOf(error)]), () => void openMachineDetail(state.id))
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
  const retry = el("button", "machine-btn", t("boot.retry"))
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
    if (detail) stopForwardsPolling(detail)
    if (detail) destroyAuditVirtual(detail)
    detail = null
  }, machine ? machine.name : t("focus.machine"))
  if (!opened) return false
  const state = detailState(key, machine)
  stopForwardsPolling(detail)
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
  void fetchLocalSshStatus().then((status) => {
    if (detail !== state) return
    state.localSshStatus = status
    const node = byId("machine-credential-local-status")
    if (!node) return
    node.hidden = state.credentialType !== "local" || !status
    node.textContent = status ? localSshHintText(status) : ""
    node.dataset.localAvailable = status && status.available ? "true" : "false"
  })
  void fetchSshAgentStatus().then((status) => {
    if (detail !== state) return
    state.agentStatus = status
    const node = byId("machine-credential-agent-status")
    if (!node) return
    node.hidden = state.credentialType !== "agent"
    node.textContent = sshAgentHintText(status)
    node.dataset.agentAvailable = status.available ? "true" : "false"
  })
  return true
}

async function runTest(state) {
  if (state.busy !== "") return
  state.busy = "test"
  state.error = ""
  state.status = t("machines.testing-connection")
  renderDetail(state)
  try {
    const result = await request(`${machinePath(state.id)}/test`, { method: "POST" })
    if (detail !== state) return
    state.test = result && typeof result === "object" ? result : null
    state.busy = ""
    state.status = result && result.ok ? t("machines.connection-ok") : t("machines.test-failed")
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
    state.error = t("machines.connection-test-failed-0", [messageOf(error)])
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
    state.status = t("machines.host-key-trusted")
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
    state.error = t("machines.trust-failed-0", [messageOf(error)])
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
    state.status = disabled ? t("machines.machine-disabled") : t("machines.machine-enabled")
    renderDetail(state)
    void refreshAudit(state)
  } catch (error) {
    if (detail !== state) return
    state.busy = ""
    state.error = t("capabilities.operation-failed-0", [messageOf(error)])
    renderDetail(state)
  }
}

function closeEditForm(state) {
  if (state.editAbort) state.editAbort.abort()
  if (state.busy === "edit-test") state.busy = ""
  state.editDraftTest = { ...state.editDraftTest, seq: state.editDraftTest.seq + 1, result: null, error: "", confirmed: null }
  state.editing = false
  state.draft = null
  renderDetail(state)
}

function openEdit(state) {
  if (state.editing) {
    closeEditForm(state)
    return
  }
  const machine = state.machine
  state.editing = true
  state.credentialOpen = false
  state.confirmingDelete = false
  state.error = ""
  if (state.editAbort) state.editAbort.abort()
  state.editDraftTest = { ...state.editDraftTest, seq: state.editDraftTest.seq + 1, result: null, error: "", confirmed: null }
  state.draft = {
    name: machine.name,
    host: machine.host || "",
    port: String(machine.port || 22),
    username: machine.username || "",
    ...proxyFieldsFrom(machine.proxy),
    tags: machine.tags.join(", "),
    error: "",
  }
  renderDetail(state)
}

async function saveEdit(state) {
  if (state.busy !== "" || !state.draft || detail !== state) return
  const draft = state.draft
  const problem = editDraftProblem(draft)
  if (problem !== "") {
    draft.error = problem
    renderDetail(state)
    return
  }
  state.busy = "save"
  draft.error = ""
  renderDetail(state)
  try {
    const raw = await request(machinePath(state.id), {
      method: "PATCH",
      body: {
        name: String(draft.name || "").trim(),
        host: String(draft.host || "").trim(),
        port: Number.parseInt(String(draft.port || "").trim(), 10),
        username: String(draft.username || "").trim(),
        tags: parseTagInput(draft.tags),
        proxy: proxyPayload(draft) ?? { type: "none" },
      },
    })
    if (detail !== state) return
    state.busy = ""
    state.editing = false
    state.draft = null
    applyMachine(state, raw)
    state.status = t("machines.saved")
    renderDetail(state)
    void refreshAudit(state)
  } catch (error) {
    if (detail !== state) return
    state.busy = ""
    draft.error = t("capabilities.save-failed-0", [messageOf(error)])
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
    toast(t("machines.machine-deleted"))
    closeDetail()
  } catch (error) {
    if (detail !== state) return
    state.busy = ""
    const reasons = conflictReasons(error)
    const suffix = reasons.length > 0 ? t("format.colonSuffix", [reasons.join(t("format.clauseSeparator"))]) : ""
    state.error = t("machines.delete-failed-0-1", [messageOf(error), suffix])
    renderDetail(state)
  }
}

async function saveCredential(state, select, keyBox, errorNode) {
  if (state.busy !== "") return
  const privateKey = keyBox.value
  const type = select.value === "key" ? "key" : select.value === "agent" ? "agent" : "local"
  if (type === "key" && privateKey.trim() === "") {
    state.credentialError = t("machines.paste-your-ssh-private-key")
    errorNode.hidden = false
    errorNode.textContent = state.credentialError
    return
  }
  state.busy = "credential"
  state.credentialError = ""
  renderDetail(state)
  try {
    const body = type === "key" ? { type: "key", privateKey } : type === "agent" ? { type: "agent" } : { type: "local" }
    const raw = await request(`${machinePath(state.id)}/credential`, { method: "POST", body })
    keyBox.value = ""
    state.credentialDraftKey = ""
    if (detail !== state) return
    state.busy = ""
    state.credentialOpen = false
    applyMachine(state, raw)
    state.status = t("machines.credentials-updated")
    renderDetail(state)
    void refreshAudit(state)
  } catch (error) {
    keyBox.value = ""
    state.credentialDraftKey = ""
    if (detail !== state) return
    state.busy = ""
    state.credentialError = t("machines.failed-to-update-credentials-0", [messageOf(error)])
    state.error = ""
    renderDetail(state)
  }
}

export { configureMachineDetail, machineDetailSkeleton }
