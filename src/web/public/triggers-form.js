import { t } from "./i18n.js"
import { GRACE_MAX_MS, text } from "./triggers-core.js"

export function blankForm() {
  return {
    name: "", kind: "cron", expr: "", timezone: "", title: "", goal: "", stages: "", role: "", machine: "", repo: "", cwd: "", token_budget: "", max_steps: "",
    overlap: "skip", catch_up: "skip", grace_ms: "3600000", max_runs_per_day: "", notify_failures: true,
    precheck_command: "", precheck_timeout_ms: "", precheck_on_error: "run",
  }
}

export function formFromItem(item) {
  const template = item.template
  const precheck = template && template.precheck && typeof template.precheck === "object" ? template.precheck : null
  return {
    name: item.name, kind: item.kind, expr: item.expr, timezone: item.timezoneInherited ? "" : item.timezone,
    title: template.title, goal: template.goal, stages: template.stages.join(", "), role: text(template.role), machine: text(template.machine), repo: text(template.repo), cwd: text(template.cwd),
    token_budget: typeof template.tokenBudget === "number" ? String(template.tokenBudget) : "", max_steps: typeof template.maxSteps === "number" ? String(template.maxSteps) : "",
    overlap: item.overlap, catch_up: item.catchUp, grace_ms: typeof item.graceMs === "number" ? String(item.graceMs) : "3600000",
    max_runs_per_day: typeof item.maxRunsPerDay === "number" ? String(item.maxRunsPerDay) : "", notify_failures: item.notifyFailures !== false,
    precheck_command: precheck && typeof precheck.command === "string" ? precheck.command : "",
    precheck_timeout_ms: precheck && typeof precheck.timeoutMs === "number" ? String(precheck.timeoutMs) : "",
    precheck_on_error: precheck && precheck.onError === "fail" ? "fail" : "run",
  }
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
  return { ok: false, field, error, stages: [], tokenBudget: null, maxSteps: null, graceMs: null, maxRunsPerDay: null, precheck: null }
}

function validatePrecheck(form) {
  const command = form.precheck_command.trim()
  if (command === "") return { ok: true, value: null }
  if (Array.from(command).length > 8000) return { ok: false, field: "precheck_command", error: t("triggers.precheck-command-too-long") }
  const timeoutRaw = form.precheck_timeout_ms.trim()
  let timeoutMs = null
  if (timeoutRaw !== "") {
    timeoutMs = positiveInt(timeoutRaw)
    if (timeoutMs === null || timeoutMs < 100 || timeoutMs > 120000) return { ok: false, field: "precheck_timeout_ms", error: t("triggers.precheck-timeout-range") }
  }
  const value = { command, onError: form.precheck_on_error === "fail" ? "fail" : "run" }
  if (timeoutMs !== null) value.timeoutMs = timeoutMs
  return { ok: true, value }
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
  const precheck = validatePrecheck(form)
  if (!precheck.ok) return formProblem(precheck.field, precheck.error)
  return { ok: true, field: "", error: "", stages, tokenBudget, maxSteps, graceMs, maxRunsPerDay, precheck: precheck.value }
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
  if (repo !== "") template.repo = repo
  if (cwd !== "") template.cwd = cwd
  if (values.tokenBudget !== null) template.tokenBudget = values.tokenBudget
  if (values.maxSteps !== null) template.maxSteps = values.maxSteps
  const hadPrecheck = !!(state.item && state.item.template && state.item.template.precheck)
  if (values.precheck !== null) template.precheck = values.precheck
  else if (hadPrecheck) template.precheck = null
  const payload = {
    name: form.name.trim(), kind: state.kind, expr: form.expr.trim(), timezone: form.timezone.trim(), template,
    overlap: form.overlap === "allow" ? "allow" : "skip", catchUp: form.catch_up === "once_within" ? "once_within" : "skip",
    graceMs: values.graceMs, maxRunsPerDay: values.maxRunsPerDay, notifyFailures: form.notify_failures === true,
  }
  if (state.mode === "new") payload.enabled = true
  return payload
}
