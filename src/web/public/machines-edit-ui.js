import { t } from "./i18n.js"
import { messageOf } from "./api.js"
import { el } from "./web-utils.js"
import { draftRootsPayload, draftRootsProblem, draftTestPanel, matchesConfirmed, requestDraftTest } from "./machines-draft-test.js"

function focusDraftControl(selector) {
  if (typeof document === "undefined") return
  const node = document.querySelector(selector)
  if (node && typeof node.focus === "function" && !node.disabled) node.focus()
}

function editInput(className, value, ariaLabel, maxLength) {
  const input = el("input", `machines-input ${className}`)
  input.type = "text"
  input.value = value
  input.placeholder = className === "machine-edit-default-root" ? "/srv/app" : ""
  input.autocomplete = "off"
  input.spellcheck = false
  if (ariaLabel) input.setAttribute("aria-label", ariaLabel)
  if (maxLength) input.maxLength = maxLength
  return input
}

export function editDraftProblem(draft) {
  const host = String(draft.host || "").trim()
  const username = String(draft.username || "").trim()
  const port = Number.parseInt(String(draft.port || "").trim(), 10)
  if (host === "") return t("machines.enter-a-host-address")
  if (username === "") return t("machines.enter-a-username")
  if (!Number.isInteger(port) || port < 1 || port > 65535) return t("machines.port-must-be-an-integer-from-1-to-65535")
  return draftRootsProblem(draft.roots, draft.defaultRoot)
}

function editPayloadOf(state) {
  const draft = state.draft
  return {
    machineId: state.id,
    host: String(draft.host || "").trim(),
    port: Number.parseInt(String(draft.port || "").trim(), 10),
    username: String(draft.username || "").trim(),
    roots: draftRootsPayload(draft.roots),
    defaultRoot: String(draft.defaultRoot || "").trim(),
  }
}

function bindEditInput(input, draft, key) {
  input.addEventListener("input", () => {
    draft[key] = input.value
  })
}

function editRootRow(root, draft, index, onRemove, syncRows) {
  const row = el("div", "machine-root-row")
  const pathInput = editInput("machine-root-path", root.path, t("machines.remote-directory"))
  pathInput.placeholder = "/srv/app"
  const access = el("select", "machines-input machines-select machine-root-access")
  access.setAttribute("aria-label", t("machines.access-permissions"))
  for (const value of ["rw", "ro"]) {
    const option = el("option", null, value)
    option.value = value
    access.append(option)
  }
  access.value = root.access === "ro" ? "ro" : "rw"
  const label = editInput("machine-root-label", root.label || "", t("machines.directory-labels"), 80)
  label.placeholder = t("machines.tags-optional")
  pathInput.addEventListener("input", () => {
    draft.roots[index].path = pathInput.value
  })
  access.addEventListener("change", () => {
    draft.roots[index].access = access.value === "ro" ? "ro" : "rw"
  })
  label.addEventListener("input", () => {
    draft.roots[index].label = label.value
  })
  const remove = el("button", "machine-btn machine-root-remove", t("machines.remove"))
  remove.type = "button"
  remove.addEventListener("click", () => {
    syncRows()
    draft.roots.splice(index, 1)
    if (draft.roots.length === 0) draft.roots.push({ path: "", access: "rw", label: "" })
    onRemove()
  })
  row.append(pathInput, access, label, remove)
  return { row, pathInput, access, label }
}

function buildRootEditor(draft, rerender, rootRefs) {
  const wrap = el("div", "machine-root-editor")
  const syncRows = () => {
    rootRefs.forEach((built, at) => {
      const root = draft.roots[at]
      if (!root) return
      root.path = built.pathInput.value
      root.access = built.access.value === "ro" ? "ro" : "rw"
      root.label = built.label.value
    })
  }
  draft.roots.forEach((root, index) => {
    const built = editRootRow(root, draft, index, rerender, syncRows)
    rootRefs.push(built)
    wrap.append(built.row)
  })
  const add = el("button", "machine-btn machine-root-add", t("machines.add-directory"))
  add.type = "button"
  add.addEventListener("click", () => {
    syncRows()
    draft.roots.push({ path: "", access: "rw", label: "" })
    rerender()
  })
  wrap.append(add)
  return wrap
}

function syncEditDraft(draft, fields, rootRefs) {
  draft.name = fields.name.value
  draft.host = fields.host.value
  draft.port = fields.port.value
  draft.username = fields.username.value
  draft.tags = fields.tags.value
  draft.defaultRoot = fields.defaultInput.value
  rootRefs.forEach((built, index) => {
    const root = draft.roots[index]
    if (!root) return
    root.path = built.pathInput.value
    root.access = built.access.value === "ro" ? "ro" : "rw"
    root.label = built.label.value
  })
  return draft
}

async function runEditDraftTest(state, actions, confirmFingerprint = "") {
  if (state.busy !== "" || !state.editing || !state.draft) return
  const problem = editDraftProblem(state.draft)
  if (problem !== "") {
    state.editDraftTest = { ...state.editDraftTest, seq: state.editDraftTest.seq + 1, error: problem, result: null }
    actions.render(state)
    focusDraftControl(".machine-edit-test")
    return
  }
  const payload = editPayloadOf(state)
  if (confirmFingerprint !== "") {
    state.editDraftTest.confirmed = { host: payload.host, port: payload.port, fingerprint: confirmFingerprint }
  }
  if (matchesConfirmed(state.editDraftTest.confirmed, payload)) payload.hostKeyFingerprint = state.editDraftTest.confirmed.fingerprint
  const seq = state.editDraftTest.seq + 1
  state.editDraftTest = { ...state.editDraftTest, seq, error: "", result: null }
  if (state.editAbort) state.editAbort.abort()
  state.editAbort = new AbortController()
  const signal = state.editAbort.signal
  state.busy = "edit-test"
  actions.render(state)
  try {
    const result = await requestDraftTest(payload, signal)
    if (state.editDraftTest.seq !== seq || !state.editing) return
    state.editDraftTest.result = result && typeof result === "object" ? result : null
  } catch (error) {
    if (state.editDraftTest.seq !== seq || !state.editing) return
    state.editDraftTest.error = signal.aborted ? t("machines.draft-test-cancelled") : t("machines.connection-test-failed-0", [messageOf(error)])
  } finally {
    if (state.editDraftTest.seq === seq) {
      state.busy = ""
      if (state.editing) {
        actions.render(state)
        focusDraftControl(".machine-edit-test")
      }
    }
  }
}

export function machineEditForm(state, actions) {
  const draft = state.draft
  if (!draft) return null
  const form = el("form", "machine-edit-form")
  form.setAttribute("novalidate", "")
  const fields = {
    name: editInput("machine-edit-name", draft.name, t("machines.machine-name"), 80),
    host: editInput("machine-edit-host", draft.host || "", t("machines.host-address"), 255),
    port: editInput("machine-edit-port", String(draft.port || 22), t("machines.port"), 5),
    username: editInput("machine-edit-username", draft.username || "", t("machines.username"), 64),
    tags: editInput("machine-edit-tags", draft.tags, t("machines.tags")),
    defaultInput: editInput("machine-edit-default-root", draft.defaultRoot, t("machines.default-directory"), 4096),
  }
  fields.defaultInput.placeholder = "/srv/app"
  fields.tags.placeholder = "dev, staging"
  bindEditInput(fields.name, draft, "name")
  bindEditInput(fields.host, draft, "host")
  bindEditInput(fields.port, draft, "port")
  bindEditInput(fields.username, draft, "username")
  bindEditInput(fields.tags, draft, "tags")
  bindEditInput(fields.defaultInput, draft, "defaultRoot")
  const rootRefs = []
  const rootEditor = buildRootEditor(draft, () => actions.render(state), rootRefs)
  const pairs = [
    [t("capabilities.name"), fields.name],
    [t("machines.host-address"), fields.host],
    [t("machines.port"), fields.port],
    [t("machines.username"), fields.username],
    [t("machines.tags-comma-separated"), fields.tags],
  ]
  for (const [label, input] of pairs) form.append(el("label", "machine-edit-field", label), input)
  form.append(el("span", "machine-edit-field", t("machines.directories-permissions")), rootEditor)
  form.append(el("label", "machine-edit-field", t("machines.default-directory")), fields.defaultInput)
  const error = el("p", "panel-note is-fail machine-edit-error")
  error.setAttribute("role", "alert")
  error.hidden = draft.error === ""
  error.textContent = draft.error || ""
  const testNode = draftTestPanel({
    result: state.editDraftTest.result,
    error: state.editDraftTest.error,
    busy: state.busy === "edit-test",
    onConfirm: (fingerprint) => void runEditDraftTest(state, actions, fingerprint),
  })
  if (testNode) form.append(testNode)
  const test = el("button", "machine-btn machine-edit-test", state.busy === "edit-test" ? t("machines.testing") : t("machines.test-connection"))
  test.type = "button"
  test.disabled = state.busy !== ""
  test.addEventListener("click", () => {
    syncEditDraft(draft, fields, rootRefs)
    void runEditDraftTest(state, actions)
  })
  const save = el("button", "machine-btn machine-btn-primary", t("capabilities.save"))
  save.type = "submit"
  save.disabled = state.busy !== ""
  const cancel = el("button", "machine-btn", t("capabilities.cancel"))
  cancel.type = "button"
  cancel.addEventListener("click", () => {
    syncEditDraft(draft, fields, rootRefs)
    actions.closeEdit(state)
  })
  const actionsRow = el("div", "machine-detail-actions")
  actionsRow.append(cancel, test, save)
  form.append(error, actionsRow)
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    syncEditDraft(draft, fields, rootRefs)
    void actions.saveEdit(state)
  })
  return form
}

function credentialFields(state, actions) {
  const select = el("select", "machines-input machines-select", null)
  select.id = "machine-credential-type"
  select.setAttribute("aria-label", t("machines.credential-type"))
  for (const [value, label] of [["agent", t("machines.use-local-ssh-agent")], ["key", t("machines.import-private-key")]]) {
    const option = el("option", null, label)
    option.value = value
    select.append(option)
  }
  select.value = state.credentialType
  const keyBox = el("textarea", "machines-input machines-key-input")
  keyBox.id = "machine-credential-key"
  keyBox.setAttribute("aria-label", t("machines.ssh-private-key"))
  keyBox.rows = 4
  keyBox.placeholder = t("machines.paste-ssh-private-key-not-shown-again-after")
  keyBox.spellcheck = false
  keyBox.autocomplete = "off"
  keyBox.hidden = state.credentialType !== "key"
  keyBox.value = state.credentialDraftKey || ""
  select.addEventListener("change", () => {
    state.credentialType = select.value === "key" ? "key" : "agent"
    keyBox.hidden = state.credentialType !== "key"
    if (state.credentialType !== "key") {
      keyBox.value = ""
      state.credentialDraftKey = ""
    }
    state.credentialDraftTest = { ...state.credentialDraftTest, seq: state.credentialDraftTest.seq + 1, result: null, error: "", confirmed: null }
    actions.render(state)
  })
  keyBox.addEventListener("input", () => {
    state.credentialDraftKey = keyBox.value
  })
  return { select, keyBox }
}

async function runCredentialDraftTest(state, actions, confirmFingerprint = "") {
  if (state.busy !== "" || !state.credentialOpen) return
  const type = state.credentialType === "key" ? "key" : "agent"
  const privateKey = String(state.credentialDraftKey || "")
  if (type === "key" && privateKey.trim() === "") {
    state.credentialDraftTest = { ...state.credentialDraftTest, seq: state.credentialDraftTest.seq + 1, error: t("machines.paste-your-ssh-private-key"), result: null }
    actions.render(state)
    focusDraftControl(".machine-credential-test")
    return
  }
  const payload = { machineId: state.id, auth: type === "key" ? { type: "key", privateKey } : { type: "agent" } }
  const host = state.machine && state.machine.host ? state.machine.host : ""
  const port = state.machine && state.machine.port ? state.machine.port : 22
  if (confirmFingerprint !== "") {
    state.credentialDraftTest.confirmed = { host, port, fingerprint: confirmFingerprint }
  }
  if (matchesConfirmed(state.credentialDraftTest.confirmed, { host, port })) {
    payload.hostKeyFingerprint = state.credentialDraftTest.confirmed.fingerprint
  }
  const seq = state.credentialDraftTest.seq + 1
  state.credentialDraftTest = { ...state.credentialDraftTest, seq, error: "", result: null }
  if (state.credentialAbort) state.credentialAbort.abort()
  state.credentialAbort = new AbortController()
  const signal = state.credentialAbort.signal
  state.busy = "credential-test"
  actions.render(state)
  try {
    const result = await requestDraftTest(payload, signal)
    if (state.credentialDraftTest.seq !== seq || !state.credentialOpen) return
    state.credentialDraftTest.result = result && typeof result === "object" ? result : null
  } catch (error) {
    if (state.credentialDraftTest.seq !== seq || !state.credentialOpen) return
    state.credentialDraftTest.error = signal.aborted ? t("machines.draft-test-cancelled") : t("machines.connection-test-failed-0", [messageOf(error)])
  } finally {
    if (state.credentialDraftTest.seq === seq) {
      state.busy = ""
      if (state.credentialOpen) {
        actions.render(state)
        focusDraftControl(".machine-credential-test")
      }
    }
  }
}

export function machineCredentialForm(state, actions) {
  const box = el("div", "machine-credential-form")
  const fields = credentialFields(state, actions)
  const error = el("p", "panel-note is-fail machine-credential-error")
  error.setAttribute("role", "alert")
  error.hidden = state.credentialError === ""
  error.textContent = state.credentialError
  const testNode = draftTestPanel({
    result: state.credentialDraftTest.result,
    error: state.credentialDraftTest.error,
    busy: state.busy === "credential-test",
    onConfirm: (fingerprint) => void runCredentialDraftTest(state, actions, fingerprint),
  })
  const save = el("button", "machine-btn machine-btn-primary", t("machines.save-credentials"))
  save.type = "button"
  save.disabled = state.busy !== ""
  save.addEventListener("click", () => void actions.saveCredential(state, fields.select, fields.keyBox, error))
  const test = el("button", "machine-btn machine-credential-test", state.busy === "credential-test" ? t("machines.testing") : t("machines.test-connection"))
  test.type = "button"
  test.disabled = state.busy !== ""
  test.addEventListener("click", () => void runCredentialDraftTest(state, actions))
  const cancel = el("button", "machine-btn", t("capabilities.cancel"))
  cancel.type = "button"
  cancel.addEventListener("click", () => actions.closeCredential(state))
  const actionsRow = el("div", "machine-detail-actions")
  actionsRow.append(cancel, test, save)
  box.append(fields.select, fields.keyBox, error)
  if (testNode) box.append(testNode)
  box.append(actionsRow)
  return box
}
