import { t } from "./i18n.js"
import { messageOf, request, toast } from "./api.js"
import { formatDuration } from "./time-format.js"
import { clearLoading } from "./skeleton.js"
import { paintTriggerDetailSkeleton } from "./triggers-skeleton.js"
import { closeDetail, openDetail, setDetailTitle } from "./work.js"
import { el, fill, retryButton, setBusy } from "./web-utils.js"
import {
  GRACE_MAX_MS,
  KIND_OPTIONS,
  PREVIEW_DEBOUNCE_MS,
  TRIGGERS_API,
  focusLinkEl,
  formatInZone,
  isRecord,
  kindOption,
  loadTrigger,
  normalizeRun,
  normalizeTrigger,
  presetsFor,
  presetValueOf,
  showRunResult,
  skipReasonText,
  statusLabel,
  text,
  triggerActionRequest,
  triggerRunRequest,
} from "./triggers-core.js"

let detail = null

const hooks = { applyTrigger: () => {}, removeTrigger: () => {}, triggerById: () => null }

export function configureTriggerDetail(next) {
  if (!isRecord(next)) return
  if (typeof next.applyTrigger === "function") hooks.applyTrigger = next.applyTrigger
  if (typeof next.removeTrigger === "function") hooks.removeTrigger = next.removeTrigger
  if (typeof next.triggerById === "function") hooks.triggerById = next.triggerById
}

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

export function blankForm() {
  return { name: "", kind: "cron", expr: "", timezone: "", title: "", goal: "", stages: "", role: "", machine: "", repo: "", cwd: "", token_budget: "", max_steps: "", overlap: "skip", catch_up: "skip", grace_ms: "3600000", max_runs_per_day: "", notify_failures: true }
}

export function formFromItem(item) {
  const template = item.template
  return {
    name: item.name, kind: item.kind, expr: item.expr, timezone: item.timezoneInherited ? "" : item.timezone,
    title: template.title, goal: template.goal, stages: template.stages.join(", "), role: text(template.role), machine: text(template.machine), repo: text(template.repo), cwd: text(template.cwd),
    token_budget: typeof template.tokenBudget === "number" ? String(template.tokenBudget) : "", max_steps: typeof template.maxSteps === "number" ? String(template.maxSteps) : "",
    overlap: item.overlap, catch_up: item.catchUp, grace_ms: typeof item.graceMs === "number" ? String(item.graceMs) : "3600000",
    max_runs_per_day: typeof item.maxRunsPerDay === "number" ? String(item.maxRunsPerDay) : "", notify_failures: item.notifyFailures !== false,
  }
}

function createDetailState(key, mode, item) {
  const base = item ?? null
  return {
    key, mode, item: base, kind: base ? base.kind : "cron", form: base ? formFromItem(base) : blankForm(),
    checks: base && Array.isArray(base.template.checks) ? base.template.checks : [], deployRequired: Boolean(base && base.template.deployRequired),
    runs: [], preview: { runs: [], timezone: base ? base.timezone : "", error: "", loading: false, loaded: false },
    previewSeq: 0, previewTimer: 0, saving: false, deleting: false, toggling: false, running: false, confirming: false, historyLoading: false, error: "", refs: {},
  }
}

function hydrateDetail(state, item) {
  state.item = item
  state.kind = item.kind
  state.form = formFromItem(item)
  state.checks = Array.isArray(item.template.checks) ? item.template.checks : []
  state.deployRequired = item.template.deployRequired === true
  state.preview = { runs: [], timezone: item.timezone, error: "", loading: false, loaded: false }
}

function cancelPreview(state) {
  if (!state) return
  state.previewSeq += 1
  if (state.previewTimer) {
    clearTimeout(state.previewTimer)
    state.previewTimer = 0
  }
}

function renderDetailError(host, message, onRetry) {
  clearLoading(host)
  const box = el("div", "trig-form-status")
  const line = el("p", "panel-note is-fail trig-state-fail")
  line.setAttribute("role", "alert")
  line.append(el("span", null, message), retryButton(onRetry))
  box.append(line)
  fill(host, [box])
}

function effectiveTimezoneText(state) {
  const raw = state.form.timezone.trim()
  if (raw !== "") return t("triggers.effective-time-zone-0", [raw])
  const fromPreview = state.preview.timezone
  if (fromPreview !== "") return t("triggers.effective-timezone-0-inherits-global", [fromPreview])
  if (state.item && state.item.timezone) return t("triggers.effective-timezone-0-inherits-global", [state.item.timezone])
  return t("triggers.effective-time-zone-inherit-global-settings")
}

function paintEffectiveTz(state) {
  if (state.refs.tzEffective) state.refs.tzEffective.textContent = effectiveTimezoneText(state)
}

function fieldShell(labelText, nodes, hint) {
  const field = el("div", "trig-field")
  field.append(el("span", "trig-label", labelText))
  for (const node of nodes) field.append(node)
  if (hint) field.append(el("span", "trig-hint", hint))
  return field
}

function createInput(state, name, options = {}) {
  const control = options.multiline ? el("textarea", options.className ? `trig-input ${options.className}` : "trig-input") : el("input", options.className ? `trig-input ${options.className}` : "trig-input")
  if (options.multiline) control.rows = options.rows ?? 4
  else {
    control.type = options.type ?? "text"
    control.autocomplete = "off"
  }
  control.spellcheck = false
  control.name = name
  control.setAttribute("name", name)
  control.value = state.form[name] ?? ""
  control.placeholder = options.placeholder ?? ""
  if (options.maxLength) control.maxLength = options.maxLength
  if (options.type === "number") {
    if (options.min !== undefined) {
      control.min = String(options.min)
      control.setAttribute("min", String(options.min))
    }
    if (options.max !== undefined) {
      control.max = String(options.max)
      control.setAttribute("max", String(options.max))
    }
  }
  const sync = () => {
    state.form[name] = control.value
    control.classList.remove("is-invalid")
    if (typeof options.onInput === "function") options.onInput()
  }
  control.addEventListener("input", sync)
  control.addEventListener("change", sync)
  state.refs[name] = control
  return control
}

function createSelect(state, name, options, onChange) {
  const select = el("select", "trig-input trig-select")
  select.name = name
  select.setAttribute("name", name)
  for (const spec of options) {
    const option = el("option", null, spec.label)
    option.value = spec.value
    select.append(option)
  }
  select.value = state.form[name] ?? options[0].value
  select.addEventListener("change", () => {
    state.form[name] = select.value
    if (typeof onChange === "function") onChange()
  })
  state.refs[name] = select
  return select
}

function setFormError(state, message) {
  state.error = message === undefined || message === null ? "" : String(message)
  const node = state.refs.error
  if (!node) return
  node.hidden = state.error === ""
  node.textContent = state.error
}

function buildKindField(state) {
  const wrap = el("div", "trig-field")
  wrap.append(el("span", "trig-label", t("capabilities.type")))
  const seg = el("div", "trig-seg")
  seg.setAttribute("role", "group")
  seg.setAttribute("aria-label", t("triggers.trigger-type"))
  for (const spec of KIND_OPTIONS) {
    const active = spec.value === state.kind
    const button = el("button", active ? "trig-seg-btn trig-kind-btn is-active" : "trig-seg-btn trig-kind-btn", spec.label)
    button.type = "button"
    button.dataset.triggerKind = spec.value
    button.setAttribute("aria-pressed", active ? "true" : "false")
    button.addEventListener("click", () => switchKind(state, spec.value))
    seg.append(button)
  }
  wrap.append(seg)
  return wrap
}

function applyPreset(state, spec) {
  const value = presetValueOf(spec)
  state.form.expr = value
  if (state.refs.expr) {
    state.refs.expr.value = value
    state.refs.expr.classList.remove("is-invalid")
  }
  setFormError(state, "")
  void runPreview(state)
}

function buildExprField(state) {
  const option = kindOption(state.kind)
  const input = createInput(state, "expr", { placeholder: option.placeholder, onInput: () => schedulePreview(state, false) })
  const presets = el("div", "trig-presets")
  for (const spec of presetsFor(state.kind)) {
    const button = el("button", "trig-preset", spec.label)
    button.type = "button"
    button.dataset.trigPreset = String(presetValueOf(spec))
    button.addEventListener("click", () => applyPreset(state, spec))
    presets.append(button)
  }
  return fieldShell(t("triggers.expression"), [input, presets], option.hint)
}

function buildTimezoneField(state) {
  const input = createInput(state, "timezone", { placeholder: t("triggers.leave-blank-to-inherit-global-e-g-asia-shang"), onInput: () => { paintEffectiveTz(state); schedulePreview(state, false) } })
  const effective = el("span", "trig-tz")
  state.refs.tzEffective = effective
  effective.textContent = effectiveTimezoneText(state)
  return fieldShell(t("triggers.timezone"), [input, effective], t("triggers.leave-blank-to-use-the-global-timezone-setti"))
}

function buildBasicSection(state) {
  const section = el("section", "trig-section")
  section.append(el("h3", "trig-section-title", t("triggers.basic-info")))
  section.append(fieldShell(t("capabilities.name"), [createInput(state, "name", { placeholder: t("triggers.e-g-daily-check"), maxLength: 120 })]))
  section.append(buildKindField(state), buildExprField(state), buildTimezoneField(state))
  return section
}

function buildTemplateSection(state) {
  const section = el("section", "trig-section")
  section.append(el("h3", "trig-section-title", t("triggers.focus-template")))
  section.append(
    fieldShell(t("iui.title"), [createInput(state, "title", { placeholder: t("triggers.focus-title") })]),
    fieldShell(t("focus.goal"), [createInput(state, "goal", { multiline: true, rows: 4, placeholder: t("triggers.goal-and-acceptance-criteria-for-the-focus"), className: "trig-textarea" })]),
    fieldShell(t("focus.stage"), [createInput(state, "stages", { placeholder: t("triggers.check-summarize") })], t("triggers.2-6-stages-separated-by-commas")),
    fieldShell(t("focus.role"), [createInput(state, "role", { placeholder: t("triggers.optional-role-name-or-id") })]),
    fieldShell(t("focus.machine"), [createInput(state, "machine", { placeholder: t("triggers.optional-machine-id-or-name") })], t("triggers.optional-machine-hint")),
    fieldShell(t("triggers.repository"), [createInput(state, "repo", { placeholder: t("triggers.optional-repository-path-or-url") })]),
    fieldShell(t("capabilities.working-directory"), [createInput(state, "cwd", { placeholder: t("triggers.optional-working-directory") })]),
    fieldShell("token_budget", [createInput(state, "token_budget", { type: "number", min: 1, placeholder: t("triggers.optional-positive-integer") })]),
    fieldShell("max_steps", [createInput(state, "max_steps", { type: "number", min: 1, placeholder: t("triggers.optional-positive-integer") })]),
  )
  return section
}

function syncStrategyFields(state) {
  const grace = state.refs.grace_ms
  if (grace) grace.disabled = state.form.catch_up !== "once_within"
}

function strategyChanged(state) {
  if (state.form.catch_up === "once_within" && state.form.grace_ms.trim() === "") {
    state.form.grace_ms = "3600000"
    if (state.refs.grace_ms) state.refs.grace_ms.value = "3600000"
  }
  syncStrategyFields(state)
}

function buildStrategySection(state) {
  const section = el("section", "trig-section")
  section.append(el("h3", "trig-section-title", t("triggers.run-policy")))
  const overlap = createSelect(state, "overlap", [{ value: "skip", label: t("triggers.skip-default") }, { value: "allow", label: t("triggers.allow-parallel-runs") }])
  const catchUp = createSelect(state, "catch_up", [{ value: "skip", label: t("triggers.skip-default") }, { value: "once_within", label: t("triggers.catch-up-once-within-grace-period") }], () => strategyChanged(state))
  section.append(
    fieldShell(t("triggers.overlapping-runs"), [overlap], t("triggers.whether-to-skip-when-a-focus-is-already-runn")),
    fieldShell(t("triggers.missed-run-policy"), [catchUp], t("triggers.catch-up-behavior-for-missed-scheduled-times")),
    fieldShell(t("triggers.grace-period-ms"), [createInput(state, "grace_ms", { type: "number", min: 1, max: GRACE_MAX_MS, placeholder: "3600000" })], t("triggers.only-applies-when-catch-up-once-within-range")),
    fieldShell(t("triggers.daily-limit"), [createInput(state, "max_runs_per_day", { type: "number", min: 1, placeholder: t("triggers.leave-blank-for-no-limit") })], t("triggers.maximum-focus-creations-per-day")),
  )
  const checkRow = el("label", "trig-check-row")
  const checkbox = el("input", "trig-check-input")
  checkbox.type = "checkbox"
  checkbox.name = "notify_failures"
  checkbox.setAttribute("name", "notify_failures")
  checkbox.checked = state.form.notify_failures === true
  const sync = () => {
    state.form.notify_failures = checkbox.checked === true
  }
  checkbox.addEventListener("change", sync)
  checkbox.addEventListener("input", sync)
  state.refs.notify_failures = checkbox
  checkRow.append(checkbox, el("span", "trig-check-text", t("triggers.write-notification-on-failure")))
  const notifyField = el("div", "trig-field")
  notifyField.append(checkRow)
  section.append(notifyField)
  return section
}

function previewNoteText(state) {
  if (state.preview.loading) return t("triggers.calculating")
  if (state.preview.error !== "") return ""
  if (state.preview.runs.length > 0) return ""
  if (state.form.expr.trim() === "") return t("triggers.fill-in-the-expression-to-see-the-next-3-run")
  if (!state.preview.loaded) return ""
  return state.kind === "once" ? t("triggers.this-time-has-passed-there-are-no-future-run") : t("triggers.no-upcoming-run-times-to-preview")
}

function previewItem(run, index, timeZone) {
  const item = el("li", "trig-preview-item")
  item.append(el("span", "trig-preview-index", `${index + 1}.`), el("span", "trig-preview-time", formatInZone(run, timeZone) || run))
  return item
}

function paintPreview(state) {
  const refs = state.refs
  if (!refs.previewList) return
  const preview = state.preview
  const timeZone = state.form.timezone.trim() || preview.timezone || (state.item ? state.item.timezone : "")
  if (refs.previewTz) refs.previewTz.textContent = t("triggers.time-zone-0-next-3-runs", [timeZone || t("triggers.inherit-global")])
  fill(refs.previewList, preview.runs.map((run, index) => previewItem(run, index, timeZone)))
  if (refs.previewNote) {
    const note = previewNoteText(state)
    refs.previewNote.textContent = note
    refs.previewNote.hidden = note === ""
  }
  if (refs.previewError) {
    refs.previewError.hidden = preview.error === ""
    refs.previewError.textContent = preview.error === "" ? "" : t("triggers.preview-failed-0", [preview.error])
  }
  if (refs.previewBtn) setBusy(refs.previewBtn, preview.loading === true)
  paintEffectiveTz(state)
}

async function runPreview(state) {
  if (detail !== state) return
  const expr = state.form.expr.trim()
  if (expr === "") {
    state.previewSeq += 1
    state.preview = { runs: [], timezone: state.form.timezone.trim() || (state.item ? state.item.timezone : ""), error: "", loading: false, loaded: false }
    paintPreview(state)
    return
  }
  const seq = (state.previewSeq += 1)
  const askedTz = state.form.timezone.trim()
  state.preview = { ...state.preview, runs: [], error: "", loading: true, loaded: false }
  paintPreview(state)
  const body = { kind: state.kind, expr, count: 3 }
  if (askedTz !== "") body.timezone = askedTz
  try {
    const data = await request(`${TRIGGERS_API}/preview`, { method: "POST", body })
    if (detail !== state || seq !== state.previewSeq) return
    const runs = isRecord(data) && Array.isArray(data.nextRuns) ? data.nextRuns.filter((entry) => typeof entry === "string" && entry !== "") : []
    const timezone = isRecord(data) && typeof data.timezone === "string" && data.timezone !== "" ? data.timezone : askedTz || (state.item ? state.item.timezone : "")
    state.preview = { runs, timezone, error: "", loading: false, loaded: true }
  } catch (error) {
    if (detail !== state || seq !== state.previewSeq) return
    state.preview = { runs: [], timezone: askedTz || (state.item ? state.item.timezone : ""), error: messageOf(error), loading: false, loaded: true }
  }
  paintPreview(state)
}

function schedulePreview(state, immediate) {
  if (state.previewTimer) {
    clearTimeout(state.previewTimer)
    state.previewTimer = 0
  }
  if (immediate) {
    void runPreview(state)
    return
  }
  state.previewTimer = setTimeout(() => {
    state.previewTimer = 0
    void runPreview(state)
  }, PREVIEW_DEBOUNCE_MS)
}

function buildPreview(state) {
  const box = el("section", "trig-preview")
  box.setAttribute("aria-label", t("triggers.upcoming-runs-preview"))
  const head = el("div", "trig-preview-head")
  head.append(el("h3", "trig-preview-title", t("triggers.preview-of-next-3-runs")))
  const refresh = el("button", "trig-btn trig-preview-btn", t("triggers.refresh-preview"))
  refresh.type = "button"
  refresh.addEventListener("click", () => void runPreview(state))
  head.append(refresh)
  const tz = el("p", "trig-preview-tz")
  const list = el("ol", "trig-preview-list")
  const note = el("p", "trig-preview-note")
  const error = el("p", "trig-preview-error")
  error.setAttribute("role", "alert")
  error.hidden = true
  box.append(head, tz, list, note, error)
  state.refs.previewTz = tz
  state.refs.previewList = list
  state.refs.previewNote = note
  state.refs.previewError = error
  state.refs.previewBtn = refresh
  paintPreview(state)
  return box
}

function runRow(run, timeZone) {
  const row = el("li", `trig-run is-${run.status}`)
  row.dataset.runId = run.id
  row.dataset.status = run.status
  const top = el("div", "trig-run-top")
  top.append(el("span", `trig-run-status is-${run.status}`, statusLabel(run.status)))
  if (run.manual) top.append(el("span", "trig-run-manual", t("triggers.manual")))
  top.append(el("span", "trig-run-time", t("triggers.scheduled-0", [formatInZone(run.scheduledFor, timeZone) || "—"])))
  top.append(el("span", "trig-run-duration", t("triggers.duration-0", [run.durationMs > 0 ? formatDuration(run.durationMs) : "—"])))
  const detailLine = el("div", "trig-run-extra")
  if (run.focusId) detailLine.append(focusLinkEl(run.focusId, t("triggers.view-focus")))
  if (run.status === "skipped" || run.status === "missed") detailLine.append(el("span", "trig-run-reason", t("triggers.skip-reason-0", [skipReasonText(run.skipReason || (run.status === "missed" ? "missed" : ""))])))
  if (run.error) detailLine.append(el("span", "trig-run-error", t("triggers.error-0", [run.error])))
  if (detailLine.childElementCount === 0) detailLine.append(el("span", "trig-run-reason", t("triggers.no-additional-info")))
  row.append(top, detailLine)
  return row
}

function paintHistory(state) {
  const list = state.refs.historyList
  const empty = state.refs.historyEmpty
  const error = state.refs.historyError
  if (!list) return
  const timeZone = state.item ? state.item.timezone : ""
  fill(list, state.runs.map((run) => runRow(run, timeZone)))
  if (empty) empty.hidden = state.runs.length > 0
  if (error) {
    error.hidden = state.error === "" || state.error.startsWith(t("triggers.run-history")) === false
    error.textContent = error.hidden ? "" : state.error
  }
}

function buildHistory(state) {
  const section = el("section", "trig-history")
  const head = el("div", "trig-history-head")
  head.append(el("h3", "trig-history-title", t("triggers.run-history")))
  const refresh = el("button", "trig-btn trig-history-refresh", t("triggers.refresh-history"))
  refresh.type = "button"
  refresh.addEventListener("click", () => void refreshHistory(state, refresh))
  head.append(refresh)
  const list = el("ul", "trig-history-list")
  const empty = el("p", "trig-history-empty", t("triggers.no-run-history-yet"))
  const error = el("p", "panel-note is-fail trig-history-error")
  error.setAttribute("role", "alert")
  error.hidden = true
  section.append(head, list, empty, error)
  state.refs.historyList = list
  state.refs.historyEmpty = empty
  state.refs.historyError = error
  state.refs.historyRefresh = refresh
  paintHistory(state)
  return section
}

async function refreshHistory(state, button) {
  if (state.historyLoading || !state.item) return
  state.historyLoading = true
  setBusy(button, true)
  state.error = state.error.startsWith(t("triggers.run-history")) ? "" : state.error
  paintHistory(state)
  try {
    const data = await request(`${TRIGGERS_API}/${encodeURIComponent(state.item.id)}/runs?limit=50`)
    if (detail !== state) return
    state.runs = isRecord(data) && Array.isArray(data.items) ? data.items.map(normalizeRun).filter((run) => run.id !== "") : []
    paintHistory(state)
  } catch (error) {
    if (detail === state) {
      state.error = t("triggers.failed-to-load-run-history-0", [messageOf(error)])
      paintHistory(state)
    }
  } finally {
    state.historyLoading = false
    if (button && button.isConnected !== false) setBusy(button, false)
  }
}

function paintConfirm(state) {
  if (state.refs.confirm) state.refs.confirm.hidden = !state.confirming
  if (state.refs.actions) state.refs.actions.hidden = state.confirming
}

function actionButton(className, label, onClick, type) {
  const button = el("button", className, label)
  button.type = type || "button"
  if (typeof onClick === "function") button.addEventListener("click", onClick)
  return button
}

function buildFoot(state) {
  const foot = el("div", "trig-foot")
  const error = el("p", "panel-note is-fail trig-form-error")
  error.setAttribute("role", "alert")
  error.hidden = true
  const result = el("div", "trig-run-result")
  result.setAttribute("role", "status")
  result.hidden = true
  const confirm = el("div", "trig-confirm")
  confirm.hidden = true
  const confirmCancel = actionButton("trig-btn trig-btn-quiet trig-confirm-cancel", t("capabilities.cancel"), () => {
    if (state.deleting) return
    state.confirming = false
    setFormError(state, "")
    paintConfirm(state)
  })
  const confirmDelete = actionButton("trig-btn trig-btn-danger trig-confirm-delete", t("capabilities.delete"), () => void deleteTrigger(state))
  confirm.append(el("span", "trig-confirm-text", t("triggers.delete-this-trigger-this-will-also-delete-it")), confirmCancel, confirmDelete)
  const actions = el("div", "trig-actions")
  if (state.mode === "edit") {
    const remove = actionButton("trig-btn trig-btn-delete trig-delete", t("capabilities.delete-2"), () => {
      if (state.saving || state.deleting) return
      state.confirming = true
      setFormError(state, "")
      paintConfirm(state)
      if (typeof confirmCancel.focus === "function") confirmCancel.focus()
    })
    actions.append(remove)
    state.refs.delete = remove
  }
  actions.append(el("span", "trig-spacer"))
  if (state.mode === "edit") {
    const toggle = actionButton("trig-btn trig-toggle-detail", state.item && state.item.enabled === false ? t("capabilities.enable") : t("triggers.pause"), () => void toggleTriggerInDetail(state, toggle))
    const run = actionButton("trig-btn trig-run-detail", t("triggers.run-now"), () => void runTriggerInDetail(state, run))
    actions.append(toggle, run)
    state.refs.toggle = toggle
    state.refs.run = run
  }
  const cancel = actionButton("trig-btn trig-btn-quiet trig-cancel", t("capabilities.cancel"), () => {
    if (state.saving || state.deleting) return
    closeDetail()
  })
  const save = actionButton("trig-btn trig-btn-primary trig-save", t("capabilities.save"), null, "submit")
  actions.append(cancel, save)
  foot.append(error, result, confirm, actions)
  state.refs.error = error
  state.refs.runResult = result
  state.refs.confirm = confirm
  state.refs.actions = actions
  state.refs.confirmCancel = confirmCancel
  state.refs.confirmDelete = confirmDelete
  state.refs.cancel = cancel
  state.refs.save = save
  paintConfirm(state)
  return foot
}

function buildDetailView(state) {
  state.refs = {}
  const form = el("form", "trig-form")
  form.setAttribute("novalidate", "")
  form.addEventListener("submit", (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    void saveTrigger(state)
  })
  const body = el("div", "trig-form-body")
  body.append(buildBasicSection(state), buildTemplateSection(state), buildStrategySection(state), buildPreview(state))
  if (state.mode === "edit") body.append(buildHistory(state))
  form.append(body, buildFoot(state))
  return form
}

function renderDetail(state) {
  const host = byId("triggers-detail")
  if (!host) return
  clearLoading(host)
  fill(host, [buildDetailView(state)])
  syncStrategyFields(state)
  setFormError(state, state.error)
  paintConfirm(state)
  paintEffectiveTz(state)
}

function switchKind(state, kind) {
  if (state.kind === kind) return
  state.kind = kind
  state.form.kind = kind
  state.error = ""
  state.preview = { runs: [], timezone: state.form.timezone.trim() || (state.item ? state.item.timezone : ""), error: "", loading: false, loaded: false }
  renderDetail(state)
  schedulePreview(state, true)
}

export async function openTriggerDetail(id) {
  const key = String(id ?? "").trim()
  if (key === "") return false
  const isNew = key === "new"
  const cached = isNew ? null : hooks.triggerById(key)
  const label = isNew ? t("triggers.new-trigger") : cached ? cached.name : t("triggers.trigger")
  const opened = openDetail("triggers", key, () => {
    cancelPreview(detail)
    detail = null
  }, label)
  if (!opened) return false
  const state = createDetailState(key, isNew ? "new" : "edit", cached)
  detail = state
  const host = byId("triggers-detail")
  if (host === null) return true
  if (!isNew) {
    paintTriggerDetailSkeleton(host)
    const result = await loadTrigger(key)
    if (detail !== state) return true
    if (result.item === null) {
      const reason = result.error === "" ? t("triggers.trigger-not-found-2") : t("triggers.failed-to-load-trigger-0", [result.error])
      renderDetailError(host, reason, () => void openTriggerDetail(key))
      return true
    }
    hydrateDetail(state, result.item)
    state.runs = result.runs
    hooks.applyTrigger(result.item)
    setDetailTitle(result.item.name)
  }
  clearLoading(host)
  fill(host, [buildDetailView(state)])
  syncStrategyFields(state)
  paintEffectiveTz(state)
  if (state.form.expr.trim() !== "") schedulePreview(state, true)
  return true
}

function parseStages(value) {
  return String(value ?? "").split(/[,，]/u).map((entry) => entry.trim()).filter((entry) => entry !== "")
}

function positiveInt(value) {
  const raw = String(value ?? "").trim()
  if (!/^\d+$/.test(raw)) return null
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function validTimeZone(value) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value })
    return true
  } catch {
    return false
  }
}

function formProblem(field, error) {
  return { ok: false, field, error, stages: [], tokenBudget: null, maxSteps: null, graceMs: null, maxRunsPerDay: null }
}

export function validateForm(state) {
  const form = state.form
  const name = form.name.trim()
  if (name === "") return formProblem("name", t("capabilities.name-cannot-be-empty"))
  if (Array.from(name).length > 120) return formProblem("name", t("triggers.name-cannot-exceed-120-characters"))
  if (form.expr.trim() === "") return formProblem("expr", t("triggers.expression-cannot-be-empty"))
  const timezone = form.timezone.trim()
  if (timezone !== "" && !validTimeZone(timezone)) return formProblem("timezone", t("triggers.invalid-time-zone-0", [timezone]))
  if (form.title.trim() === "") return formProblem("title", t("triggers.focus-title-cannot-be-empty"))
  if (form.goal.trim() === "") return formProblem("goal", t("triggers.focus-goal-cannot-be-empty"))
  const stages = parseStages(form.stages)
  if (stages.length < 2 || stages.length > 6) return formProblem("stages", t("triggers.stages-must-have-2-6-items-separated-by-comm"))
  const tokenRaw = form.token_budget.trim()
  const tokenBudget = tokenRaw === "" ? null : positiveInt(tokenRaw)
  if (tokenRaw !== "" && tokenBudget === null) return formProblem("token_budget", t("triggers.token-budget-must-be-a-positive-integer"))
  const stepsRaw = form.max_steps.trim()
  const maxSteps = stepsRaw === "" ? null : positiveInt(stepsRaw)
  if (stepsRaw !== "" && maxSteps === null) return formProblem("max_steps", t("triggers.max-steps-must-be-a-positive-integer"))
  let graceMs = null
  if (form.catch_up === "once_within") {
    const graceRaw = form.grace_ms.trim()
    graceMs = graceRaw === "" ? 3600000 : positiveInt(graceRaw)
    if (graceMs === null || graceMs > GRACE_MAX_MS) return formProblem("grace_ms", t("triggers.grace-period-must-be-a-positive-integer-betw"))
  }
  const runsRaw = form.max_runs_per_day.trim()
  const maxRunsPerDay = runsRaw === "" ? null : positiveInt(runsRaw)
  if (runsRaw !== "" && maxRunsPerDay === null) return formProblem("max_runs_per_day", t("triggers.max-runs-per-day-must-be-a-positive-integer"))
  return { ok: true, field: "", error: "", stages, tokenBudget, maxSteps, graceMs, maxRunsPerDay }
}

export function buildPayload(state, values) {
  const form = state.form
  const template = { title: form.title.trim(), goal: form.goal.trim(), stages: values.stages, checks: state.checks, deployRequired: state.deployRequired === true }
  const role = form.role.trim(), machine = form.machine.trim()
  const repo = form.repo.trim(), cwd = form.cwd.trim()
  const previousMachine = state.item && state.item.template && typeof state.item.template.machine === "string" ? state.item.template.machine : ""
  if (role !== "") template.role = role
  if (machine !== "") template.machine = machine
  else if (previousMachine !== "") template.machine = ""
  if (repo !== "") template.repo = repo; if (cwd !== "") template.cwd = cwd
  if (values.tokenBudget !== null) template.tokenBudget = values.tokenBudget
  if (values.maxSteps !== null) template.maxSteps = values.maxSteps
  const payload = {
    name: form.name.trim(), kind: state.kind, expr: form.expr.trim(), timezone: form.timezone.trim(), template,
    overlap: form.overlap === "allow" ? "allow" : "skip", catchUp: form.catch_up === "once_within" ? "once_within" : "skip",
    graceMs: values.graceMs, maxRunsPerDay: values.maxRunsPerDay, notifyFailures: form.notify_failures === true,
  }
  if (state.mode === "new") payload.enabled = true
  return payload
}

function clearInvalid(state) {
  for (const node of Object.values(state.refs)) {
    if (node && node.classList && typeof node.classList.remove === "function") node.classList.remove("is-invalid")
  }
}

function markInvalid(state, field) {
  clearInvalid(state)
  const node = field ? state.refs[field] : null
  if (node && node.classList) node.classList.add("is-invalid")
  if (node && typeof node.focus === "function") node.focus()
}

async function saveTrigger(state) {
  if (state.saving || state.deleting) return
  const values = validateForm(state)
  if (!values.ok) {
    setFormError(state, values.error)
    markInvalid(state, values.field)
    return
  }
  clearInvalid(state)
  setFormError(state, "")
  state.saving = true
  setBusy(state.refs.save, true)
  try {
    const payload = buildPayload(state, values)
    const data = state.mode === "new" ? await request(TRIGGERS_API, { method: "POST", body: payload }) : await request(`${TRIGGERS_API}/${encodeURIComponent(state.item.id)}`, { method: "PATCH", body: payload })
    const item = normalizeTrigger(data && data.item ? data.item : { ...payload, id: state.item ? state.item.id : "" })
    hooks.applyTrigger(item)
    toast(state.mode === "new" ? t("triggers.trigger-created") : t("triggers.trigger-saved"))
    closeDetail()
  } catch (error) {
    setFormError(state, t("memory.0-failed-1", [state.mode === "new" ? t("machines.create") : t("capabilities.save"), messageOf(error)]))
    if (state.refs.save) setBusy(state.refs.save, false)
  } finally {
    state.saving = false
  }
}

async function deleteTrigger(state) {
  if (!state.item || state.deleting) return
  state.deleting = true
  if (state.refs.confirmDelete) setBusy(state.refs.confirmDelete, true)
  try {
    await request(`${TRIGGERS_API}/${encodeURIComponent(state.item.id)}`, { method: "DELETE" })
    hooks.removeTrigger(state.item.id)
    toast(t("triggers.trigger-deleted"))
    closeDetail()
  } catch (error) {
    state.deleting = false
    if (state.refs.confirmDelete) setBusy(state.refs.confirmDelete, false)
    setFormError(state, t("capabilities.delete-failed-0", [messageOf(error)]))
  }
}

function updateDetailToggle(state) {
  const button = state.refs.toggle
  if (!button || !state.item) return
  const enabled = state.item.enabled !== false
  button.textContent = enabled ? t("triggers.pause") : t("capabilities.enable")
  button.setAttribute("aria-label", enabled ? t("triggers.pause-trigger") : t("triggers.enable-trigger"))
}

async function toggleTriggerInDetail(state, button) {
  if (!state.item || state.toggling) return
  state.toggling = true
  setBusy(button, true)
  try {
    const updated = await triggerActionRequest(state.item, state.item.enabled ? "pause" : "resume")
    if (detail !== state) return
    state.item = updated
    hooks.applyTrigger(updated)
    updateDetailToggle(state)
    toast(updated.enabled ? t("triggers.trigger-enabled") : t("triggers.trigger-paused"))
  } catch (error) {
    if (detail === state) toast(t("capabilities.operation-failed-0", [messageOf(error)]))
  } finally {
    state.toggling = false
    if (button && button.isConnected !== false) setBusy(button, false)
  }
}

async function runTriggerInDetail(state, button) {
  if (!state.item || state.running) return
  state.running = true
  setBusy(button, true)
  try {
    const result = await triggerRunRequest(state.item)
    if (detail !== state) return
    state.item = result.item
    hooks.applyTrigger(result.item)
    if (result.run.id !== "") state.runs = [result.run, ...state.runs.filter((entry) => entry.id !== result.run.id)]
    paintHistory(state)
    showRunResult(state.refs.runResult, result.outcome, result.run, "")
    toast(result.outcome === "created" ? t("triggers.focus-created") : t("triggers.test-run-skipped"))
  } catch (error) {
    if (detail === state) showRunResult(state.refs.runResult, "", null, messageOf(error))
    toast(t("triggers.test-run-failed-0", [messageOf(error)]))
  } finally {
    state.running = false
    if (button && button.isConnected !== false) setBusy(button, false)
  }
}

export { detail as triggerDetailState }
