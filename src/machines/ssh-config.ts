import { createHash } from "node:crypto"
import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type { MachineProxy } from "../shared/machine-types.ts"
import { applyProxyDirective, rawValueOf } from "./ssh-config-proxy.ts"

export interface SshConfigIdentityFile {
  index: number
  path: string
  displayPath: string
  basename: string
  exists: boolean
  regularFile: boolean
  readable: boolean
  modeOk: boolean
  clientOnly?: boolean
}

export interface SshConfigWarning {
  code: string
  detail?: string
}

export interface SshConfigCandidate {
  id: string
  alias: string
  name: string
  host: string
  port: number
  user: string
  auth: "key" | "agent"
  identitiesOnly: boolean
  identityFiles: SshConfigIdentityFile[]
  proxy?: MachineProxy
  supported: boolean
  unsupported: string[]
  issues: string[]
  clientOnly?: boolean
}

export interface SshConfigSource {
  kind: "server" | "file" | "paste"
  path: string
  displayPath: string
  exists: boolean
  readable: boolean
  errorCode?: string
}

export interface SshConfigInventory {
  source: SshConfigSource
  candidates: SshConfigCandidate[]
  warnings: SshConfigWarning[]
}

export class SshConfigImportError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = "SshConfigImportError"
    this.status = status
    this.code = code
  }
}

interface Directive {
  key: string
  values: string[]
  raw: string
  file: string
  line: number
}

interface ParsedBlock {
  patterns: string[] | null
  directives: Directive[]
}

interface ParseState {
  homeDir: string
  sshDir: string
  sshDirReal: string | undefined
  blocks: ParsedBlock[]
  current: ParsedBlock
  inMatch: boolean
  warnings: SshConfigWarning[]
  warningKeys: Set<string>
  visited: Set<string>
  filesRead: number
  totalBytes: number
  ignoredHostPatterns: string[]
  clientOnly: boolean
}

export const MAX_SSH_CONFIG_TEXT_BYTES = 128 * 1024

const MAX_INCLUDE_DEPTH = 8
const MAX_INCLUDE_FILES = 32
const MAX_FILE_BYTES = 256 * 1024
const MAX_TOTAL_BYTES = 512 * 1024
const MAX_IDENTITY_BYTES = 128 * 1024
const MAX_IDENTITY_FILES = 8
const MAX_CANDIDATES = 200
const MAX_WARNINGS = 80

const DIRECTIVE_LABELS: Record<string, string> = {
  proxyusefdpass: "ProxyUseFdpass",
  localcommand: "LocalCommand",
  remotecommand: "RemoteCommand",
  permitlocalcommand: "PermitLocalCommand",
  knownhostscommand: "KnownHostsCommand",
  canonicalizehostname: "CanonicalizeHostname",
  canonicaldomains: "CanonicalDomains",
  canonicalizemaxdots: "CanonicalizeMaxDots",
  canonicalizefallbacklocal: "CanonicalizeFallbackLocal",
}

const BLOCKING_DIRECTIVES = new Set(["proxyusefdpass"])

export function sshConfigHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = typeof env.HOME === "string" ? env.HOME.trim() : ""
  return fromEnv === "" ? homedir() : path.resolve(fromEnv)
}

function displayPathOf(homeDir: string, absolute: string): string {
  const relative = path.relative(homeDir, absolute)
  if (relative === "") return "~"
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return `~/${relative.split(path.sep).join("/")}`
  return absolute
}

function isInside(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function safeDetail(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/gu, " ").trim()
  return cleaned.length <= 160 ? cleaned : `${cleaned.slice(0, 157)}...`
}

function addWarning(state: ParseState, code: string, detail?: string): void {
  if (state.warnings.length >= MAX_WARNINGS) return
  const text = detail === undefined ? "" : safeDetail(detail)
  const key = `${code}:${text}`
  if (state.warningKeys.has(key)) return
  state.warningKeys.add(key)
  state.warnings.push(text === "" ? { code } : { code, detail: text })
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value)
}

function parseLine(rawLine: string): { key: string; values: string[]; raw: string } | undefined {
  const line = rawLine.replace(/\r$/u, "").replace(/^\ufeff/u, "")
  let index = 0
  const skipSpace = (): void => {
    while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1
  }
  skipSpace()
  if (index >= line.length || line[index] === "#") return undefined
  const keyStart = index
  while (index < line.length && line[index] !== " " && line[index] !== "\t" && line[index] !== "=") index += 1
  const key = line.slice(keyStart, index).toLowerCase()
  if (key === "") return undefined
  skipSpace()
  if (line[index] === "=") {
    index += 1
    skipSpace()
  }
  const values: string[] = []
  while (index < line.length) {
    skipSpace()
    if (index >= line.length || line[index] === "#") break
    const char = line[index]
    if (char === '"' || char === "'") {
      const quote = char
      index += 1
      let value = ""
      while (index < line.length && line[index] !== quote) {
        if (line[index] === "\\" && index + 1 < line.length) {
          index += 1
          value += line[index] as string
          index += 1
          continue
        }
        value += line[index] as string
        index += 1
      }
      if (line[index] === quote) index += 1
      values.push(value)
      continue
    }
    const start = index
    while (index < line.length && line[index] !== " " && line[index] !== "\t" && line[index] !== "#") index += 1
    values.push(line.slice(start, index))
  }
  return { key, values, raw: rawValueOf(line) }
}

function globRegex(pattern: string): RegExp {
  let source = "^"
  for (const char of pattern) {
    if (char === "*") source += ".*"
    else if (char === "?") source += "."
    else source += char.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  }
  return new RegExp(`${source}$`, "iu")
}

export function hostPatternMatches(pattern: string, host: string): boolean {
  return globRegex(pattern).test(host)
}

function blockMatches(block: ParsedBlock, alias: string): boolean {
  if (block.patterns === null) return true
  let positive = false
  for (const pattern of block.patterns) {
    if (pattern.startsWith("!")) {
      if (hostPatternMatches(pattern.slice(1), alias)) return false
      continue
    }
    if (hostPatternMatches(pattern, alias)) positive = true
  }
  return positive
}

function hasGlob(value: string): boolean {
  return /[*?[\]]/u.test(value)
}

function resolveIncludeTarget(state: ParseState, raw: string): { ok: true; absolute: string } | { ok: false; reason: string } {
  if (raw === "" || raw.includes("\u0000")) return { ok: false, reason: raw }
  const parts = raw.split(/[\\/]/u)
  if (parts.includes("..")) return { ok: false, reason: raw }
  if (raw.startsWith("~") && !raw.startsWith("~/") && raw !== "~") return { ok: false, reason: raw }
  const expanded = raw === "~" ? state.homeDir : raw.startsWith("~/") ? path.join(state.homeDir, raw.slice(2)) : raw
  const absolute = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(state.sshDir, expanded)
  if (!isInside(state.sshDir, absolute) || absolute === state.sshDir) {
    return { ok: false, reason: raw }
  }
  return { ok: true, absolute }
}

function verifyRealInside(state: ParseState, absolute: string): { ok: true; real: string } | { ok: false; code: string } {
  let real: string
  try {
    real = realpathSync(absolute)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ok: false, code: code === "ENOENT" ? "include-missing" : "include-unreadable" }
  }
  if (state.sshDirReal === undefined || !isInside(state.sshDirReal, real)) {
    return { ok: false, code: "include-denied" }
  }
  return { ok: true, real }
}

function expandIncludeGlob(state: ParseState, pattern: string): string[] {
  const slash = pattern.lastIndexOf("/")
  const base = slash < 0 ? state.sshDir : pattern.slice(0, slash) || "/"
  const namePattern = slash < 0 ? pattern : pattern.slice(slash + 1)
  if (hasGlob(base) || /[?[\]]/u.test(namePattern)) return []
  const regex = globRegex(namePattern)
  let entries: string[]
  try {
    entries = readdirSync(base).sort()
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    if (!regex.test(entry)) continue
    out.push(path.join(base, entry))
  }
  return out
}

function readConfigFile(
  state: ParseState,
  absolute: string,
  root: boolean,
): { ok: true; text: string; real: string } | { ok: false; code: string } {
  if (state.filesRead >= MAX_INCLUDE_FILES) return { ok: false, code: "too-many-includes" }
  let stat
  try {
    stat = statSync(absolute)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ok: false, code: code === "ENOENT" ? "include-missing" : "include-unreadable" }
  }
  if (!stat.isFile()) return { ok: false, code: "include-unreadable" }
  if (stat.size > MAX_FILE_BYTES) return { ok: false, code: "include-too-large" }
  if (state.totalBytes + stat.size > MAX_TOTAL_BYTES) return { ok: false, code: "too-many-includes" }
  let verified: { ok: true; real: string } | { ok: false; code: string }
  if (root) {
    try {
      verified = { ok: true, real: realpathSync(absolute) }
    } catch {
      verified = { ok: false, code: "include-unreadable" }
    }
  } else {
    verified = verifyRealInside(state, absolute)
  }
  if (!verified.ok) return { ok: false, code: verified.code }
  if (state.visited.has(verified.real)) return { ok: false, code: "include-cycle" }
  state.visited.add(verified.real)
  let text: string
  try {
    text = readFileSync(absolute, "utf8")
  } catch {
    state.visited.delete(verified.real)
    return { ok: false, code: "include-unreadable" }
  }
  state.filesRead += 1
  state.totalBytes += stat.size
  return { ok: true, text, real: verified.real }
}

function handleIncludeDirective(state: ParseState, values: string[], depth: number): void {
  for (const raw of values) {
    if (depth >= MAX_INCLUDE_DEPTH) {
      addWarning(state, "include-too-deep", raw)
      continue
    }
    const target = resolveIncludeTarget(state, raw)
    if (!target.ok) {
      addWarning(state, "include-denied", raw)
      continue
    }
    if (hasGlob(target.absolute)) {
      const dir = path.dirname(target.absolute)
      const base = path.basename(target.absolute)
      if (hasGlob(dir) || /[?[\]]/u.test(base) || (base.match(/\*/gu) ?? []).length > 1) {
        addWarning(state, "include-glob-unsupported", raw)
        continue
      }
      const dirCheck = verifyRealInside(state, dir)
      if (!dirCheck.ok) {
        addWarning(state, dirCheck.code === "include-missing" ? "include-missing" : "include-denied", raw)
        continue
      }
      const matches = expandIncludeGlob(state, target.absolute)
      if (matches.length === 0) addWarning(state, "include-missing", raw)
      for (const match of matches) {
        if (!isInside(state.sshDir, match)) {
          addWarning(state, "include-denied", raw)
          continue
        }
        includeFile(state, match, depth + 1)
      }
      continue
    }
    includeFile(state, target.absolute, depth + 1)
  }
}

function includeFile(state: ParseState, absolute: string, depth: number): void {
  const loaded = readConfigFile(state, absolute, false)
  if (!loaded.ok) {
    if (loaded.code === "include-missing") addWarning(state, "include-missing", displayPathOf(state.homeDir, absolute))
    else if (loaded.code === "include-denied") addWarning(state, "include-denied", displayPathOf(state.homeDir, absolute))
    else if (loaded.code === "include-cycle") addWarning(state, "include-cycle", displayPathOf(state.homeDir, absolute))
    else addWarning(state, loaded.code, displayPathOf(state.homeDir, absolute))
    return
  }
  parseText(state, loaded.text, absolute, depth)
}

function parseText(state: ParseState, text: string, file: string, depth: number): void {
  const lines = text.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const parsed = parseLine(lines[index] as string)
    if (parsed === undefined) continue
    if (parsed.key === "host") {
      const patterns = parsed.values.filter((value) => value !== "")
      if (patterns.length === 0) continue
      state.inMatch = false
      const block: ParsedBlock = { patterns, directives: [] }
      state.blocks.push(block)
      state.current = block
      continue
    }
    if (parsed.key === "match") {
      state.inMatch = true
      addWarning(state, "match-ignored")
      continue
    }
    if (state.inMatch) continue
    if (parsed.key === "include") {
      if (state.clientOnly) for (const raw of parsed.values) addWarning(state, "include-unavailable", raw)
      else handleIncludeDirective(state, parsed.values, depth)
      continue
    }
    const label = DIRECTIVE_LABELS[parsed.key]
    if (parsed.key === "proxyusefdpass") {
      const enabled = parsed.values.some((value) => /^(yes|true|on)$/iu.test(value.trim()))
      if (enabled) addWarning(state, "unsupported-directive", label as string)
    } else if (label !== undefined) addWarning(state, "unsupported-directive", label)
    state.current.directives.push({ key: parsed.key, values: parsed.values, raw: parsed.raw, file, line: index + 1 })
  }
}

function identityFileOf(
  homeDir: string,
  raw: string,
  index: number,
  issues: string[],
): SshConfigIdentityFile | undefined {
  if (raw === "" || raw.toLowerCase() === "none") return undefined
  let value = raw
  if (value.includes("%")) {
    value = value.replaceAll("%d", homeDir)
    if (/%[A-Za-z%]/u.test(value)) {
      pushUnique(issues, "identity-file-token-unsupported")
      return undefined
    }
  }
  if (value.startsWith("~") && !value.startsWith("~/") && value !== "~") {
    pushUnique(issues, "identity-file-token-unsupported")
    return undefined
  }
  const expanded = value === "~" ? homeDir : value.startsWith("~/") ? path.join(homeDir, value.slice(2)) : value
  const absolute = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(homeDir, expanded)
  let exists = false
  let regularFile = false
  let readable = false
  let modeOk = false
  try {
    const stat = statSync(absolute)
    exists = true
    regularFile = stat.isFile()
    modeOk = (stat.mode & 0o077) === 0
    if (regularFile) {
      try {
        accessSync(absolute, constants.R_OK)
        readable = true
      } catch {
        readable = false
      }
    }
  } catch {}
  if (!exists) pushUnique(issues, "identity-file-missing")
  else if (!regularFile) pushUnique(issues, "identity-file-invalid")
  else if (!readable) pushUnique(issues, "identity-file-unreadable")
  else if (!modeOk) pushUnique(issues, "identity-file-permissions")
  return {
    index,
    path: absolute,
    displayPath: displayPathOf(homeDir, absolute),
    basename: path.basename(absolute),
    exists,
    regularFile,
    readable,
    modeOk,
  }
}

function clientIdentityFileOf(raw: string, index: number): SshConfigIdentityFile | undefined {
  if (raw === "" || raw.toLowerCase() === "none") return undefined
  const segments = raw.split(/[\\/]/u).filter((segment) => segment !== "")
  return {
    index,
    path: "",
    displayPath: safeDetail(raw),
    basename: segments[segments.length - 1] ?? raw,
    exists: false,
    regularFile: false,
    readable: false,
    modeOk: false,
    clientOnly: true,
  }
}

interface ResolvedFields {
  hostname?: string
  user?: string
  port?: string
  identitiesOnly?: string
  identityFiles: string[]
  proxy?: MachineProxy
  proxyResolved?: boolean
  proxyInvalid?: boolean
  unsupported: string[]
  blocking: boolean
}

function applyDirective(fields: ResolvedFields, directive: Directive): void {
  const value = directive.values[0]
  if (directive.key === "hostname" && fields.hostname === undefined && value !== undefined) fields.hostname = value
  else if (directive.key === "user" && fields.user === undefined && value !== undefined) fields.user = value
  else if (directive.key === "port" && fields.port === undefined && value !== undefined) fields.port = value
  else if (directive.key === "identitiesonly" && fields.identitiesOnly === undefined && value !== undefined) fields.identitiesOnly = value
  else if (directive.key === "identityfile" && value !== undefined && fields.identityFiles.length < MAX_IDENTITY_FILES) {
    for (const entry of directive.values) {
      if (fields.identityFiles.length >= MAX_IDENTITY_FILES) break
      fields.identityFiles.push(entry)
    }
  } else if (applyProxyDirective(fields, directive)) {
    return
  }
  const label = DIRECTIVE_LABELS[directive.key]
  if (label !== undefined) {
    pushUnique(fields.unsupported, label)
    if (BLOCKING_DIRECTIVES.has(directive.key)) fields.blocking = true
  }
}

function resolveFields(blocks: ParsedBlock[], alias: string): ResolvedFields {
  const fields: ResolvedFields = { identityFiles: [], unsupported: [], blocking: false }
  for (const block of blocks) {
    if (!blockMatches(block, alias)) continue
    for (const directive of block.directives) applyDirective(fields, directive)
  }
  return fields
}

function validHost(host: string): boolean {
  if (host === "" || host.length > 255) return false
  if (/[\s\u0000-\u001f\u007f@/]/u.test(host) || /^[-]/u.test(host)) return false
  return /^[A-Za-z0-9._:[\]-]+$/u.test(host)
}

function validUser(user: string): boolean {
  if (user === "" || user.length > 64) return false
  return !/[\s\u0000-\u001f\u007f@:/]/u.test(user)
}

function suggestedName(alias: string): string {
  const trimmed = alias.trim()
  if (trimmed === "" || trimmed === "local" || trimmed === "本机") return "ssh-machine"
  return Array.from(trimmed).slice(0, 80).join("")
}

function candidateOf(state: ParseState, alias: string): SshConfigCandidate {
  const fields = resolveFields(state.blocks, alias)
  const issues: string[] = []
  const rawHost = fields.hostname ?? alias
  const host = rawHost.includes("%") ? rawHost : rawHost.trim()
  if (rawHost.includes("%") || !validHost(host)) pushUnique(issues, "host-invalid")
  let port = 22
  if (fields.port !== undefined) {
    const parsed = Number.parseInt(fields.port, 10)
    if (/^\d+$/u.test(fields.port) && Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) port = parsed
    else pushUnique(issues, "port-invalid")
  }
  const user = (fields.user ?? "").trim()
  if (user === "") pushUnique(issues, "user-missing")
  else if (!validUser(user)) pushUnique(issues, "user-invalid")
  const identityFiles: SshConfigIdentityFile[] = []
  for (const raw of fields.identityFiles) {
    const identity = state.clientOnly
      ? clientIdentityFileOf(raw, identityFiles.length)
      : identityFileOf(state.homeDir, raw, identityFiles.length, issues)
    if (identity !== undefined) identityFiles.push(identity)
  }
  if (state.clientOnly && identityFiles.length > 0) pushUnique(issues, "identity-file-client")
  if (fields.proxyInvalid === true) pushUnique(issues, "proxy-invalid")
  if (fields.blocking) pushUnique(issues, "unsupported-transport")
  if (fields.unsupported.length > 0) pushUnique(issues, "unsupported-directive")
  const identitiesOnly = fields.identitiesOnly !== undefined && /^(yes|true|on)$/iu.test(fields.identitiesOnly)
  const prefix = state.clientOnly ? "sshcfg-local" : "sshcfg"
  return {
    id: `${prefix}-${createHash("sha256").update(alias).digest("hex").slice(0, 16)}`,
    alias,
    name: suggestedName(alias),
    host,
    port,
    user,
    auth: identityFiles.length > 0 ? "key" : "agent",
    identitiesOnly,
    identityFiles,
    ...(fields.proxy === undefined ? {} : { proxy: fields.proxy }),
    supported: !fields.blocking && fields.proxyInvalid !== true && validHost(host),
    unsupported: fields.unsupported,
    issues,
    ...(state.clientOnly ? { clientOnly: true } : {}),
  }
}

function collectAliases(state: ParseState): string[] {
  const aliases: string[] = []
  const seen = new Set<string>()
  for (const block of state.blocks) {
    if (block.patterns === null) continue
    for (const pattern of block.patterns) {
      if (pattern.startsWith("!") || pattern.includes("*") || pattern.includes("?")) {
        pushUnique(state.ignoredHostPatterns, pattern)
        continue
      }
      if (seen.has(pattern)) continue
      seen.add(pattern)
      if (aliases.length < MAX_CANDIDATES) aliases.push(pattern)
    }
  }
  return aliases
}

function emptyInventory(source: SshConfigSource, warnings: SshConfigWarning[] = []): SshConfigInventory {
  return { source, candidates: [], warnings }
}

function createParseState(home: string, sshDir: string, sshDirReal: string | undefined, clientOnly: boolean): ParseState {
  const globalBlock: ParsedBlock = { patterns: null, directives: [] }
  return {
    homeDir: home,
    sshDir,
    sshDirReal,
    blocks: [globalBlock],
    current: globalBlock,
    inMatch: false,
    warnings: [],
    warningKeys: new Set(),
    visited: new Set(),
    filesRead: 0,
    totalBytes: 0,
    ignoredHostPatterns: [],
    clientOnly,
  }
}

function inventoryFromState(state: ParseState, source: SshConfigSource): SshConfigInventory {
  const aliases = collectAliases(state)
  for (const pattern of state.ignoredHostPatterns) addWarning(state, "wildcard-host", pattern)
  const candidates = aliases.map((alias) => candidateOf(state, alias))
  for (const candidate of candidates) {
    for (const directive of candidate.unsupported) addWarning(state, "unsupported-directive", directive)
  }
  return { source, candidates, warnings: state.warnings }
}

export function parseSshConfigText(text: string, origin: "file" | "paste" = "file"): SshConfigInventory {
  if (typeof text !== "string" || text.includes("\u0000")) {
    throw new SshConfigImportError(400, "SSH_CONFIG_TEXT_INVALID", "SSH config text must be a string without NUL characters")
  }
  if (text.trim() === "") throw new SshConfigImportError(400, "SSH_CONFIG_TEXT_EMPTY", "SSH config text is empty")
  if (Buffer.byteLength(text, "utf8") > MAX_SSH_CONFIG_TEXT_BYTES) {
    throw new SshConfigImportError(413, "SSH_CONFIG_TEXT_TOO_LARGE", "SSH config text is too large")
  }
  const home = path.resolve(sshConfigHome())
  const sshDir = path.join(home, ".ssh")
  const source: SshConfigSource = { kind: origin, path: "", displayPath: "", exists: true, readable: true }
  const state = createParseState(home, sshDir, undefined, true)
  parseText(state, text, "", 0)
  return inventoryFromState(state, source)
}

export function readSshConfig(homeDir: string = sshConfigHome()): SshConfigInventory {
  const home = path.resolve(homeDir)
  const sshDir = path.join(home, ".ssh")
  const configPath = path.join(sshDir, "config")
  const source: SshConfigSource = {
    kind: "server",
    path: configPath,
    displayPath: displayPathOf(home, configPath),
    exists: false,
    readable: false,
  }
  let exists = false
  try {
    const stat = statSync(configPath)
    exists = true
    source.exists = true
    if (!stat.isFile()) {
      source.errorCode = "not-file"
      return emptyInventory(source)
    }
    if (stat.size > MAX_FILE_BYTES) {
      source.errorCode = "too-large"
      return emptyInventory(source)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") {
      source.errorCode = "not-found"
      return emptyInventory(source)
    }
    source.errorCode = "unreadable"
    return emptyInventory(source)
  }
  if (!exists) return emptyInventory(source)
  let sshDirReal: string | undefined
  try {
    sshDirReal = realpathSync(sshDir)
  } catch {
    sshDirReal = undefined
  }
  const state = createParseState(home, sshDir, sshDirReal, false)
  const loaded = readConfigFile(state, configPath, true)
  if (!loaded.ok) {
    source.errorCode = loaded.code === "include-unreadable" ? "unreadable" : loaded.code
    return emptyInventory(source)
  }
  source.readable = true
  parseText(state, loaded.text, configPath, 0)
  return inventoryFromState(state, source)
}

function decodeOpenSshCipher(text: string): string | undefined {
  const match = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END /u.exec(text)
  if (match === null) return undefined
  let bytes: Buffer
  try {
    bytes = Buffer.from((match[1] as string).replace(/\s+/gu, ""), "base64")
  } catch {
    return undefined
  }
  const magic = Buffer.from("openssh-key-v1\u0000", "utf8")
  if (bytes.length < magic.length + 4 || !bytes.subarray(0, magic.length).equals(magic)) return undefined
  const length = bytes.readUInt32BE(magic.length)
  const start = magic.length + 4
  if (length > 64 || start + length > bytes.length) return undefined
  return bytes.subarray(start, start + length).toString("utf8")
}

export function encryptedPrivateKey(text: string): boolean {
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/u.test(text)) return true
  if (/^Proc-Type:\s*4,ENCRYPTED/im.test(text) || /^DEK-Info:/im.test(text)) return true
  const cipher = decodeOpenSshCipher(text)
  return cipher !== undefined && cipher !== "none"
}

export function looksLikePrivateKey(text: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u.test(text)
}

export interface SshIdentityImport {
  privateKey: string
  identityFile: SshConfigIdentityFile
  alias: string
  proxy?: MachineProxy
}

export function importSshConfigIdentity(options: {
  homeDir?: string
  candidateId: string
  identityFileIndex?: number
}): SshIdentityImport {
  const inventory = readSshConfig(options.homeDir ?? sshConfigHome())
  if (!inventory.source.readable) {
    throw new SshConfigImportError(404, "SSH_CONFIG_UNAVAILABLE", "local SSH config is not readable")
  }
  const candidate = inventory.candidates.find((entry) => entry.id === options.candidateId)
  if (candidate === undefined) {
    throw new SshConfigImportError(404, "SSH_CONFIG_CANDIDATE_NOT_FOUND", "SSH config entry changed; reload the local config list")
  }
  if (!candidate.supported) {
    throw new SshConfigImportError(400, "SSH_CONFIG_UNSUPPORTED", "this SSH config entry uses an unsupported option")
  }
  const index = options.identityFileIndex ?? 0
  if (!Number.isInteger(index) || index < 0) {
    throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_INDEX_INVALID", "identity file index must be a non-negative integer")
  }
  const identity = candidate.identityFiles[index]
  if (identity === undefined) {
    throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_INDEX_INVALID", "the SSH config entry has no identity file at that index")
  }
  let stat
  try {
    stat = statSync(identity.path)
  } catch {
    throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_MISSING", "identity file is missing or unreadable")
  }
  if (!stat.isFile()) throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_UNREADABLE", "identity file is not a regular file")
  if ((stat.mode & 0o077) !== 0) {
    throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_PERMISSIONS", "identity file permissions are too open; run chmod 600 on the key")
  }
  if (stat.size > MAX_IDENTITY_BYTES) throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_TOO_LARGE", "identity file is too large")
  let text: string
  try {
    text = readFileSync(identity.path, "utf8")
  } catch {
    throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_UNREADABLE", "identity file is missing or unreadable")
  }
  if (!looksLikePrivateKey(text)) {
    throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_NOT_KEY", "identity file does not look like a private key")
  }
  if (encryptedPrivateKey(text)) {
    throw new SshConfigImportError(400, "SSH_CONFIG_IDENTITY_ENCRYPTED", "encrypted private keys are not supported; decrypt the key first")
  }
  return { privateKey: text, identityFile: identity, alias: candidate.alias, ...(candidate.proxy === undefined ? {} : { proxy: candidate.proxy }) }
}
