export const LOCAL_MACHINE_ID = "local"

export const MACHINE_NAME_MAX = 80

export const MACHINE_TAGS_MAX = 12

export const MACHINE_ROOT_MAX = 12

export const MACHINE_POLICY_VERSION = 1

export const MACHINE_ERROR_CODES = [
  "MACHINE_UNKNOWN",
  "MACHINE_DISABLED",
  "MACHINE_OFFLINE",
  "AUTH_FAILED",
  "HOST_KEY_UNKNOWN",
  "HOST_KEY_CHANGED",
  "PERMISSION_DENIED",
  "ROOT_NOT_FOUND",
  "PATH_DENIED",
  "CONNECTION_LOST",
  "TIMEOUT",
  "CANCELLED",
  "OUTPUT_TRUNCATED",
  "UNSUPPORTED",
] as const

export type MachineErrorCode = (typeof MACHINE_ERROR_CODES)[number]

export type MachineKind = "local" | "ssh"

export type MachineState = "unknown" | "online" | "offline" | "auth_failed" | "host_key_changed" | "disabled"

export type MachineRootAccess = "ro" | "rw"

export interface MachineRoot {
  path: string
  label?: string
  access: MachineRootAccess
}

export interface MachineAuth {
  type: "agent" | "key" | "secret-ref"
  ref?: string
}

export interface MachinePolicy {
  disabled: boolean
  allowedRoleIds: string[]
}

export interface MachineHealth {
  checkedAt: string
  latencyMs?: number
  os?: string
  arch?: string
  home?: string
  shell?: string
  cwd?: string
}

export interface MachineHostKey {
  algo: string
  fingerprint: string
  trustedAt: string
}

export interface Machine {
  id: string
  name: string
  kind: MachineKind
  host?: string
  port?: number
  username?: string
  auth?: MachineAuth
  credentialRef?: string
  hasCredential?: boolean
  credentialHint?: string
  tags: string[]
  roots: MachineRoot[]
  defaultRoot: string
  policy: MachinePolicy
  state: MachineState
  health?: MachineHealth
  hostKey?: MachineHostKey
  createdAt: string
  updatedAt: string
  builtin?: boolean
}

export type MachinePolicyMode = "local-only" | "selected" | "tagged" | "any"

export type ApprovalMode = "allow" | "deny" | "ask"

export const MACHINE_ROLE_TOOL_KEYS = [
  "read",
  "grep",
  "find",
  "ls",
  "write",
  "edit",
  "bash",
  "codemode",
  "upload",
  "pty",
  "ports",
  "remoteMcp",
  "machineManage",
] as const

export type MachineRoleToolKey = (typeof MACHINE_ROLE_TOOL_KEYS)[number]

export interface RoleMachinePolicy {
  version: 1
  machines: {
    mode: MachinePolicyMode
    ids: string[]
    tags: string[]
    default: string
  }
  tools: Record<MachineRoleToolKey, boolean>
  approval: {
    remoteBash: ApprovalMode
    remoteWrite: ApprovalMode
    machineManage: ApprovalMode
  }
  limits: {
    bashTimeoutSec: number
    maxConcurrent: number
  }
}

const MODES: readonly MachinePolicyMode[] = ["local-only", "selected", "tagged", "any"]

const APPROVALS: readonly ApprovalMode[] = ["allow", "deny", "ask"]

const ROLE_POLICY_KEYS = ["version", "machines", "tools", "approval", "limits"] as const

const MACHINES_KEYS = ["mode", "ids", "tags", "default"] as const

const TOOLS_KEYS = MACHINE_ROLE_TOOL_KEYS

const APPROVAL_KEYS = ["remoteBash", "remoteWrite", "machineManage"] as const

const LIMIT_KEYS = ["bashTimeoutSec", "maxConcurrent"] as const

export function defaultRoleMachinePolicy(): RoleMachinePolicy {
  return {
    version: 1,
    machines: { mode: "local-only", ids: [], tags: [], default: LOCAL_MACHINE_ID },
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringArray(value: unknown, field: string, max: number): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: `${field} must be an array of strings` }
  if (value.length > max) return { ok: false, error: `${field} allows at most ${max} items` }
  const seen = new Set<string>()
  const result: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index]
    if (typeof entry !== "string" || entry.trim() === "") {
      return { ok: false, error: `${field}[${index}] must be a non-empty string` }
    }
    const trimmed = entry.trim()
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return { ok: true, value: result }
}

function extraKeys(record: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(record).filter((key) => !allowed.includes(key) && record[key] !== undefined)
  return extra.length === 0 ? undefined : `unexpected field(s): ${extra.join(", ")}`
}

function validateMachinePolicyMachines(policy: RoleMachinePolicy): string | undefined {
  if (policy.machines.mode === "local-only") {
    if (policy.machines.ids.length > 0 || policy.machines.tags.length > 0) {
      return "machinePolicy.machines.mode=local-only cannot set ids or tags"
    }
    if (policy.machines.default !== LOCAL_MACHINE_ID && policy.machines.default !== "") {
      return "machinePolicy.machines.default must be local for mode=local-only"
    }
    policy.machines.default = LOCAL_MACHINE_ID
  }
  if (policy.machines.mode === "selected" && policy.machines.ids.length === 0) {
    return "machinePolicy.machines.mode=selected requires at least one id"
  }
  if (policy.machines.mode === "tagged" && policy.machines.tags.length === 0) {
    return "machinePolicy.machines.mode=tagged requires at least one tag"
  }
  if (policy.machines.default !== "" && policy.machines.default !== LOCAL_MACHINE_ID) {
    if (policy.machines.mode === "selected" && !policy.machines.ids.includes(policy.machines.default)) {
      return "machinePolicy.machines.default must be included in machines.ids for mode=selected"
    }
  }
  return undefined
}

function parseMachinesPolicySection(raw: unknown, policy: RoleMachinePolicy): string | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return "machinePolicy.machines must be an object"
  const extra = extraKeys(raw, MACHINES_KEYS)
  if (extra !== undefined) return `machinePolicy.machines: ${extra}`
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== "string" || !(MODES as readonly string[]).includes(raw.mode)) {
      return "machinePolicy.machines.mode must be local-only, selected, tagged or any"
    }
    policy.machines.mode = raw.mode as MachinePolicyMode
  }
  if (raw.ids !== undefined) {
    const ids = stringArray(raw.ids, "machinePolicy.machines.ids", 64)
    if (!ids.ok) return ids.error
    if (ids.value.includes(LOCAL_MACHINE_ID)) {
      return "machinePolicy.machines.ids cannot include local; local is available unless mode is selected/tagged? choose mode explicitly"
    }
    policy.machines.ids = ids.value
  }
  if (raw.tags !== undefined) {
    const tags = stringArray(raw.tags, "machinePolicy.machines.tags", MACHINE_TAGS_MAX)
    if (!tags.ok) return tags.error
    policy.machines.tags = tags.value
  }
  if (raw.default !== undefined) {
    if (typeof raw.default !== "string") return "machinePolicy.machines.default must be a machine id, local, or an empty string"
    policy.machines.default = raw.default.trim()
  }
  return validateMachinePolicyMachines(policy)
}

function parseToolsPolicySection(raw: unknown, policy: RoleMachinePolicy): string | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return "machinePolicy.tools must be an object"
  const extra = extraKeys(raw, TOOLS_KEYS)
  if (extra !== undefined) return `machinePolicy.tools: ${extra}`
  for (const key of TOOLS_KEYS) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== "boolean") return `machinePolicy.tools.${key} must be a boolean`
    policy.tools[key] = value
  }
  return undefined
}

function parseApprovalPolicySection(raw: unknown, policy: RoleMachinePolicy): string | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return "machinePolicy.approval must be an object"
  const extra = extraKeys(raw, APPROVAL_KEYS)
  if (extra !== undefined) return `machinePolicy.approval: ${extra}`
  for (const key of APPROVAL_KEYS) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== "string" || !(APPROVALS as readonly string[]).includes(value)) {
      return `machinePolicy.approval.${key} must be allow, deny or ask`
    }
    policy.approval[key] = value as ApprovalMode
  }
  return undefined
}

function parseLimitsPolicySection(raw: unknown, policy: RoleMachinePolicy): string | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return "machinePolicy.limits must be an object"
  const extra = extraKeys(raw, LIMIT_KEYS)
  if (extra !== undefined) return `machinePolicy.limits: ${extra}`
  if (raw.bashTimeoutSec !== undefined) {
    const valueNum = raw.bashTimeoutSec
    if (typeof valueNum !== "number" || !Number.isInteger(valueNum) || valueNum < 1 || valueNum > 600) {
      return "machinePolicy.limits.bashTimeoutSec must be an integer 1–600"
    }
    policy.limits.bashTimeoutSec = valueNum
  }
  if (raw.maxConcurrent !== undefined) {
    const valueNum = raw.maxConcurrent
    if (typeof valueNum !== "number" || !Number.isInteger(valueNum) || valueNum < 1 || valueNum > 16) {
      return "machinePolicy.limits.maxConcurrent must be an integer 1–16"
    }
    policy.limits.maxConcurrent = valueNum
  }
  return undefined
}

export function parseRoleMachinePolicy(value: unknown): { ok: true; policy: RoleMachinePolicy } | { ok: false; error: string } {
  const defaults = defaultRoleMachinePolicy()
  if (value === undefined || value === null) return { ok: true, policy: defaults }
  if (!isRecord(value)) return { ok: false, error: "machinePolicy must be a JSON object" }
  if (Object.keys(value).length === 0) return { ok: true, policy: defaults }
  const extraTop = extraKeys(value, ROLE_POLICY_KEYS)
  if (extraTop !== undefined) return { ok: false, error: `machinePolicy: ${extraTop}` }
  if (value.version !== undefined && value.version !== MACHINE_POLICY_VERSION) {
    return { ok: false, error: `machinePolicy.version must be ${MACHINE_POLICY_VERSION}` }
  }
  const policy = defaultRoleMachinePolicy()
  for (const problem of [
    parseMachinesPolicySection(value.machines, policy),
    parseToolsPolicySection(value.tools, policy),
    parseApprovalPolicySection(value.approval, policy),
    parseLimitsPolicySection(value.limits, policy),
  ]) {
    if (problem !== undefined) return { ok: false, error: problem }
  }
  return { ok: true, policy }
}

export function effectiveRoleMachinePolicy(role: { machinePolicy?: unknown } | undefined): RoleMachinePolicy {
  if (role === undefined) return defaultRoleMachinePolicy()
  const parsed = parseRoleMachinePolicy(role.machinePolicy)
  return parsed.ok ? parsed.policy : defaultRoleMachinePolicy()
}

export function isLocalOnlyPolicy(policy: RoleMachinePolicy): boolean {
  return policy.machines.mode === "local-only"
}

export interface MachineLike {
  id: string
  kind: MachineKind
  tags?: readonly string[]
  policy?: MachinePolicy
}

export function machineAllowedByRolePolicy(policy: RoleMachinePolicy, machine: MachineLike): boolean {
  if (machine.kind === "local" || machine.id === LOCAL_MACHINE_ID) {
    return true
  }
  if (policy.machines.mode === "local-only") return false
  if (policy.machines.mode === "selected") return policy.machines.ids.includes(machine.id)
  if (policy.machines.mode === "tagged") {
    const tags = machine.tags ?? []
    return policy.machines.tags.some((tag) => tags.includes(tag))
  }
  return true
}

export function remoteRoleToolAllowed(policy: RoleMachinePolicy, tool: string): boolean {
  if (!(MACHINE_ROLE_TOOL_KEYS as readonly string[]).includes(tool)) return false
  return policy.tools[tool as MachineRoleToolKey] === true
}

export function remoteRoleApprovalAllows(policy: RoleMachinePolicy, tool: string): { ok: true } | { ok: false; reason: string } {
  if (tool === "bash") {
    if (policy.approval.remoteBash === "allow") return { ok: true }
    if (policy.approval.remoteBash === "ask") {
      return { ok: false, reason: "PERMISSION_DENIED: remoteBash approval=ask is not available in P1 (treated as deny)" }
    }
    return { ok: false, reason: "PERMISSION_DENIED: remoteBash approval is deny" }
  }
  if (tool === "write" || tool === "edit") {
    if (policy.approval.remoteWrite === "allow") return { ok: true }
    if (policy.approval.remoteWrite === "ask") {
      return { ok: false, reason: "PERMISSION_DENIED: remoteWrite approval=ask is not available in P1 (treated as deny)" }
    }
    return { ok: false, reason: "PERMISSION_DENIED: remoteWrite approval is deny" }
  }
  return { ok: true }
}

export function machinePolicySummary(policy: RoleMachinePolicy, machineName?: string): string {
  if (policy.machines.mode === "local-only") return "仅本机：不启用任何远程机器"
  const scope =
    policy.machines.mode === "selected"
      ? `固定机器 ${policy.machines.ids.join(", ")}`
      : policy.machines.mode === "tagged"
        ? `标签 ${policy.machines.tags.join(", ")} 的机器`
        : "任意机器"
  const canShell = policy.tools.bash && policy.approval.remoteBash === "allow"
  const canWrite = (policy.tools.write || policy.tools.edit) && policy.approval.remoteWrite === "allow"
  const tools = [canShell ? "执行 shell" : "", canWrite ? "写文件" : "", policy.tools.read ? "只读" : ""].filter(Boolean)
  const target = machineName === undefined || machineName === "" ? scope : `${scope}（默认 ${machineName}）`
  return `可在${target}${tools.length === 0 ? "仅查看" : `${tools.join("、")}`}；不能管理机器`
}

export function localMachine(now: string = new Date(0).toISOString()): Machine {
  return {
    id: LOCAL_MACHINE_ID,
    name: "本机",
    kind: "local",
    tags: [],
    roots: [],
    defaultRoot: "",
    policy: { disabled: false, allowedRoleIds: [] },
    state: "online",
    createdAt: now,
    updatedAt: now,
    builtin: true,
  }
}

export function maskFingerprint(fingerprint: string | undefined): string | undefined {
  if (fingerprint === undefined || fingerprint === "") return fingerprint
  const colon = fingerprint.indexOf(":")
  if (colon !== -1 && colon <= 12) {
    const head = fingerprint.slice(0, Math.min(colon + 9, fingerprint.length))
    return `${head}…${fingerprint.slice(-4)}`
  }
  if (fingerprint.length <= 10) return "••••"
  return `${fingerprint.slice(0, 8)}…${fingerprint.slice(-4)}`
}

export function maskSecretTail(secret: string | undefined): string {
  if (secret === undefined || secret.length === 0) return "••••"
  const trimmed = secret.trimEnd()
  if (trimmed.length <= 4) return "••••"
  return `••••${trimmed.slice(-4)}`
}

export function machinePathIsWithin(rootPath: string, targetPath: string): boolean {
  const root = rootPath === "/" ? "/" : rootPath.replace(/\/+$/u, "")
  const target = targetPath === "/" ? "/" : targetPath.replace(/\/+$/u, "")
  if (root === "/") return target.startsWith("/")
  return target === root || target.startsWith(`${root}/`)
}

export function validateRemoteAbsolutePath(value: string): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return "path must be a non-empty string"
  if (value.length > 4096) return "path is too long"
  if (value.includes("\u0000") || /[\u0000-\u001f\u007f]/u.test(value)) return "path contains control characters"
  if (!value.startsWith("/")) return "path must be an absolute remote path"
  return undefined
}

export function cleanRemotePath(base: string, input: string): string {
  const joined = input.startsWith("/") ? input : `${base.replace(/\/+$/u, "")}/${input}`
  const parts = joined.split("/")
  const stack: string[] = []
  for (const part of parts) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      stack.pop()
      continue
    }
    stack.push(part)
  }
  return `/${stack.join("/")}`
}

export const REMOTE_DEVELOPER_PROMPT = [
  "你在远端开发机上工作：所有 read/write/edit/bash/grep/find/ls 都在绑定的机器工作目录执行，失败不会回落本机。",
  "先探查环境与代码再修改；文件工具限制在机器 roots 内，bash 以远端登录用户的 OS 权限运行。",
  "不要读取 ctrl 本机的数据、密钥或 .ctrl 目录；不要切换机器或回本机执行；不要尝试管理机器或信任主机密钥。",
  "改完在远端运行测试并在交付中附机器、cwd、测试数字与证据；交付默认纯文本。",
].join("\n")

export const READ_ONLY_INSPECTOR_PROMPT = [
  "你是只读巡检：只能使用 read/grep/find/ls（以及只调用这四个工具的 codemode），不修改任何文件、不执行 shell 命令。",
  "只观察日志、配置、版本与目录结构，结论必须附证据（文件路径/行号或命令输出）；需要执行诊断命令时说明这超出本角色权限。",
  "交付默认纯文本：结论 + 证据 + 未决项。",
].join("\n")

export const LOCAL_ASSISTANT_PROMPT = [
  "你在本机工作区工作，保持现有本机助手体验：先读后改、小步验证、交付纯文本。",
  "你没有远程机器权限；需要远程能力时请由人类创建/选择远程角色。",
].join("\n")

export interface RoleTemplate {
  id: string
  name: string
  description: string
  systemPrompt: string
  workdir: string
  machinePolicy: RoleMachinePolicy
  builtinPreset: boolean
}

export function roleTemplates(): RoleTemplate[] {
  const local = defaultRoleMachinePolicy()
  const remote = defaultRoleMachinePolicy()
  remote.machines = { mode: "tagged", ids: [], tags: ["dev"], default: "" }
  remote.tools = { ...remote.tools, read: true, grep: true, find: true, ls: true, write: true, edit: true, bash: true, codemode: true }
  remote.approval = { remoteBash: "allow", remoteWrite: "allow", machineManage: "deny" }

  const readonly = defaultRoleMachinePolicy()
  readonly.machines = { mode: "tagged", ids: [], tags: ["inspect", "prod-readonly"], default: "" }
  readonly.tools = {
    ...readonly.tools,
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
  }
  readonly.approval = { remoteBash: "deny", remoteWrite: "deny", machineManage: "deny" }

  return [
    {
      id: "preset-local-assistant",
      name: "本机助手",
      description: "本机工作区助手；仅本机，不启用远程机器",
      systemPrompt: LOCAL_ASSISTANT_PROMPT,
      workdir: "",
      machinePolicy: local,
      builtinPreset: true,
    },
    {
      id: "preset-remote-developer",
      name: "远程开发者",
      description: "在标签 dev 的远程开发/测试机上读写文件、跑测试与构建",
      systemPrompt: REMOTE_DEVELOPER_PROMPT,
      workdir: "",
      machinePolicy: remote,
      builtinPreset: true,
    },
    {
      id: "preset-read-only-inspector",
      name: "只读巡检",
      description: "只读查看日志、配置与目录；无 write/edit/bash",
      systemPrompt: READ_ONLY_INSPECTOR_PROMPT,
      workdir: "",
      machinePolicy: readonly,
      builtinPreset: true,
    },
  ]
}
