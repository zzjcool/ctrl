import { t, onLocaleChange } from "./i18n.js"
import { request } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { absoluteTime } from "./time-format.js"

function maskProxyCommand(command) {
  return String(command)
    .replace(/:\/\/([^:@/\s]+):([^@/\s]+)@/gu, "://$1:••••@")
    .replace(/(^|[\s'"=-])([^@\s:'"=-]+):(?!\/\/)([^@\s]+)@/gu, "$1$2:••••@")
    .replace(/\b(password|passwd|pass|token|secret|proxy-authorization)=([^\s'";]+)/giu, "$1=••••")
}

function proxySummary(proxy) {
  if (!proxy || typeof proxy !== "object") return ""
  if (proxy.type === "jump") return t("machines.proxy-jump-summary", [String(proxy.jump ?? "")])
  if (proxy.type === "command") {
    const masked = maskProxyCommand(proxy.command ?? "")
    return masked === "" ? t("machines.proxy-command-summary") : `${t("machines.proxy-command-summary")} · ${masked}`
  }
  if (proxy.type === "socks5") return t("machines.proxy-socks5-summary", [String(proxy.host ?? ""), String(proxy.port ?? "")])
  return ""
}

let ACTION_LABELS = {
  create: t("machines.create"),
  update: t("focus.updated"),
  delete: t("capabilities.delete-2"),
  test: t("machines.test-connection"),
  probe: t("machines.probe"),
  trust: t("machines.trust-host-key"),
  retrust: t("machines.retrust-host-key"),
  credential: t("machines.update-credentials"),
  "forward.create": t("machines.forward-action-create"),
  "forward.update": t("machines.forward-action-update"),
  "forward.delete": t("machines.forward-action-delete"),
  "forward.start": t("machines.forward-action-start"),
  "forward.stop": t("machines.forward-action-stop"),
  "forward.reconnect": t("machines.forward-action-reconnect"),
  "terminal.open": t("terminal.audit-open"),
  "terminal.close": t("terminal.audit-close"),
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
  "forward.create": t("machines.forward-action-create"),
  "forward.update": t("machines.forward-action-update"),
  "forward.delete": t("machines.forward-action-delete"),
  "forward.start": t("machines.forward-action-start"),
  "forward.stop": t("machines.forward-action-stop"),
  "forward.reconnect": t("machines.forward-action-reconnect"),
  "terminal.open": t("terminal.audit-open"),
  "terminal.close": t("terminal.audit-close"),
} })

function actionLabel(action) {
  return ACTION_LABELS[action] || action || t("focus.actions")
}

function credentialText(machine) {
  if (machine.kind === "local") return t("machines.local-machine-needs-no-credentials")
  if (machine.authType === "key") return machine.hasCredential ? t("machines.saved-private-key-0", [machine.credentialHint]) : t("machines.key-not-saved")
  if (machine.authType === "local") return t("machines.local-ssh-default-mode")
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
  for (const key of ["name", "authType", "state", "errorCode", "fields", "algo", "fingerprint", "replaced", "forwardId", "label", "localPort", "targetHost", "targetPort", "autoStart", "attempts", "nextRetryAt", "source", "reason", "transport", "durationMs", "exitCode"]) {
    const value = detail[key]
    if (value === undefined || value === null || value === "") continue
    if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) parts.push(`${key}=${String(value)}`)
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

async function fetchLocalSshStatus() {
  try {
    const data = await request(`${MACHINES_API}/ssh-local`)
    const value = data && typeof data === "object" ? data : null
    if (!value) return null
    const config = value.config && typeof value.config === "object" ? value.config : {}
    const agent = value.agent && typeof value.agent === "object" ? value.agent : {}
    const identities = Array.isArray(value.identities)
      ? value.identities
        .filter((entry) => entry && typeof entry === "object" && typeof entry.name === "string")
        .map((entry) => ({
          name: entry.name,
          exists: entry.exists === true,
          regularFile: entry.regularFile === true,
          readable: entry.readable === true,
          modeOk: entry.modeOk === true,
          usable: entry.usable === true,
        }))
      : []
    const reason = value.reason === "config-unreadable" || value.reason === "no-identity-or-config" ? value.reason : ""
    const agentReason = agent.reason === "unset" || agent.reason === "unreachable" || agent.reason === "empty" || agent.reason === "unavailable" ? agent.reason : ""
    return {
      home: typeof value.home === "string" ? value.home : "",
      sshDir: typeof value.sshDir === "string" ? value.sshDir : "",
      config: {
        path: typeof config.path === "string" ? config.path : "",
        displayPath: typeof config.displayPath === "string" ? config.displayPath : "~/.ssh/config",
        exists: config.exists === true,
        readable: config.readable === true,
      },
      identities,
      agent: { available: agent.available === true, reason: agentReason },
      available: value.available === true,
      hasConfig: value.hasConfig === true,
      hasUsableIdentity: value.hasUsableIdentity === true,
      reason,
    }
  } catch {
    return null
  }
}

function localSshHintText(status) {
  if (!status || typeof status !== "object") return ""
  const home = status.home || "~"
  const sshDir = status.sshDir || `${home}/.ssh`
  const usableNames = (Array.isArray(status.identities) ? status.identities : [])
    .filter((entry) => entry && entry.usable === true && typeof entry.name === "string")
    .map((entry) => entry.name)
  if (status.reason === "config-unreadable") return t("machines.local-ssh-status-config-unreadable", [home])
  if (status.available === true) {
    if (status.hasConfig === true && usableNames.length > 0) return t("machines.local-ssh-status-available-both", [home, usableNames.join(", ")])
    if (status.hasConfig === true) return t("machines.local-ssh-status-available-config", [home])
    if (usableNames.length > 0) return t("machines.local-ssh-status-available-key", [home, usableNames.join(", ")])
    if (status.agent && status.agent.available === true) return t("machines.local-ssh-status-available-agent", [home])
  }
  return t("machines.local-ssh-status-unavailable", [home, sshDir])
}

function sshAgentHintText(status) {
  if (status && status.available === true) return t("machines.agent-status-available")
  return t("machines.agent-status-unavailable")
}

export { actionLabel, credentialText, healthSummary, hostKeyText, auditDetailText, conflictReasons, stepWord, stepTone, fetchSshAgentStatus, sshAgentHintText, fetchLocalSshStatus, localSshHintText, proxySummary }
