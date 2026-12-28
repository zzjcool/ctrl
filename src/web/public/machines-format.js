import { t, onLocaleChange } from "./i18n.js"
import { request } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { absoluteTime } from "./time-format.js"

let ACTION_LABELS = {
  create: t("machines.create"),
  update: t("focus.updated"),
  delete: t("capabilities.delete-2"),
  test: t("machines.test-connection"),
  probe: t("machines.probe"),
  trust: t("machines.trust-host-key"),
  retrust: t("machines.retrust-host-key"),
  credential: t("machines.update-credentials"),
}
onLocaleChange(() => { ACTION_LABELS = {
  create: t("machines.create"),
  update: t("focus.updated"),
  delete: t("capabilities.delete-2"),
  test: t("machines.test-connection"),
  probe: t("machines.probe"),
  trust: t("machines.trust-host-key"),
  retrust: t("machines.retrust-host-key"),
  credential: t("machines.update-credentials"),
} })

function actionLabel(action) {
  return ACTION_LABELS[action] || action || t("focus.actions")
}

function credentialText(machine) {
  if (machine.kind === "local") return t("machines.local-machine-needs-no-credentials")
  if (machine.authType === "key") return machine.hasCredential ? t("machines.saved-private-key-0", [machine.credentialHint]) : t("machines.key-not-saved")
  return t("machines.use-local-ssh-agent")
}

function healthSummary(machine) {
  const health = machine.health
  if (!health) return t("machines.not-probed-yet")
  const parts = [health.os, health.arch, health.home, health.shell, health.cwd].filter((item) => typeof item === "string" && item !== "")
  const latency = typeof health.latencyMs === "number" ? `${health.latencyMs}ms` : ""
  const stamp = health.checkedAt ? absoluteTime(health.checkedAt) : ""
  return [...parts, latency, stamp].filter((item) => item !== "").join(" · ") || t("machines.not-probed-yet")
}

function hostKeyText(machine) {
  if (machine.kind === "local") return t("machines.not-applicable")
  if (!machine.hostKey) return t("machines.not-trusted-yet")
  return t("machines.0-1-trusted", [machine.hostKey.algo || "ssh", machine.hostKey.fingerprintMasked || machine.hostKey.fingerprint])
}

function auditDetailText(detail) {
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return ""
  const parts = []
  for (const key of ["name", "authType", "state", "errorCode", "fields", "algo", "fingerprint", "replaced"]) {
    const value = detail[key]
    if (value === undefined || value === null || value === "") continue
    if (typeof value === "string" || typeof value === "boolean") parts.push(`${key}=${String(value)}`)
    else if (Array.isArray(value)) parts.push(`${key}=${value.map(String).join(",")}`)
  }
  return parts.join(" · ")
}

function conflictReasons(error) {
  const data = error && typeof error === "object" && error.data && typeof error.data === "object" ? error.data : {}
  const parts = []
  if (Array.isArray(data.roles) && data.roles.length > 0) {
    parts.push(t("machines.still-referenced-by-roles-0", [data.roles.map((role) => role && role.name ? role.name : String(role && role.id || "")).join(t("format.listSeparator"))]))
  }
  if (Array.isArray(data.focuses) && data.focuses.length > 0) {
    parts.push(t("machines.focus-still-running-0", [data.focuses.map((focus) => focus && focus.title ? focus.title : String(focus && focus.id || "")).join(t("format.listSeparator"))]))
  }
  return parts
}

function stepWord(step) {
  if (!step) return t("machines.not-run")
  if (step.skipped) return t("machines.skipped")
  return step.ok ? t("machines.passed") : t("tools.failed")
}

function stepTone(step) {
  if (!step || step.skipped) return "muted"
  return step.ok ? "ok" : "fail"
}

async function fetchSshAgentStatus() {
  try {
    const data = await request(`${MACHINES_API}/ssh-agent`)
    const value = data && typeof data === "object" ? data : {}
    const reason = value.reason === "unset" || value.reason === "unreachable" || value.reason === "empty" || value.reason === "unavailable" ? value.reason : ""
    return { available: value.available === true, reason }
  } catch {
    return { available: false, reason: "unavailable" }
  }
}

function sshAgentHintText(status) {
  if (status && status.available === true) return t("machines.agent-status-available")
  return t("machines.agent-status-unavailable")
}

export { actionLabel, credentialText, healthSummary, hostKeyText, auditDetailText, conflictReasons, stepWord, stepTone, fetchSshAgentStatus, sshAgentHintText }
