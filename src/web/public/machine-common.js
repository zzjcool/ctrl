import { t, onLocaleChange } from "./i18n.js"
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

function normalizeRoots(raw) {
  if (!Array.isArray(raw)) return []
  const roots = []
  for (const entry of raw) {
    const item = objectOf(entry)
    const path = textOf(item.path)
    if (path === "") continue
    const label = textOf(item.label)
    roots.push({
      path,
      ...(label === "" ? {} : { label }),
      access: item.access === "ro" ? "ro" : "rw",
    })
  }
  return roots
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
  const credentialHint = textOf(value.credentialHint) || (authType === "agent" ? "ssh-agent" : "••••")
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
    tags: normalizeTags(value.tags),
    roots: normalizeRoots(value.roots),
    defaultRoot: textOf(value.defaultRoot),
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

function validRemotePath(value) {
  const path = textOf(value)
  if (path === "") return t("capabilities.path-cannot-be-empty")
  if (!path.startsWith("/")) return t("machines.path-must-be-an-absolute-remote-path-startin")
  return ""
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
  normalizeTags,
  normalizeRoots,
  normalizeRoleRefs,
  isRemoteMachine,
  machineStateLabel,
  machineStateTone,
  machineNameOf,
  parseTagInput,
  findDuplicateMachine,
  validRemotePath,
  shortFingerprint,
  textOf,
  objectOf,
}
