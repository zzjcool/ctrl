import { t } from "./i18n.js"
const TOOL_KEYS = ["read", "grep", "find", "ls", "write", "edit", "bash", "codemode"]
const ALL_TOOL_KEYS = ["read", "grep", "find", "ls", "write", "edit", "bash", "codemode", "upload", "pty", "ports", "remoteMcp", "machineManage"]
const MODES = ["local-only", "selected", "tagged", "any"]
const APPROVALS = ["allow", "deny", "ask"]

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function defaultPolicy() {
  return {
    version: 1,
    machines: { mode: "local-only", ids: [], tags: [], default: "local" },
    tools: {
      read: true,
      grep: true,
      find: true,
      ls: true,
      write: false,
      edit: false,
      bash: false,
      codemode: true,
      upload: false,
      pty: false,
      ports: false,
      remoteMcp: false,
      machineManage: false,
    },
    approval: { remoteBash: "deny", remoteWrite: "deny", machineManage: "deny" },
    limits: { bashTimeoutSec: 600, maxConcurrent: 4 },
  }
}

function uniqueStrings(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const item = entry.trim()
    if (item === "" || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function normalizeApproval(value) {
  return APPROVALS.includes(value) ? value : "deny"
}

function normalizePolicy(raw) {
  const base = defaultPolicy()
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return base
  const value = raw
  if (value.version === 1) base.version = 1
  const machines = value.machines && typeof value.machines === "object" && !Array.isArray(value.machines) ? value.machines : {}
  if (MODES.includes(machines.mode)) base.machines.mode = machines.mode
  base.machines.ids = uniqueStrings(machines.ids)
  base.machines.tags = uniqueStrings(machines.tags)
  if (typeof machines.default === "string") base.machines.default = machines.default.trim()
  if (base.machines.mode === "local-only") {
    base.machines.ids = []
    base.machines.tags = []
    base.machines.default = "local"
  }
  const tools = value.tools && typeof value.tools === "object" && !Array.isArray(value.tools) ? value.tools : {}
  for (const key of ALL_TOOL_KEYS) {
    if (key === "machineManage") continue
    if (typeof tools[key] === "boolean") base.tools[key] = tools[key]
  }
  base.tools.machineManage = false
  const approval = value.approval && typeof value.approval === "object" && !Array.isArray(value.approval) ? value.approval : {}
  base.approval.remoteBash = normalizeApproval(approval.remoteBash)
  base.approval.remoteWrite = normalizeApproval(approval.remoteWrite)
  base.approval.machineManage = "deny"
  const limits = value.limits && typeof value.limits === "object" && !Array.isArray(value.limits) ? value.limits : {}
  if (Number.isInteger(limits.bashTimeoutSec) && limits.bashTimeoutSec >= 1 && limits.bashTimeoutSec <= 600) {
    base.limits.bashTimeoutSec = limits.bashTimeoutSec
  }
  if (Number.isInteger(limits.maxConcurrent) && limits.maxConcurrent >= 1 && limits.maxConcurrent <= 16) {
    base.limits.maxConcurrent = limits.maxConcurrent
  }
  return base
}

function policyIsLocal(policy) {
  return policy.machines.mode === "local-only"
}

function machineDisplayName(machine) {
  if (machine === null || typeof machine !== "object") return ""
  const name = typeof machine.name === "string" ? machine.name.trim() : ""
  if (name !== "") return name
  return typeof machine.id === "string" ? machine.id : ""
}

function defaultMachineName(policy, machines) {
  const id = policy.machines.default
  if (id === "" || id === "local") return t("focus.local-machine")
  const found = Array.isArray(machines) ? machines.find((item) => item && item.id === id) : null
  return found ? machineDisplayName(found) : id
}

function scopeText(policy, machines) {
  if (policy.machines.mode === "selected") {
    const names = policy.machines.ids.map((id) => {
      const found = Array.isArray(machines) ? machines.find((item) => item && item.id === id) : null
      return found ? machineDisplayName(found) : id
    })
    return t("roles.fixed-machine-0", [names.join(t("format.listSeparator")) || t("roles.none-selected-2")])
  }
  if (policy.machines.mode === "tagged") return t("roles.machines-tagged-0", [policy.machines.tags.join(t("format.listSeparator")) || t("roles.none")])
  if (policy.machines.mode === "any") return t("roles.any-remote-machine")
  return ""
}

function effectSummary(policy, machines) {
  if (policyIsLocal(policy)) return t("roles.local-only-no-remote-machines-enabled")
  const target = defaultMachineName(policy, machines)
  const shell = policy.tools.bash && policy.approval.remoteBash === "allow"
  const write = (policy.tools.write || policy.tools.edit) && policy.approval.remoteWrite === "allow"
  const actions = []
  if (shell) actions.push(t("roles.run-shell"))
  if (write) actions.push(t("roles.write-files-2"))
  if (policy.tools.read) actions.push(t("roles.read-only"))
  const actionText = actions.length === 0 ? t("roles.cannot-use-remote-tools") : actions.join(t("format.listSeparator"))
  const scope = scopeText(policy, machines)
  const parts = [t("roles.allowed-in-0-default-1-2", [scope, target, actionText]), t("roles.cannot-manage-machines")]
  if (policy.machines.mode === "tagged" && policy.tools.bash && shell) {
    parts.push(t("roles.bash-runs-with-the-remote-ssh-user-s-permiss"))
  }
  return `${parts.join(t("format.clauseSeparator"))}${t("format.fullStop")}`
}

function validatePolicy(policy, machines) {
  const known = new Set((Array.isArray(machines) ? machines : []).filter((item) => item && item.kind !== "local").map((item) => item.id))
  const mode = policy.machines.mode
  if (!MODES.includes(mode)) return t("roles.invalid-working-machine-mode")
  if (mode === "local-only") return ""
  if (mode === "selected") {
    if (policy.machines.ids.length === 0) return t("roles.fixed-machine-mode-requires-selecting-at-lea")
    for (const id of policy.machines.ids) {
      if (!known.has(id)) return t("roles.fixed-machine-references-a-nonexistent-machi", [id])
    }
    if (policy.machines.default !== "local" && policy.machines.default !== "" && !policy.machines.ids.includes(policy.machines.default)) {
      return t("roles.default-machine-must-be-one-of-the-selected")
    }
  }
  if (mode === "tagged") {
    if (policy.machines.tags.length === 0) return t("roles.tagged-mode-requires-at-least-one-tag")
    if (policy.machines.default !== "local" && policy.machines.default !== "") {
      const def = (Array.isArray(machines) ? machines : []).find((item) => item && item.id === policy.machines.default)
      const tags = def && Array.isArray(def.tags) ? def.tags : []
      if (def !== undefined && !policy.machines.tags.some((tag) => tags.includes(tag))) {
        return t("roles.the-default-machine-must-match-one-of-the-en")
      }
      if (def === undefined) return t("roles.default-machine-does-not-exist")
    }
  }
  if (mode === "any" && policy.machines.default !== "local" && policy.machines.default !== "" && !known.has(policy.machines.default)) {
    return t("roles.default-machine-does-not-exist")
  }
  for (const key of ["remoteBash", "remoteWrite"]) {
    if (policy.approval[key] === "ask") return t("roles.p1-does-not-support-per-command-approval-ask")
  }
  if (!Number.isInteger(policy.limits.bashTimeoutSec) || policy.limits.bashTimeoutSec < 1 || policy.limits.bashTimeoutSec > 600) {
    return t("roles.bash-timeout-must-be-an-integer-between-1-an")
  }
  if (!Number.isInteger(policy.limits.maxConcurrent) || policy.limits.maxConcurrent < 1 || policy.limits.maxConcurrent > 16) {
    return t("roles.max-concurrency-must-be-an-integer-between-1")
  }
  return ""
}

function payloadPolicy(policy) {
  const out = clone(policy)
  out.version = 1
  out.tools.machineManage = false
  out.approval.machineManage = "deny"
  if (out.machines.mode === "local-only") {
    out.machines.ids = []
    out.machines.tags = []
    out.machines.default = "local"
  }
  return out
}

function machineOptionLabel(machine) {
  const name = machineDisplayName(machine)
  const tags = Array.isArray(machine.tags) && machine.tags.length > 0 ? ` · ${machine.tags.join(", ")}` : ""
  return `${name}${tags}`
}

export {
  TOOL_KEYS,
  ALL_TOOL_KEYS,
  MODES,
  defaultPolicy,
  normalizePolicy,
  policyIsLocal,
  effectSummary,
  validatePolicy,
  payloadPolicy,
  scopeText,
  defaultMachineName,
  machineDisplayName,
  machineOptionLabel,
  clone,
}
