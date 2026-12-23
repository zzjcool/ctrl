import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { CapabilityError } from "../capabilities/service.ts"
import type { CapabilityService } from "../capabilities/service.ts"
import { capabilityStatus } from "../shared/capability-types.ts"
import type { Capability, CapabilityKind } from "../shared/capability-types.ts"
import type { CtrlPiLocation } from "../shared/ctrl-pi.ts"
import type { Role } from "../shared/role-types.ts"
import type { ToolResult, ToolSpec } from "../engine/types.ts"
import { countLimit, limitExceededMessage } from "../shared/limits.ts"
import type { RoleService } from "./roles.ts"

export const INSTALL_CAPABILITY_TOOL_NAMES = ["install_capability"] as const

const KINDS = ["skill", "mcp", "extension"] as const

const INSTALL_KEYS = [
  "kind",
  "name",
  "description",
  "path",
  "content",
  "type",
  "url",
  "headers",
  "oauth",
  "auth",
  "command",
  "args",
  "env",
  "cwd",
  "config",
  "exposure",
  "timeout",
  "role",
  "enabled",
  "source",
] as const

const MCP_FLAT_KEYS = ["type", "url", "headers", "oauth", "auth", "command", "args", "env", "cwd", "exposure", "timeout"] as const

const STRING_KEYS = ["name", "description", "path", "content", "url", "command", "cwd", "role", "type"] as const
const OBJECT_KEYS = ["headers", "oauth", "auth", "env", "config", "source"] as const
const MAX_SOURCE_ENTRIES = 4000
const MAX_SOURCE_BYTES = 20 * 1024 * 1024
export const ROLE_BINDING_MAX = 64
export const ROLE_BINDING_LIMIT = countLimit(ROLE_BINDING_MAX), ROLE_BINDING_MAX_HARD = ROLE_BINDING_LIMIT.hard

const INSTALL_CAPABILITY_DESCRIPTION =
  "Install or update a ctrl capability in one command: kind=mcp (remote url https/loopback + headers/oauth, or stdio command/args/env/cwd), kind=skill (path with SKILL.md or content with YAML frontmatter), kind=extension (plugin path with index.*, package.json or exported entry). Same kind+name updates in place (idempotent, never duplicates); validates and probes automatically (MCP connects and lists tools; unauthorized returns needsAuth + OAuth guidance, never fakes success); optional role binds idempotently; secrets stay masked; new Focus sessions load it without restart. " +
  "Limits: mcp name ≤80 letters/digits/_/-, extension name ≤80 chars, skill name ≤64 lowercase letters/digits/hyphens; description ≤2000 (skill frontmatter ≤1024); source path must be real (no symlinks) and not inside sensitive dirs (/etc, /proc, /sys, /dev, /usr, /var/lib, ~/.ssh, ~/.aws, ctrl secrets/agents); MCP url must be https except localhost/127.0.0.1/[::1] and cannot embed credentials; role bindings ≤64. Example: {kind:\"mcp\",name:\"google-calendar\",url:\"https://calendarmcp.googleapis.com/mcp/v1\",oauth:{scope:\"https://www.googleapis.com/auth/calendar\"},role:\"Google Calendar 专家\"}."

const INSTALL_CAPABILITY_PARAMETERS = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: [...KINDS],
      description: "skill, mcp or extension (插件用 extension); required",
    },
    name: {
      type: "string",
      description:
        "Capability name: mcp ≤80 letters/digits/_/- (required); skill ≤64 lowercase letters/digits/hyphens (optional, derived from SKILL.md); extension ≤80 chars (optional, derived from path). Same kind+name updates in place (idempotent).",
    },
    description: { type: "string", description: "Description ≤2000 chars (skill frontmatter description ≤1024 chars)." },
    path: {
      type: "string",
      description:
        "Source path (absolute, or relative to workspace): skill = file or directory containing SKILL.md; extension = file or directory with index.ts/js/mjs/cjs, package.json or export default/module.exports. Symlinks and sensitive dirs (/etc, /proc, /sys, /dev, /usr, /var/lib, ~/.ssh, ~/.aws, ctrl secrets/agents) are rejected; source is copied into the managed capability directory.",
    },
    content: {
      type: "string",
      description: "Skill SKILL.md content with YAML frontmatter (name + description); mutually exclusive with path, required when path is omitted.",
    },
    type: {
      type: "string",
      enum: ["stdio", "http", "streamable-http"],
      description: "MCP transport type; url defaults to streamable-http, command defaults to stdio. Mutually exclusive with config.",
    },
    url: {
      type: "string",
      description:
        "MCP remote URL: must be https except localhost/127.0.0.1/[::1], valid http(s) URL without embedded credentials (use headers or oauth). Mutually exclusive with command and config.",
    },
    headers: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "MCP remote headers key→string map; literal values become masked secrets.",
    },
    oauth: {
      type: "object",
      description:
        "MCP remote OAuth config: clientId, clientSecret (masked), callbackPort integer 1–65535, callbackUrl http loopback, scope, authServerMetadataUrl (https except loopback), clientName, clientRegistration auto|cimd|dcr.",
    },
    auth: {
      type: "object",
      description: "MCP remote provider-token auth config, e.g. {provider:\"mycompany\"}; requires https except loopback.",
    },
    command: { type: "string", description: "MCP stdio executable (not a shell string; put arguments in args)." },
    args: {
      type: "array",
      items: { type: "string" },
      description: "MCP stdio argument strings.",
    },
    env: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "MCP stdio env key→string map; literal values become masked secrets.",
    },
    cwd: { type: "string", description: "MCP stdio working directory." },
    exposure: {
      type: "string",
      enum: ["codemode", "deferred", "direct", "hidden"],
      description: "MCP tool exposure; default codemode.",
    },
    timeout: { type: "number", description: "MCP timeout positive number in seconds (default 60)." },
    config: {
      type: "object",
      description:
        "Full MCP config object (type stdio|http|streamable-http, url or command, args/env/headers/oauth/auth/cwd/exposure/timeout); alternative to flat MCP fields.",
    },
    role: {
      type: "string",
      description:
        "Optional role id or exact name to bind the installed capability to (appended idempotently to its skills/mcpServers/extensions list; each list ≤64 names).",
    },
    enabled: {
      type: "boolean",
      description: "Enabled flag; new capabilities default true, updates preserve the existing value when omitted.",
    },
    source: {
      type: "object",
      description: "Optional source metadata object (type/path/package/ref/version/origin strings).",
    },
  },
  required: ["kind"],
  additionalProperties: false,
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ok(output: string): ToolResult {
  return { ok: true, output }
}

function fail(output: string): ToolResult {
  return { ok: false, output }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unknownKeys(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key) && args[key] !== undefined)
  if (extra.length === 0) return undefined
  return `unexpected parameter(s): ${extra.join(", ")}`
}

function parseKind(raw: unknown): { value?: CapabilityKind; problem?: string } {
  if (raw === undefined || raw === null) return { problem: "kind is required: skill, mcp or extension (插件用 extension)" }
  if (typeof raw !== "string" || !(KINDS as readonly string[]).includes(raw)) {
    return { problem: `kind 当前 ${JSON.stringify(raw)}，必须是 skill, mcp or extension（插件用 extension）` }
  }
  return { value: raw as CapabilityKind }
}

function precheckTypes(args: Record<string, unknown>): string | undefined {
  for (const key of STRING_KEYS) {
    if (args[key] !== undefined && typeof args[key] !== "string") {
      return `${key} must be a string（当前 ${typeof args[key]}）`
    }
  }
  for (const key of OBJECT_KEYS) {
    if (args[key] !== undefined && !isRecord(args[key])) {
      return `${key} must be an object（示例 ${key === "config" ? "{url:\"https://example.com/mcp\"}" : "{key:\"value\"}"}）`
    }
  }
  if (args.args !== undefined && (!Array.isArray(args.args) || !args.args.every((entry) => typeof entry === "string"))) {
    return `args must be an array of strings（当前 ${JSON.stringify(args.args)}，示例 [\"-m\",\"server\"]）`
  }
  if (args.enabled !== undefined && typeof args.enabled !== "boolean") {
    return `enabled must be a boolean（当前 ${JSON.stringify(args.enabled)}）`
  }
  if (args.timeout !== undefined && (typeof args.timeout !== "number" || !Number.isFinite(args.timeout) || args.timeout <= 0)) {
    return `timeout must be a positive number（当前 ${JSON.stringify(args.timeout)}，示例 60）`
  }
  return undefined
}

function resolveInputPath(raw: string, cwd: string | undefined, config: CtrlPiLocation): string {
  const base = cwd !== undefined && cwd.trim() !== "" ? cwd : config.ctrlRoot
  return path.resolve(base, raw)
}

function isInside(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`)
}

function deniedSourceReason(target: string, config: CtrlPiLocation): string | undefined {
  const home = homedir()
  const parsedRoot = path.parse(target).root
  if (target === parsedRoot) return "filesystem root"
  const denied = [
    "/etc",
    "/proc",
    "/sys",
    "/dev",
    "/boot",
    "/bin",
    "/sbin",
    "/usr",
    "/lib",
    "/lib32",
    "/lib64",
    "/run",
    "/var/lib",
    path.join(config.ctrlRoot, "secrets"),
    path.join(config.ctrlRoot, "agents"),
    config.agentDir,
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
    path.join(home, ".kube"),
    path.join(home, ".docker"),
    path.join(home, ".config"),
    path.join(home, ".pi", "agent"),
  ]
  for (const root of denied) {
    if (isInside(target, path.resolve(root))) return root
  }
  for (const segment of target.split(path.sep)) {
    if ([".ssh", ".aws", ".gnupg", ".kube", ".docker"].includes(segment)) return segment
  }
  return undefined
}

function digestOfPath(target: string): { kind: "file" | "dir"; digest: string; entries: number } {
  const hash = createHash("sha256")
  let entries = 0
  const info = lstatSync(target)
  if (info.isSymbolicLink()) throw new Error(`symbolic links are not allowed in install source: ${target}`)
  if (info.isFile()) {
    if (info.size > MAX_SOURCE_BYTES) {
      throw new Error(`install source file ${target} is ${info.size} bytes, over the ${MAX_SOURCE_BYTES} byte limit`)
    }
    hash.update(`f:${path.basename(target)}\n`)
    hash.update(readFileSync(target))
    return { kind: "file", digest: hash.digest("hex"), entries: 1 }
  }
  if (!info.isDirectory()) throw new Error(`install source must be a regular file or directory: ${target}`)
  const stack: string[] = [""]
  while (stack.length > 0) {
    const rel = stack.pop() as string
    const abs = rel === "" ? target : path.join(target, rel)
    const entry = lstatSync(abs)
    if (entry.isSymbolicLink()) throw new Error(`symbolic links are not allowed in install source: ${abs}`)
    if (entry.isDirectory()) {
      entries += 1
      if (entries > MAX_SOURCE_ENTRIES) {
        throw new Error(`install source has more than ${MAX_SOURCE_ENTRIES} entries; trim the directory and retry`)
      }
      hash.update(`d:${rel}\n`)
      for (const name of readdirSync(abs).sort()) stack.push(rel === "" ? name : path.join(rel, name))
      continue
    }
    if (entry.isFile()) {
      entries += 1
      if (entries > MAX_SOURCE_ENTRIES) {
        throw new Error(`install source has more than ${MAX_SOURCE_ENTRIES} entries; trim the directory and retry`)
      }
      if (entry.size > MAX_SOURCE_BYTES) {
        throw new Error(`install source file ${abs} is ${entry.size} bytes, over the ${MAX_SOURCE_BYTES} byte limit`)
      }
      hash.update(`f:${rel}\n`)
      hash.update(readFileSync(abs))
      hash.update("\n")
      continue
    }
    throw new Error(`unsupported file type in install source: ${abs}`)
  }
  return { kind: "dir", digest: hash.digest("hex"), entries }
}

function checkSourcePath(rawPath: string, resolved: string, config: CtrlPiLocation): { problem?: string; digest?: ReturnType<typeof digestOfPath> } {
  if (rawPath.trim() === "") return { problem: "path must be a non-empty string" }
  if (!existsSync(resolved)) return { problem: `path does not exist: ${resolved}` }
  let info
  try {
    info = lstatSync(resolved)
  } catch (error) {
    return { problem: `path cannot be read: ${resolved}: ${errorText(error)}` }
  }
  if (info.isSymbolicLink()) {
    return { problem: `symbolic links are not allowed as install source: ${resolved}（请复制到真实目录后再安装）` }
  }
  const reason = deniedSourceReason(resolved, config)
  if (reason !== undefined) {
    return { problem: `path is blocked: ${resolved} is inside sensitive location ${reason}（不允许从系统/凭证目录安装；请把来源放到工作区或 /tmp）` }
  }
  let real: string
  try {
    real = realpathSync(resolved)
  } catch (error) {
    return { problem: `path cannot be resolved: ${resolved}: ${errorText(error)}` }
  }
  const realReason = deniedSourceReason(real, config)
  if (realReason !== undefined) {
    return { problem: `path is blocked: ${resolved} resolves inside sensitive location ${realReason}` }
  }
  try {
    const digest = digestOfPath(real)
    return { digest }
  } catch (error) {
    return { problem: errorText(error) }
  }
}

function formatDraftError(draft: { error?: string; field?: string; warnings?: string[] }): string {
  const base = draft.error ?? "invalid capability"
  return draft.field === undefined ? base : `${base} (field: ${draft.field})`
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!isRecord(value)) return value
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) result[key] = canonical(value[key])
  return result
}

function hasSecretInput(config: Record<string, unknown>): boolean {
  for (const field of ["env", "headers"]) {
    const value = config[field]
    if (!isRecord(value)) continue
    for (const entry of Object.values(value)) {
      if (typeof entry === "string" && entry !== "" && !entry.startsWith("${") && !entry.startsWith("!")) return true
    }
  }
  if (isRecord(config.oauth)) {
    const secret = config.oauth.clientSecret
    if (typeof secret === "string" && secret !== "" && !secret.startsWith("${") && !secret.startsWith("!")) return true
  }
  return false
}

function configEquivalent(existing: Record<string, unknown>, desired: Record<string, unknown>): boolean {
  if (hasSecretInput(desired)) return false
  return JSON.stringify(canonical(existing)) === JSON.stringify(canonical(desired))
}

function roleFieldOf(kind: CapabilityKind): "skills" | "mcpServers" | "extensions" {
  if (kind === "skill") return "skills"
  if (kind === "mcp") return "mcpServers"
  return "extensions"
}

function boundRolesOf(roles: readonly Role[], capability: Capability): Array<{ id: string; name: string }> {
  const field = roleFieldOf(capability.kind)
  return roles.filter((role) => role[field].includes(capability.name)).map((role) => ({ id: role.id, name: role.name }))
}

function enrichCapability(capability: Capability, roles: readonly Role[]): Record<string, unknown> {
  return {
    ...capability,
    status: capabilityStatus(capability.enabled, capability.validation),
    boundRoles: boundRolesOf(roles, capability),
  }
}

function capabilityFailure(error: unknown, forceHint: boolean = false): ToolResult {
  let message = errorText(error)
  if (error instanceof CapabilityError && error.body !== undefined) {
    const body = error.body
    if (typeof body.field === "string") message = `${message} (field: ${body.field})`
    if (Array.isArray(body.roles) && body.roles.length > 0) {
      const refs = body.roles
        .map((entry) => {
          if (!isRecord(entry)) return String(entry)
          const id = typeof entry.id === "string" ? entry.id : ""
          const name = typeof entry.name === "string" ? entry.name : ""
          if (id !== "" && name !== "") return `${id} (${name})`
          return id !== "" ? id : name
        })
        .filter((entry) => entry !== "")
        .join(", ")
      if (refs !== "") message = `${message}; referenced by role(s): ${refs}`
      if (forceHint && error.status === 409) {
        message = `${message}; pass force=true to unlink those roles and delete the capability`
      }
    }
  }
  return fail(message)
}

async function resolveCapabilityByName(
  service: CapabilityService,
  kind: CapabilityKind,
  name: string,
): Promise<Capability | undefined> {
  const listed = await service.listCapabilities(kind)
  return listed.capabilities.find((entry) => entry.kind === kind && entry.name === name)
}

function nextStepsOf(opts: {
  kind: CapabilityKind
  capability: Capability
  validation: Record<string, unknown>
  role?: Role
  roleField?: string
  bindingAdded?: boolean
}): string[] {
  const { kind, capability, validation, role, roleField, bindingAdded } = opts
  const steps: string[] = []
  const ok = validation.ok === true
  const details = isRecord(validation.details) ? validation.details : {}
  const needsAuth = !ok && details.needsAuth === true
  if (needsAuth) {
    steps.push(
      `Capability saved but NOT connected: ${typeof validation.error === "string" ? validation.error : "authorization required"}. Remote MCP needs OAuth authorization; it is not marked healthy.`,
    )
    const auth = isRecord(details.auth) ? details.auth : undefined
    if (auth !== undefined && typeof auth.authorizationEndpoint === "string" && auth.authorizationEndpoint !== "") {
      const scope = typeof auth.scope === "string" && auth.scope !== "" ? ` (scope: ${auth.scope})` : ""
      steps.push(`OAuth authorization endpoint: ${auth.authorizationEndpoint}${scope}`)
    }
    if (auth !== undefined && typeof auth.signInHint === "string" && auth.signInHint !== "") steps.push(auth.signInHint)
    steps.push(
      `After OAuth authorization, re-run install_capability with the same name or role_capability({resource:"capability",action:"probe",id:"${capability.id}"}) to verify.`,
    )
  } else if (!ok) {
    steps.push(
      `Capability saved with status error: ${typeof validation.error === "string" ? validation.error : "probe failed"}. Fix the source/config and re-run install_capability with the same kind+name to update it.`,
    )
  } else if (kind === "mcp") {
    const count = typeof details.toolCount === "number" ? details.toolCount : undefined
    const tools = Array.isArray(details.tools) ? details.tools.filter((entry): entry is string => typeof entry === "string") : []
    steps.push(
      `Probe passed${count === undefined ? "" : `: ${count} tool(s)${tools.length > 0 ? ` (${tools.slice(0, 8).join(", ")}${tools.length > 8 ? "…" : ""})` : ""}`}; MCP capability is ready.`,
    )
  } else if (kind === "skill") {
    steps.push("Validation passed; skill content and source files are stored in the managed capability directory.")
  } else {
    steps.push("Validation passed; extension source is copied into the managed capability directory and entry export is valid.")
  }
  if (role !== undefined && roleField !== undefined) {
    if (bindingAdded === true) {
      steps.push(
        `Bound to role "${role.name}" (${roleField}); new Focus sessions opened with that role will include it. Existing Focus snapshots stay unchanged.`,
      )
    } else {
      steps.push(`Already bound to role "${role.name}" (${roleField}); no duplicate binding was added.`)
    }
  } else {
    steps.push(
      `Not bound to a role; pass role:"<role id or name>" to install_capability or update a role's ${kind === "skill" ? "skills" : kind === "mcp" ? "mcpServers" : "extensions"} list with role_capability.`,
    )
  }
  steps.push("No ctrl restart needed: new Focus sessions load the updated capability registry; existing Focus sessions keep their snapshot.")
  return steps
}

async function installSkill(
  args: Record<string, unknown>,
  service: CapabilityService,
  config: CtrlPiLocation,
  cwd: string | undefined,
): Promise<{ capability: Capability; action: "created" | "updated" | "unchanged" }> {
  const rawPath = typeof args.path === "string" ? args.path.trim() : ""
  const content = typeof args.content === "string" ? args.content : ""
  if (rawPath !== "" && content.trim() !== "") {
    return Promise.reject(new Error("skill accepts either path or content, not both（示例 {kind:\"skill\",path:\"/path/to/skill-dir\"} 或 {kind:\"skill\",content:\"---\\nname: my-skill\\ndescription: ...\\n---\\n...\"}）"))
  }
  if (rawPath === "" && content.trim() === "") {
    return Promise.reject(
      new Error("skill requires path (local file or directory containing SKILL.md) or content (SKILL.md text with YAML frontmatter); path/content both empty"),
    )
  }
  const resolved = rawPath === "" ? "" : resolveInputPath(rawPath, cwd, config)
  if (resolved !== "") {
    const checked = checkSourcePath(rawPath, resolved, config)
    if (checked.problem !== undefined) throw new Error(checked.problem)
  }
  const draftInput: Record<string, unknown> = { kind: "skill" }
  for (const key of ["name", "description", "source"] as const) {
    if (args[key] !== undefined) draftInput[key] = args[key]
  }
  if (resolved !== "") draftInput.path = resolved
  if (content.trim() !== "") draftInput.content = content
  const draft = await service.validateDraft(draftInput)
  if (!draft.ok || draft.normalized?.kind !== "skill") {
    throw new CapabilityError(400, formatDraftError(draft), draft.field === undefined ? undefined : { field: draft.field })
  }
  const normalized = draft.normalized
  const existing = await resolveCapabilityByName(service, "skill", normalized.name)
  const enabled = typeof args.enabled === "boolean" ? args.enabled : undefined
  if (existing !== undefined) {
    const existingPath = typeof existing.config.path === "string" ? existing.config.path : ""
    const existingContent = existingPath !== "" && existsSync(existingPath) ? readFileSync(existingPath, "utf8") : ""
    const contentSame = existingContent === normalized.content
    const descriptionSame = existing.description === normalized.description
    const enabledSame = enabled === undefined || existing.enabled === enabled
    const pathSame = resolved === "" || existing.source.path === resolved
    if (contentSame && descriptionSame && enabledSame && pathSame) {
      return { capability: existing, action: "unchanged" }
    }
    const patch: Record<string, unknown> = {
      description: normalized.description,
      ...(resolved !== "" ? { path: resolved } : { content: normalized.content }),
    }
    if (enabled !== undefined) patch.enabled = enabled
    if (args.source !== undefined) patch.source = args.source
    const updated = await service.updateCapability(existing.id, patch)
    return { capability: updated, action: "updated" }
  }
  const input: Record<string, unknown> = {
    kind: "skill",
    name: normalized.name,
    description: normalized.description,
    ...(resolved !== "" ? { path: resolved } : { content: normalized.content }),
  }
  if (enabled !== undefined) input.enabled = enabled
  if (args.source !== undefined) input.source = args.source
  const created = await service.createCapability(input)
  return { capability: created, action: "created" }
}

function mcpConfigFromArgs(args: Record<string, unknown>): Record<string, unknown> {
  const configured = args.config !== undefined
  const flatUsed = MCP_FLAT_KEYS.filter((key) => args[key] !== undefined)
  if (configured && flatUsed.length > 0) {
    throw new Error(
      `provide either config or flat MCP fields (${MCP_FLAT_KEYS.join(", ")}), not both; move ${flatUsed.join(", ")} into config or drop config`,
    )
  }
  if (configured) {
    if (!isRecord(args.config)) throw new Error("config must be an object")
    return { ...args.config }
  }
  const config: Record<string, unknown> = {}
  for (const key of MCP_FLAT_KEYS) {
    if (args[key] !== undefined) config[key] = args[key]
  }
  if (config.type === undefined) {
    if (typeof config.url === "string" && config.url.trim() !== "") config.type = "streamable-http"
    else if (typeof config.command === "string" && config.command.trim() !== "") config.type = "stdio"
  }
  if (config.url === "") delete config.url
  if (config.command === "") delete config.command
  return config
}

async function installMcp(
  args: Record<string, unknown>,
  service: CapabilityService,
): Promise<{ capability: Capability; action: "created" | "updated" | "unchanged" }> {
  const name = typeof args.name === "string" ? args.name.trim() : ""
  if (name === "") {
    throw new Error(
      "name is required for kind=mcp: ≤80 chars letters/digits/_/- (current empty; example google-calendar)",
    )
  }
  const config = mcpConfigFromArgs(args)
  if (Object.keys(config).length === 0) {
    throw new Error(
      "MCP server needs url (remote) or command (stdio): provide {url:\"https://mcp.example.com/mcp\"} or {command:\"npx\",args:[\"-y\",\"@modelcontextprotocol/server-filesystem\",\".\"]}",
    )
  }
  const draftInput: Record<string, unknown> = { kind: "mcp", name, config }
  if (args.description !== undefined) draftInput.description = args.description
  if (args.source !== undefined) draftInput.source = args.source
  const draft = await service.validateDraft(draftInput)
  if (!draft.ok || draft.normalized?.kind !== "mcp") {
    throw new CapabilityError(400, formatDraftError(draft), draft.field === undefined ? undefined : { field: draft.field })
  }
  const normalized = draft.normalized
  const desiredConfig = normalized.config
  const enabled = typeof args.enabled === "boolean" ? args.enabled : undefined
  const existing = await resolveCapabilityByName(service, "mcp", normalized.name)
  if (existing !== undefined) {
    const descriptionSame = args.description === undefined || existing.description === String(args.description).trim()
    const enabledSame = enabled === undefined || existing.enabled === enabled
    const configSame = configEquivalent(existing.config, desiredConfig)
    if (descriptionSame && enabledSame && configSame && args.source === undefined) {
      return { capability: existing, action: "unchanged" }
    }
    const patch: Record<string, unknown> = { config: desiredConfig }
    if (args.description !== undefined) patch.description = args.description
    if (enabled !== undefined) patch.enabled = enabled
    if (args.source !== undefined) patch.source = args.source
    const updated = await service.updateCapability(existing.id, patch)
    return { capability: updated, action: "updated" }
  }
  const input: Record<string, unknown> = {
    kind: "mcp",
    name: normalized.name,
    description: normalized.description,
    config: desiredConfig,
  }
  if (enabled !== undefined) input.enabled = enabled
  if (args.source !== undefined) input.source = args.source
  const created = await service.createCapability(input)
  return { capability: created, action: "created" }
}

async function installExtension(
  args: Record<string, unknown>,
  service: CapabilityService,
  config: CtrlPiLocation,
  cwd: string | undefined,
): Promise<{ capability: Capability; action: "created" | "updated" | "unchanged" }> {
  const rawPath = typeof args.path === "string" ? args.path.trim() : ""
  if (rawPath === "") {
    throw new Error("extension requires path (file or directory with index.*, package.json or export default/module.exports)")
  }
  const resolved = resolveInputPath(rawPath, cwd, config)
  const checked = checkSourcePath(rawPath, resolved, config)
  if (checked.problem !== undefined) throw new Error(checked.problem)
  const sourceInfo = statSync(resolved)
  let name = typeof args.name === "string" ? args.name.trim() : ""
  if (name === "") {
    const base = sourceInfo.isDirectory() ? path.basename(resolved) : path.basename(resolved, path.extname(resolved))
    name = base
  }
  if (name === "") throw new Error(`cannot derive extension name from path ${resolved}; pass name explicitly`)
  const draftInput: Record<string, unknown> = { kind: "extension", name, path: resolved }
  if (args.description !== undefined) draftInput.description = args.description
  if (args.source !== undefined) draftInput.source = args.source
  const draft = await service.validateDraft(draftInput)
  if (!draft.ok || draft.normalized?.kind !== "extension") {
    throw new CapabilityError(400, formatDraftError(draft), draft.field === undefined ? undefined : { field: draft.field })
  }
  const normalized = draft.normalized
  const enabled = typeof args.enabled === "boolean" ? args.enabled : undefined
  const existing = await resolveCapabilityByName(service, "extension", normalized.name)
  if (existing !== undefined) {
    const descriptionSame = args.description === undefined || existing.description === String(args.description).trim()
    const enabledSame = enabled === undefined || existing.enabled === enabled
    const sourceSame = existing.source.path === normalized.path
    const managedBase = path.join(config.ctrlRoot, "capabilities", "extensions", existing.id)
    let digestSame = false
    if (sourceSame && checked.digest !== undefined && existsSync(managedBase)) {
      try {
        const managedTarget =
          checked.digest.kind === "file"
            ? typeof existing.config.path === "string"
              ? existing.config.path
              : path.join(managedBase, path.basename(normalized.path))
            : managedBase
        const managedDigest = digestOfPath(managedTarget)
        digestSame = managedDigest.kind === checked.digest.kind && managedDigest.digest === checked.digest.digest
      } catch {
        digestSame = false
      }
    }
    if (descriptionSame && enabledSame && sourceSame && digestSame && args.source === undefined) {
      return { capability: existing, action: "unchanged" }
    }
    const patch: Record<string, unknown> = { path: normalized.path }
    if (args.description !== undefined) patch.description = args.description
    if (enabled !== undefined) patch.enabled = enabled
    if (args.source !== undefined) patch.source = args.source
    const updated = await service.updateCapability(existing.id, patch)
    return { capability: updated, action: "updated" }
  }
  const input: Record<string, unknown> = {
    kind: "extension",
    name: normalized.name,
    description: args.description ?? normalized.description,
    path: normalized.path,
  }
  if (enabled !== undefined) input.enabled = enabled
  if (args.source !== undefined) input.source = args.source
  const created = await service.createCapability(input)
  return { capability: created, action: "created" }
}

function resolveInstallRole(roleRef: string, roleService: RoleService): { role?: Role; failure?: ToolResult } {
  if (roleRef === "") return {}
  const role = roleService.resolveRole(roleRef)
  if (role !== undefined) return { role }
  const roles = roleService.listRoles()
  const available =
    roles.length === 0
      ? "no roles exist; omit role to install globally or create one with role_capability"
      : `available roles: ${roles.slice(0, 12).map((entry) => `${entry.name} (${entry.id})`).join(", ")}${roles.length > 12 ? "…" : ""}`
  return { failure: fail(`role not found: ${roleRef}; ${available}`) }
}

async function bindInstalledRole(
  role: Role | undefined,
  capability: Capability,
  roleService: RoleService,
): Promise<{ boundRole?: Role; added: boolean; failure?: ToolResult }> {
  if (role === undefined) return { added: false }
  const field = roleFieldOf(capability.kind)
  const current = role[field]
  if (current.includes(capability.name)) return { boundRole: role, added: false }
  if (current.length >= ROLE_BINDING_MAX_HARD) {
    return { added: false, failure: fail(limitExceededMessage({
      prefix: `role "${role.name}" `, label: field, current: current.length + 1, spec: ROLE_BINDING_LIMIT, kind: "count",
      fix: `请先移除一个绑定再重试（示例 role_capability(resource=role,action=update,id:"${role.id}",${field}:[...]）；原有 ${current.length} 项）`,
    })) }
  }
  const boundRole = await roleService.updateRole(role.id, { [field]: [...current, capability.name] })
  return { boundRole, added: true }
}

async function executeInstall(
  args: Record<string, unknown>,
  service: CapabilityService,
  roleService: RoleService,
  config: CtrlPiLocation,
  cwd: string | undefined,
): Promise<ToolResult> {
  const extra = unknownKeys(args, INSTALL_KEYS)
  if (extra !== undefined) return fail(`${extra}; install_capability accepts: ${INSTALL_KEYS.join(", ")}`)
  const kind = parseKind(args.kind)
  if (kind.problem !== undefined || kind.value === undefined) return fail(kind.problem ?? "kind is required")
  const typeProblem = precheckTypes(args)
  if (typeProblem !== undefined) return fail(typeProblem)
  const roleRef = typeof args.role === "string" ? args.role.trim() : ""
  const resolvedRole = resolveInstallRole(roleRef, roleService)
  if (resolvedRole.failure !== undefined) return resolvedRole.failure
  try {
    const installed =
      kind.value === "skill"
        ? await installSkill(args, service, config, cwd)
        : kind.value === "mcp"
          ? await installMcp(args, service)
          : await installExtension(args, service, config, cwd)
    const capability = installed.capability
    const binding = await bindInstalledRole(resolvedRole.role, capability, roleService)
    if (binding.failure !== undefined) return binding.failure
    const boundRole = binding.boundRole
    const validation = await service.validateCapability(capability.id, true)
    const fresh = await service.getCapability(capability.id)
    const currentCapability = fresh ?? capability
    const roles = roleService.listRoles()
    const needsAuth = validation.ok === false && isRecord(validation.details) && validation.details.needsAuth === true
    const result: Record<string, unknown> = {
      installed: true,
      action: installed.action,
      created: installed.action === "created",
      updated: installed.action === "updated",
      unchanged: installed.action === "unchanged",
      capability: enrichCapability(currentCapability, roles),
      probe: validation,
      ...(needsAuth ? { needsAuth: true } : {}),
      ...(boundRole === undefined
        ? {}
        : {
            roleBinding: {
              roleId: boundRole.id,
              roleName: boundRole.name,
              field: roleFieldOf(capability.kind),
              added: binding.added,
              bound: true,
            },
          }),
      nextSteps: nextStepsOf({
        kind: capability.kind,
        capability: currentCapability,
        validation: validation as unknown as Record<string, unknown>,
        ...(boundRole === undefined ? {} : { role: boundRole, roleField: roleFieldOf(capability.kind), bindingAdded: binding.added }),
      }),
    }
    return ok(JSON.stringify(result))
  } catch (error) {
    return capabilityFailure(error)
  }
}

export function createMainInstallCapabilityTools(
  capabilityService: CapabilityService,
  roleService: RoleService,
  config: CtrlPiLocation,
): ToolSpec[] {
  return [
    {
      name: "install_capability",
      description: INSTALL_CAPABILITY_DESCRIPTION,
      parameters: INSTALL_CAPABILITY_PARAMETERS,
      async execute(args, ctx): Promise<ToolResult> {
        return await executeInstall(args, capabilityService, roleService, config, ctx.cwd)
      },
    },
  ]
}

