import { t, onLocaleChange } from "./i18n.js"
import { normalizeProxy } from "./machines-proxy.js"
const LOCAL_ID = "local"

let STATE_LABELS = {
  unknown: t("machines.unknown"),
  online: t("machines.online"),
  offline: t("machines.offline"),
  auth_failed: t("machines.authentication-failed"),
  host_key_changed: t("machines.host-key-changed"),
  disabled: t("machines.disabled"),
}
onLocaleChange(() => { STATE_LABELS = {
  unknown: t("machines.unknown"),
  online: t("machines.online"),
  offline: t("machines.offline"),
  auth_failed: t("machines.authentication-failed"),
  host_key_changed: t("machines.host-key-changed"),
  disabled: t("machines.disabled"),
} })

const STATE_TONES = {
  unknown: "muted",
  online: "ok",
  offline: "fail",
  auth_failed: "fail",
  host_key_changed: "warn",
  disabled: "muted",
}

function textOf(value) {
  return typeof value === "string" ? value.trim() : ""
}

function objectOf(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {}
}

function normalizeTags(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const tags = []
  for (const entry of raw) {
    const tag = textOf(entry)
    if (tag === "" || seen.has(tag)) continue
    seen.add(tag)
    tags.push(tag)
  }
  return tags
}

function normalizeHealth(raw) {
  const value = objectOf(raw)
  if (Object.keys(value).length === 0) return undefined
  const health = {
    checkedAt: textOf(value.checkedAt),
  }
  if (typeof value.latencyMs === "number" && Number.isFinite(value.latencyMs)) health.latencyMs = value.latencyMs
  for (const key of ["os", "arch", "home", "shell", "cwd"]) {
    const item = textOf(value[key])
    if (item !== "") health[key] = item
  }
  return health
}

function normalizeHostKey(raw) {
  const value = objectOf(raw)
  const algo = textOf(value.algo)
  const fingerprint = textOf(value.fingerprint)
  const masked = textOf(value.fingerprintMasked) || fingerprint
  if (algo === "" && masked === "") return undefined
  return {
    algo,
    fingerprint: masked,
    fingerprintMasked: masked,
    trustedAt: textOf(value.trustedAt),
  }
}

function normalizeForwardRuntime(raw) {
  const value = objectOf(raw)
  const states = ["stopped", "starting", "running", "error"]
  const rawState = textOf(value.state)
  const runtime = {
    state: states.includes(rawState) ? rawState : "stopped",
    since: textOf(value.since),
    attempts: typeof value.attempts === "number" && Number.isFinite(value.attempts) && value.attempts > 0 ? Math.trunc(value.attempts) : 0,
  }
  if (typeof value.pid === "number" && Number.isFinite(value.pid) && value.pid > 0) runtime.pid = Math.trunc(value.pid)
  for (const key of ["lastError", "errorCode", "lastAttempt", "nextRetryAt"]) {
    const item = textOf(value[key])
    if (item !== "") runtime[key] = item
  }
  return runtime
}

function normalizeForward(raw) {
  const value = objectOf(raw)
  const id = textOf(value.id)
  if (id === "") return undefined
  const label = textOf(value.label)
  const localPort = typeof value.localPort === "number" && Number.isFinite(value.localPort) ? Math.trunc(value.localPort) : Number.parseInt(textOf(value.localPort), 10)
  const targetPort = typeof value.targetPort === "number" && Number.isFinite(value.targetPort) ? Math.trunc(value.targetPort) : Number.parseInt(textOf(value.targetPort), 10)
  return {
    id,
    ...(label === "" ? {} : { label }),
    localPort: Number.isFinite(localPort) ? localPort : 0,
    targetHost: textOf(value.targetHost) || "127.0.0.1",
    targetPort: Number.isFinite(targetPort) ? targetPort : 0,
    autoStart: value.autoStart === true,
    runtime: normalizeForwardRuntime(value.runtime),
  }
}

function normalizeForwards(raw) {
  let source = raw
  if (typeof source === "string") {
    try {
      source = JSON.parse(source)
    } catch {
      return []
    }
  }
  if (!Array.isArray(source)) return []
  const forwards = []
  for (const entry of source) {
    const forward = normalizeForward(entry)
    if (forward !== undefined) forwards.push(forward)
  }
  return forwards
}

function normalizeRoleRefs(raw) {
  if (!Array.isArray(raw)) return []
  const refs = []
  for (const entry of raw) {
    const item = objectOf(entry)
    const id = textOf(item.id)
    if (id === "") continue
    refs.push({ id, name: textOf(item.name) || id })
  }
  return refs
}

function normalizeMachine(raw) {
  const value = objectOf(raw)
  const id = textOf(value.id)
  const kind = textOf(value.kind) || (id === LOCAL_ID ? "local" : "ssh")
  const policy = objectOf(value.policy)
  const roleCount = typeof value.roleCount === "number" && Number.isFinite(value.roleCount)
    ? Math.max(0, Math.trunc(value.roleCount))
    : normalizeRoleRefs(value.associatedRoles).length
  const health = normalizeHealth(value.health)
  const hostKey = normalizeHostKey(value.hostKey)
  const authType = textOf(value.authType) || (id === LOCAL_ID ? "local" : value.hasCredential === true ? "key" : "agent")
  const credentialHint = textOf(value.credentialHint) || (authType === "agent" ? "ssh-agent" : authType === "local" ? "local-ssh" : "••••")
  const proxy = normalizeProxy(value.proxy)
  const state = textOf(value.state) || "unknown"
  return {
    id,
    name: id === LOCAL_ID ? t("focus.local-machine") : textOf(value.name) || id,
    kind,
    host: textOf(value.host),
    port: typeof value.port === "number" && Number.isFinite(value.port) ? Math.trunc(value.port) : 22,
    username: textOf(value.username),
    authType,
    hasCredential: value.hasCredential === true,
    credentialHint,
    ...(proxy === undefined ? {} : { proxy }),
    forwards: normalizeForwards(value.forwards),
    tags: normalizeTags(value.tags),
    policy: {
      disabled: policy.disabled === true,
      allowedRoleIds: Array.isArray(policy.allowedRoleIds) ? policy.allowedRoleIds.map(textOf).filter((item) => item !== "") : [],
    },
    state,
    ...(health === undefined ? {} : { health }),
    ...(hostKey === undefined ? {} : { hostKey }),
    roleCount,
    associatedRoles: normalizeRoleRefs(value.associatedRoles),
    createdAt: textOf(value.createdAt),
    updatedAt: textOf(value.updatedAt),
    builtin: value.builtin === true || id === LOCAL_ID,
  }
}

function isRemoteMachine(machine) {
  if (machine === null || typeof machine !== "object") return false
  if (machine.kind === "local" || machine.builtin === true) return false
  const id = textOf(machine.id)
  return id !== "" && id !== LOCAL_ID
}

function machineStateLabel(state) {
  const key = textOf(state)
  return Object.hasOwn(STATE_LABELS, key) ? STATE_LABELS[key] : key || t("machines.unknown")
}

function machineStateTone(state) {
  const key = textOf(state)
  return Object.hasOwn(STATE_TONES, key) ? STATE_TONES[key] : "muted"
}

function machineNameOf(machine) {
  if (machine === null || typeof machine !== "object") return ""
  if (machine.kind === "local" || machine.id === LOCAL_ID) return ""
  const name = textOf(machine.name)
  if (name !== "" && name !== t("focus.local-machine") && name !== "local") return name
  const id = textOf(machine.id)
  return id === LOCAL_ID || id === "" ? "" : id
}

function parseTagInput(value) {
  const raw = typeof value === "string" ? value : ""
  const seen = new Set()
  const tags = []
  for (const part of raw.split(/[,\n，]/u)) {
    const tag = part.trim()
    if (tag === "" || seen.has(tag)) continue
    seen.add(tag)
    tags.push(tag)
  }
  return tags
}

function findDuplicateMachine(machines, host, port, username) {
  const targetHost = textOf(host).toLowerCase()
  const targetUser = textOf(username)
  if (targetHost === "" || targetUser === "" || !Array.isArray(machines)) return undefined
  return machines.find((machine) => {
    if (!machine || typeof machine !== "object" || machine.kind === "local") return false
    return textOf(machine.host).toLowerCase() === targetHost && Number(machine.port) === Number(port) && textOf(machine.username) === targetUser
  })
}

function shortFingerprint(value) {
  const raw = textOf(value)
  if (raw === "") return ""
  return raw
}

export {
  LOCAL_ID,
  STATE_LABELS,
  normalizeMachine,
  normalizeForward,
  normalizeForwards,
  normalizeProxy,
  normalizeTags,
  normalizeRoleRefs,
  isRemoteMachine,
  machineStateLabel,
  machineStateTone,
  machineNameOf,
  parseTagInput,
  findDuplicateMachine,
  shortFingerprint,
  textOf,
  objectOf,
}
