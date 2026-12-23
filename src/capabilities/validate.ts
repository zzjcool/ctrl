import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { isCapabilityKind, isRecord, type CapabilityKind } from "../shared/capability-types.ts"
import { charLimit, limitExceededMessage } from "../shared/limits.ts"
import type { LimitSpec } from "../shared/limits.ts"

export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
export const MCP_NAME_PATTERN = /^[A-Za-z0-9_-]+$/u

export const SKILL_NAME_MAX = 64
export const SKILL_NAME_LIMIT = charLimit(SKILL_NAME_MAX)
export const SKILL_NAME_MAX_HARD = SKILL_NAME_LIMIT.hard

export const MCP_NAME_MAX = 80
export const MCP_NAME_LIMIT = charLimit(MCP_NAME_MAX)
export const MCP_NAME_MAX_HARD = MCP_NAME_LIMIT.hard

export const EXTENSION_NAME_MAX = 80
export const EXTENSION_NAME_LIMIT = charLimit(EXTENSION_NAME_MAX)
export const EXTENSION_NAME_MAX_HARD = EXTENSION_NAME_LIMIT.hard

export const CAPABILITY_DESCRIPTION_MAX = 2000
export const CAPABILITY_DESCRIPTION_LIMIT = charLimit(CAPABILITY_DESCRIPTION_MAX)
export const CAPABILITY_DESCRIPTION_MAX_HARD = CAPABILITY_DESCRIPTION_LIMIT.hard

export const SKILL_DESCRIPTION_MAX = 1024
export const SKILL_DESCRIPTION_LIMIT = charLimit(SKILL_DESCRIPTION_MAX)
export const SKILL_DESCRIPTION_MAX_HARD = SKILL_DESCRIPTION_LIMIT.hard
const EXPOSURES = new Set(["codemode", "deferred", "direct", "hidden"])
const MCP_TYPES = new Set(["stdio", "http", "streamable-http"])

export interface NormalizedSkill {
  kind: "skill"
  name: string
  description: string
  content: string
  sourcePath?: string
  sourceType: "upload" | "local-path"
}

export interface NormalizedMcp {
  kind: "mcp"
  name: string
  description: string
  config: Record<string, unknown>
  sourceType: string
}

export interface NormalizedExtension {
  kind: "extension"
  name: string
  description: string
  path: string
  sourceType: string
}

export type NormalizedCapability = NormalizedSkill | NormalizedMcp | NormalizedExtension

export interface DraftResult {
  ok: boolean
  error?: string
  field?: string
  warnings: string[]
  details?: Record<string, unknown>
  normalized?: NormalizedCapability
}

export function draftError(error: string, field: string, warnings: string[] = []): DraftResult {
  return { ok: false, error, field, warnings }
}

export function isSkillName(name: string): boolean {
  return name.length <= SKILL_NAME_MAX_HARD && SKILL_NAME_PATTERN.test(name)
}

export function isMcpName(name: string): boolean {
  return name.length <= MCP_NAME_MAX_HARD && MCP_NAME_PATTERN.test(name)
}

export function isExtensionName(name: string): boolean {
  return name.length <= EXTENSION_NAME_MAX_HARD && !/[\u0000-\u001f\u007f]/u.test(name)
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1)
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1)
  return trimmed
}

function splitFrontmatter(content: string): { ok: true; head: string[]; body: string } | { ok: false; error: string } {
  const lines = content.replace(/\r\n/g, "\n").split("\n")
  if (lines[0]?.trim() !== "---") return { ok: false, error: "SKILL.md must start with YAML frontmatter" }
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === "---") {
      return { ok: true, head: lines.slice(1, index), body: lines.slice(index + 1).join("\n") }
    }
  }
  return { ok: false, error: "SKILL.md frontmatter is not closed" }
}

function frontmatterField(head: string[], key: string): string | undefined {
  for (const line of head) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line)
    if (match !== null && match[1] === key) return stripQuotes(match[2] ?? "")
  }
  return undefined
}

function withFrontmatter(head: string[], body: string, name: string, description: string): string {
  const next: string[] = []
  let hasName = false
  let hasDescription = false
  for (const line of head) {
    const match = /^([A-Za-z0-9_-]+)\s*:/u.exec(line)
    if (match !== null && match[1] === "name") {
      next.push(`name: ${name}`)
      hasName = true
      continue
    }
    if (match !== null && match[1] === "description") {
      next.push(`description: ${description}`)
      hasDescription = true
      continue
    }
    next.push(line)
  }
  if (!hasName) next.unshift(`name: ${name}`)
  if (!hasDescription) next.push(`description: ${description}`)
  return `---\n${next.join("\n")}\n---\n${body}`
}

function readSkillSource(pathValue: string): { ok: true; content: string; file: string; dir?: string } | { ok: false; error: string } {
  if (!existsSync(pathValue)) return { ok: false, error: `skill path does not exist: ${pathValue}` }
  let info
  try {
    info = statSync(pathValue)
  } catch (error) {
    return { ok: false, error: `skill path cannot be read: ${errorText(error)}` }
  }
  if (info.isDirectory()) {
    const file = path.join(pathValue, "SKILL.md")
    if (!existsSync(file)) return { ok: false, error: `SKILL.md not found in ${pathValue}` }
    try {
      return { ok: true, content: readFileSync(file, "utf8"), file, dir: pathValue }
    } catch (error) {
      return { ok: false, error: `SKILL.md cannot be read: ${errorText(error)}` }
    }
  }
  try {
    return { ok: true, content: readFileSync(pathValue, "utf8"), file: pathValue }
  } catch (error) {
    return { ok: false, error: `SKILL.md cannot be read: ${errorText(error)}` }
  }
}

function descriptionLimitProblem(label: string, description: string, spec: LimitSpec, max: number): string | undefined {
  const length = Array.from(description).length
  if (length <= spec.hard) return undefined
  return limitExceededMessage({
    label, current: length, spec, kind: "char",
    fix: `请缩短到 ≤${max} 字（示例：一句话说明能力用途）`,
  })
}

function skillNameProblem(name: string): DraftResult | undefined {
  const length = Array.from(name).length
  if (length > SKILL_NAME_MAX_HARD) {
    return draftError(limitExceededMessage({
      label: "skill name", current: length, spec: SKILL_NAME_LIMIT, kind: "char",
      fix: `请改成 ≤${SKILL_NAME_MAX} 字的小写字母/数字/连字符（示例 alpha-skill）`,
      detail: `当前值 ${JSON.stringify(name)}`,
    }), "name")
  }
  if (SKILL_NAME_PATTERN.test(name)) return undefined
  return draftError(
    `skill name 当前 ${JSON.stringify(name)}（${length} 字），必须是 ≤${SKILL_NAME_MAX} 字的小写字母/数字/连字符（提示上限 ${SKILL_NAME_MAX} 字，实际可接受至 ${SKILL_NAME_MAX_HARD} 字；^[a-z0-9]+(?:-[a-z0-9]+)*$，示例 alpha-skill）`,
    "name",
  )
}

function mcpNameProblem(name: string): DraftResult | undefined {
  const length = Array.from(name).length
  if (length > MCP_NAME_MAX_HARD) {
    return draftError(limitExceededMessage({
      label: "MCP name", current: length, spec: MCP_NAME_LIMIT, kind: "char",
      fix: `请改成 ≤${MCP_NAME_MAX} 字的字母/数字/下划线/连字符（示例 my-mcp）`,
      detail: `当前值 ${JSON.stringify(name)}`,
    }), "name")
  }
  if (MCP_NAME_PATTERN.test(name)) return undefined
  return draftError(
    `MCP name 当前 ${JSON.stringify(name)}（${length} 字），必须 ≤${MCP_NAME_MAX} 字且只含字母/数字/下划线/连字符（提示上限 ${MCP_NAME_MAX} 字，实际可接受至 ${MCP_NAME_MAX_HARD} 字；^[A-Za-z0-9_-]+$，示例 my-mcp）`,
    "name",
  )
}

function extensionNameProblem(name: string): DraftResult | undefined {
  const length = Array.from(name).length
  if (length > EXTENSION_NAME_MAX_HARD) {
    return draftError(limitExceededMessage({
      label: "extension name", current: length, spec: EXTENSION_NAME_LIMIT, kind: "char",
      fix: `请改成 ≤${EXTENSION_NAME_MAX} 字且不含控制字符的名称（示例 my-extension）`,
      detail: `当前值 ${JSON.stringify(name)}`,
    }), "name")
  }
  if (!/[\u0000-\u001f\u007f]/u.test(name)) return undefined
  return draftError(
    `extension name 当前 ${JSON.stringify(name)}（${length} 字），必须 ≤${EXTENSION_NAME_MAX} 字且不含控制字符（提示上限 ${EXTENSION_NAME_MAX} 字，实际可接受至 ${EXTENSION_NAME_MAX_HARD} 字；示例 my-extension）`,
    "name",
  )
}

export function validateSkillDraft(input: Record<string, unknown>, ctrlRoot: string): DraftResult {
  const warnings: string[] = []
  const rawPath = typeof input.path === "string" ? input.path.trim() : ""
  const rawContent = typeof input.content === "string" ? input.content : ""
  if (rawPath === "" && rawContent.trim() === "") {
    return draftError("skill requires content or path", "content")
  }
  let content = rawContent
  let sourcePath: string | undefined
  let baseName: string | undefined
  if (rawPath !== "") {
    const resolved = path.resolve(ctrlRoot, rawPath)
    const read = readSkillSource(resolved)
    if (!read.ok) return draftError(read.error, "path")
    if (rawContent.trim() === "") content = read.content
    sourcePath = resolved
    if (read.dir !== undefined) baseName = path.basename(read.dir)
    else if (path.basename(resolved) !== "SKILL.md") baseName = path.basename(resolved, path.extname(resolved))
  }
  const split = splitFrontmatter(content)
  if (!split.ok) return draftError(split.error, "content")
  const fmName = frontmatterField(split.head, "name")
  const fmDescription = frontmatterField(split.head, "description")
  const requestedName = typeof input.name === "string" ? input.name.trim() : ""
  let name = requestedName !== "" ? requestedName : fmName ?? baseName ?? ""
  if (name === "") return draftError("skill name is required", "name")
  const nameProblem = skillNameProblem(name)
  if (nameProblem !== undefined) return nameProblem
  if (requestedName !== "" && fmName !== undefined && fmName !== "" && fmName !== requestedName) {
    return draftError(`skill name does not match frontmatter name: ${fmName}`, "name")
  }
  const requestedDescription = typeof input.description === "string" ? input.description.trim() : ""
  const description = requestedDescription !== "" ? requestedDescription : fmDescription ?? ""
  if (description === "") return draftError("skill description is required", "description")
  const descriptionProblem = descriptionLimitProblem("skill description", description, SKILL_DESCRIPTION_LIMIT, SKILL_DESCRIPTION_MAX)
  if (descriptionProblem !== undefined) return draftError(descriptionProblem, "description")
  const finalContent = withFrontmatter(split.head, split.body, name, description)
  const scriptRefs = [...split.body.matchAll(/(?:scripts|references|assets)\/[\w./-]+/gu)].map((match) => match[0])
  for (const ref of [...new Set(scriptRefs)]) {
    if (rawPath !== "" && sourcePath !== undefined) {
      const base = sourcePath.endsWith("SKILL.md") ? path.dirname(sourcePath) : sourcePath
      if (!existsSync(path.join(base, ref))) warnings.push(`referenced file not found: ${ref}`)
    }
  }
  const sourceType: "upload" | "local-path" = rawPath !== "" ? "local-path" : "upload"
  return {
    ok: true,
    warnings,
    details: { name, description },
    normalized: {
      kind: "skill",
      name,
      description,
      content: finalContent,
      ...(sourcePath === undefined ? {} : { sourcePath }),
      sourceType,
    },
  }
}

function stringRecord(value: unknown, field: string): { ok: true; record: Record<string, unknown> } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, record: {} }
  if (!isRecord(value)) return { ok: false, error: `${field} must be an object` }
  const record: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key.trim() === "") return { ok: false, error: `${field} keys must be non-empty` }
    if (typeof entry === "string") {
      record[key] = entry
      continue
    }
    if (isRecord(entry) && entry.$secret === true) {
      record[key] = entry
      continue
    }
    return { ok: false, error: `${field}.${key} must be a string` }
  }
  return { ok: true, record }
}

function mcpWarnings(record: Record<string, unknown>): string[] {
  const warnings: string[] = []
  const env = isRecord(record.env) ? record.env : {}
  for (const [key, entry] of Object.entries(env)) {
    if (typeof entry !== "string") continue
    for (const match of entry.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
      if (process.env[match[1] as string] === undefined) warnings.push(`environment variable ${match[1]} is not set`)
    }
    if (entry.startsWith("!")) warnings.push(`env.${key} will execute a command`)
  }
  const headers = isRecord(record.headers) ? record.headers : {}
  for (const [key, entry] of Object.entries(headers)) {
    if (typeof entry === "string" && entry.startsWith("!")) warnings.push(`headers.${key} will execute a command`)
  }
  return [...new Set(warnings)]
}

function isLoopbackUrl(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  return host === "localhost" || host === "127.0.0.1" || host === "::1"
}

function validateMcpTransport(record: Record<string, unknown>): DraftResult {
  const rawType = record.type
  if (rawType !== undefined && (typeof rawType !== "string" || !MCP_TYPES.has(rawType))) {
    return draftError("MCP type must be stdio, http or streamable-http", "config.type")
  }
  const command = record.command
  const url = record.url
  if (command !== undefined && (typeof command !== "string" || command.trim() === "")) {
    return draftError("MCP command must be a non-empty string", "config.command")
  }
  if (url !== undefined && (typeof url !== "string" || url.trim() === "")) {
    return draftError("MCP url must be a non-empty string", "config.url")
  }
  if ((command === undefined || command === "") && (url === undefined || url === "")) {
    return draftError("MCP server needs a command or a url", "config")
  }
  if (typeof command === "string" && command.trim() !== "" && typeof url === "string" && url.trim() !== "") {
    return draftError("MCP server cannot set both command and url", "config")
  }
  return { ok: true, warnings: [] }
}

function validateMcpUrl(record: Record<string, unknown>): DraftResult {
  if (typeof record.url !== "string" || record.url === "") return { ok: true, warnings: [] }
  let parsed: URL
  try {
    parsed = new URL(record.url)
  } catch {
    return draftError(`MCP url must be a valid http(s) URL（当前 ${JSON.stringify(record.url)}，示例 https://mcp.example.com/mcp）`, "config.url")
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return draftError("MCP url must use http or https", "config.url")
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return draftError("MCP url must not embed credentials（请改用 headers 或 oauth；示例 https://mcp.example.com/mcp）", "config.url")
  }
  if (!isLoopbackUrl(parsed) && parsed.protocol !== "https:") {
    return draftError(
      `MCP url 当前 ${JSON.stringify(record.url)}，非 localhost 的远程地址必须使用 https（localhost/127.0.0.1/[::1] 可用 http；示例 https://mcp.example.com/mcp）`,
      "config.url",
    )
  }
  return { ok: true, warnings: [] }
}

const OAUTH_KEYS = [
  "clientId",
  "clientSecret",
  "callbackPort",
  "callbackUrl",
  "scope",
  "authServerMetadataUrl",
  "clientName",
  "clientRegistration",
] as const

function validateMcpOAuth(record: Record<string, unknown>): DraftResult {
  if (record.oauth === undefined) return { ok: true, warnings: [] }
  if (!isRecord(record.oauth)) return draftError("MCP oauth must be an object", "config.oauth")
  const oauth = record.oauth
  if (typeof record.url !== "string" || record.url === "") {
    return draftError("MCP oauth is only valid for remote url servers（stdio 请用 env 传凭证）", "config.oauth")
  }
  for (const key of Object.keys(oauth)) {
    if (!(OAUTH_KEYS as readonly string[]).includes(key)) {
      return draftError(`MCP oauth has unknown field: ${key}（allowed: ${OAUTH_KEYS.join(", ")}）`, `config.oauth.${key}`)
    }
  }
  for (const key of ["clientId", "clientSecret", "scope", "clientName", "callbackUrl", "authServerMetadataUrl"] as const) {
    if (oauth[key] !== undefined && typeof oauth[key] !== "string") {
      return draftError(`MCP oauth.${key} must be a string`, `config.oauth.${key}`)
    }
  }
  if (oauth.callbackPort !== undefined) {
    const port = oauth.callbackPort
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      return draftError(`MCP oauth.callbackPort must be an integer 1–65535（当前 ${JSON.stringify(port)}，示例 8765）`, "config.oauth.callbackPort")
    }
  }
  if (typeof oauth.callbackUrl === "string" && oauth.callbackUrl !== "") {
    let callback: URL
    try {
      callback = new URL(oauth.callbackUrl)
    } catch {
      return draftError(`MCP oauth.callbackUrl must be a valid URL（当前 ${JSON.stringify(oauth.callbackUrl)}，示例 http://127.0.0.1:8765/callback）`, "config.oauth.callbackUrl")
    }
    if (callback.protocol !== "http:" || !isLoopbackUrl(callback)) {
      return draftError("MCP oauth.callbackUrl must use http on localhost, 127.0.0.1 or [::1]", "config.oauth.callbackUrl")
    }
  }
  if (typeof oauth.authServerMetadataUrl === "string" && oauth.authServerMetadataUrl !== "") {
    let metadata: URL
    try {
      metadata = new URL(oauth.authServerMetadataUrl)
    } catch {
      return draftError(`MCP oauth.authServerMetadataUrl must be a valid URL（当前 ${JSON.stringify(oauth.authServerMetadataUrl)}）`, "config.oauth.authServerMetadataUrl")
    }
    if (!isLoopbackUrl(metadata) && metadata.protocol !== "https:") {
      return draftError("MCP oauth.authServerMetadataUrl must use https for non-loopback hosts", "config.oauth.authServerMetadataUrl")
    }
  }
  if (oauth.clientRegistration !== undefined) {
    if (oauth.clientRegistration !== "auto" && oauth.clientRegistration !== "cimd" && oauth.clientRegistration !== "dcr") {
      return draftError("MCP oauth.clientRegistration must be auto, cimd or dcr", "config.oauth.clientRegistration")
    }
    if (oauth.clientRegistration === "cimd" && (oauth.clientId !== undefined || oauth.clientName !== undefined)) {
      return draftError("MCP oauth.clientRegistration=cimd cannot be combined with clientId or clientName", "config.oauth.clientRegistration")
    }
  }
  return { ok: true, warnings: [] }
}

export function validateMcpDraft(input: Record<string, unknown>): DraftResult {
  const name = typeof input.name === "string" ? input.name.trim() : ""
  if (name === "") return draftError("MCP name is required", "name")
  const nameProblem = mcpNameProblem(name)
  if (nameProblem !== undefined) return nameProblem
  if (!isRecord(input.config)) return draftError("MCP config must be an object", "config")
  const config: Record<string, unknown> = { ...input.config }
  for (const field of ["args"] as const) {
    if (config[field] !== undefined && !Array.isArray(config[field])) {
      return draftError(`MCP ${field} must be an array`, `config.${field}`)
    }
    if (Array.isArray(config[field]) && !(config[field] as unknown[]).every((entry) => typeof entry === "string")) {
      return draftError(`MCP ${field} entries must be strings`, `config.${field}`)
    }
  }
  for (const field of ["env", "headers"] as const) {
    const checked = stringRecord(config[field], `config.${field}`)
    if (!checked.ok) return draftError(checked.error, `config.${field}`)
    if (config[field] === undefined) delete config[field]
    else config[field] = checked.record
  }
  if (config.cwd !== undefined && (typeof config.cwd !== "string" || config.cwd.trim() === "")) {
    return draftError("MCP cwd must be a non-empty string", "config.cwd")
  }
  if (config.exposure !== undefined && (typeof config.exposure !== "string" || !EXPOSURES.has(config.exposure))) {
    return draftError("MCP exposure must be codemode, deferred, direct or hidden", "config.exposure")
  }
  if (config.timeout !== undefined && (typeof config.timeout !== "number" || !Number.isFinite(config.timeout) || config.timeout <= 0)) {
    return draftError("MCP timeout must be a positive number", "config.timeout")
  }
  if (config.toolExposure !== undefined) {
    if (!isRecord(config.toolExposure)) return draftError("MCP toolExposure must be an object", "config.toolExposure")
    for (const [key, value] of Object.entries(config.toolExposure)) {
      if (typeof value !== "string" || !EXPOSURES.has(value)) {
        return draftError(`MCP toolExposure.${key} is not a valid exposure`, "config.toolExposure")
      }
    }
  }
  const transport = validateMcpTransport(config)
  if (!transport.ok) return transport
  const urlChecked = validateMcpUrl(config)
  if (!urlChecked.ok) return urlChecked
  const oauthChecked = validateMcpOAuth(config)
  if (!oauthChecked.ok) return oauthChecked
  const description = typeof input.description === "string" ? input.description.trim() : ""
  const descriptionProblem = descriptionLimitProblem("capability description", description, CAPABILITY_DESCRIPTION_LIMIT, CAPABILITY_DESCRIPTION_MAX)
  if (descriptionProblem !== undefined) return draftError(descriptionProblem, "description")
  const sourceType = isRecord(input.source) && typeof input.source.type === "string" ? input.source.type : "mcp-form"
  const kind: "stdio" | "http" = typeof config.url === "string" && config.url !== "" ? "http" : "stdio"
  return {
    ok: true,
    warnings: mcpWarnings(config),
    details: { transport: kind },
    normalized: { kind: "mcp", name, description, config, sourceType },
  }
}

function findExtensionEntry(dir: string): string | undefined {
  const candidates = ["index.ts", "index.js", "index.mjs", "index.cjs", "package.json"]
  for (const name of candidates) {
    const file = path.join(dir, name)
    if (existsSync(file) && statSync(file).isFile()) return file
  }
  return undefined
}

function extensionManifestEntry(dir: string): string | undefined {
  const manifest = path.join(dir, "package.json")
  if (!existsSync(manifest) || !statSync(manifest).isFile()) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"))
    if (!isRecord(parsed) || !isRecord(parsed.pi)) return undefined
    const entries = parsed.pi.extensions
    if (!Array.isArray(entries) || typeof entries[0] !== "string" || entries[0].trim() === "") return undefined
    const resolved = path.resolve(dir, entries[0])
    if (!resolved.startsWith(`${path.resolve(dir)}${path.sep}`)) return undefined
    if (!existsSync(resolved) || !statSync(resolved).isFile()) return undefined
    return resolved
  } catch {
    return undefined
  }
}

function hasExtensionExport(files: string[]): boolean {
  for (const file of files) {
    try {
      const source = readFileSync(file, "utf8")
      if (/export\s+default\b/u.test(source) || /module\.exports\b/u.test(source)) return true
    } catch {}
  }
  return false
}

export function validateExtensionDraft(input: Record<string, unknown>, ctrlRoot: string): DraftResult {
  const name = typeof input.name === "string" ? input.name.trim() : ""
  if (name === "") return draftError("extension name is required", "name")
  const nameProblem = extensionNameProblem(name)
  if (nameProblem !== undefined) return nameProblem
  const rawPath = typeof input.path === "string" ? input.path.trim() : ""
  if (rawPath === "") return draftError("extension path is required", "path")
  const resolved = path.resolve(ctrlRoot, rawPath)
  if (!existsSync(resolved)) return draftError(`extension path does not exist: ${resolved}`, "path")
  const info = statSync(resolved)
  const files: string[] = []
  if (info.isFile()) files.push(resolved)
  else if (info.isDirectory()) {
    const entry = findExtensionEntry(resolved)
    if (entry !== undefined && path.basename(entry) !== "package.json") files.push(entry)
    if (!hasExtensionExport(files)) {
      try {
        for (const name of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
          const file = path.join(resolved, name)
          if (existsSync(file) && statSync(file).isFile() && !files.includes(file)) files.push(file)
        }
      } catch {}
    }
    if (!hasExtensionExport(files)) {
      const manifestEntry = extensionManifestEntry(resolved)
      if (manifestEntry !== undefined) files.push(manifestEntry)
    }
  }
  if (files.length === 0 || !hasExtensionExport(files)) {
    return draftError("extension entry not found (expected export default or module.exports)", "path")
  }
  const description = typeof input.description === "string" ? input.description.trim() : ""
  const descriptionProblem = descriptionLimitProblem("capability description", description, CAPABILITY_DESCRIPTION_LIMIT, CAPABILITY_DESCRIPTION_MAX)
  if (descriptionProblem !== undefined) return draftError(descriptionProblem, "description")
  const sourceType = isRecord(input.source) && typeof input.source.type === "string" ? input.source.type : "local-path"
  return {
    ok: true,
    warnings: ["扩展以 ctrl 进程权限运行，无沙箱"],
    details: { path: resolved, entry: files[0] },
    normalized: { kind: "extension", name, description, path: resolved, sourceType },
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function validateDraftInput(input: Record<string, unknown>, ctrlRoot: string): DraftResult {
  const kind = input.kind
  if (!isCapabilityKind(kind)) return draftError("kind must be skill, mcp or extension", "kind")
  if (kind === "skill") return validateSkillDraft(input, ctrlRoot)
  if (kind === "mcp") return validateMcpDraft(input)
  return validateExtensionDraft(input, ctrlRoot)
}

export function validateStoredCapability(
  kind: CapabilityKind,
  name: string,
  description: string,
  config: Record<string, unknown>,
  ctrlRoot: string,
): DraftResult {
  if (kind === "skill") {
    const content = existsSync(String(config.path ?? "")) ? readFileSync(String(config.path), "utf8") : ""
    if (content === "") return draftError(`skill path does not exist: ${String(config.path ?? "")}`, "path")
    return validateSkillDraft({ name, description, content }, ctrlRoot)
  }
  if (kind === "mcp") return validateMcpDraft({ name, description, config })
  const pathValue = typeof config.path === "string" ? config.path : ""
  return validateExtensionDraft({ name, description, path: pathValue }, ctrlRoot)
}
