import type { ToolDefinition } from "@earendil-works/pi-coding-agent"
import type { Machine } from "../shared/machine-types.ts"
import { cleanRemotePath, validateRemoteAbsolutePath } from "../shared/machine-types.ts"
import { scriptCommand } from "./remote-env.ts"
import {
  classifySshStderr,
  execSsh,
  machineFailure,
  scrubProxyDiagnostic,
  type SshExecResult,
} from "./ssh.ts"
import { authorizeState, currentSignal, pathInfo, type RemoteToolRuntime } from "./remote-tools-runtime.ts"

const B64_PREAMBLE = "b64d() { printf '%s' \"$1\" | base64 -d 2>/dev/null || printf '%s' \"$1\" | base64 -D 2>/dev/null; }"

const READ_SCRIPT = [B64_PREAMBLE, "p=$(b64d \"$1\") || exit 2", "exec cat -- \"$p\""].join("\n")

const WRITE_SCRIPT = [
  B64_PREAMBLE,
  "p=$(b64d \"$1\") || exit 2",
  "d=$(dirname -- \"$p\")",
  "mkdir -p -- \"$d\" || exit 3",
  "t=\"${p}.ctrl-tmp-$$\"",
  "cat > \"$t\" || { rm -f -- \"$t\"; exit 4; }",
  "mv -f -- \"$t\" \"$p\" || { rm -f -- \"$t\"; exit 5; }",
].join("\n")

const LS_SCRIPT = [
  B64_PREAMBLE,
  "p=$(b64d \"$1\") || exit 2",
  "[ -d \"$p\" ] || exit 4",
  "ls -1A -- \"$p\" | while IFS= read -r n; do",
  "  if [ -d \"$p/$n\" ]; then printf '%s/\\n' \"$n\"; else printf '%s\\n' \"$n\"; fi",
  "done",
].join("\n")

export const FIND_SCRIPT = [
  B64_PREAMBLE,
  "p=$(b64d \"$1\") || exit 2",
  "[ -d \"$p\" ] || exit 4",
  "cd -- \"$p\" || exit 5",
  "find . \\( -name .git -o -name node_modules \\) -prune -o -print",
].join("\n")

const GREP_SCRIPT = [
  B64_PREAMBLE,
  "pattern=$(b64d \"$1\") || exit 2",
  "sp=$(b64d \"$2\") || exit 2",
  "glob=$(b64d \"$4\") || exit 2",
  "ignore_case=$(b64d \"$5\") || exit 2",
  "literal=$(b64d \"$6\") || exit 2",
  "context=$(b64d \"$7\") || exit 2",
  "kind=$(b64d \"$8\") || exit 2",
  "set -- -R -n -H",
  "if [ \"$ignore_case\" = 1 ]; then set -- \"$@\" -i; fi",
  "if [ \"$literal\" = 1 ]; then set -- \"$@\" -F; fi",
  "if [ \"$context\" -gt 0 ] 2>/dev/null; then set -- \"$@\" -C \"$context\"; fi",
  "if [ -n \"$glob\" ]; then set -- \"$@\" --include=\"$glob\"; fi",
  "if [ \"$kind\" = D ]; then",
  "  cd -- \"$sp\" || exit 4",
  "  exec grep \"$@\" -- \"$pattern\" .",
  "fi",
  "exec grep \"$@\" -- \"$pattern\" \"$sp\"",
].join("\n")

export function imageExtension(filePath: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|ico|tiff?)$/iu.test(filePath)
}

export function firstLineOf(value: string): string {
  return value.split(/\r?\n/u)[0] ?? value
}

export function sshFailureFromResult(result: SshExecResult, fallback: string, machine?: Machine): Error {
  if (result.aborted) return machineFailure("CANCELLED", "operation aborted")
  if (result.timedOut) return machineFailure("TIMEOUT", "remote operation timed out")
  const rawStderr = result.stderr.toString("utf8").trim()
  const stderr = machine === undefined ? rawStderr : scrubProxyDiagnostic(rawStderr, machine)
  if (result.exitCode === 255 || /Host key verification failed|REMOTE HOST IDENTIFICATION|Permission denied|ssh: connect|CTRL_PROXY_ERROR/iu.test(stderr)) {
    const proxy = machine?.proxy !== undefined || (/CTRL_PROXY_ERROR|Connection closed by UNKNOWN|kex_exchange_identification/iu.test(stderr) && !/Permission denied/iu.test(stderr))
    const code = classifySshStderr(stderr, true, { proxy })
    return machineFailure(code, `${fallback}: ${stderr || "SSH connection failed"}`)
  }
  return machineFailure("CONNECTION_LOST", `${fallback}: ${stderr || `exit ${String(result.exitCode)}`}`)
}

export async function remoteReadBuffer(runtime: RemoteToolRuntime, tool: "read" | "edit", resolvedPath: string): Promise<Buffer> {
  const auth = authorizeState(runtime, tool)
  const result = await execSsh(auth.machine, runtime.ctrlRoot, scriptCommand(READ_SCRIPT, [resolvedPath]), {
    timeoutMs: 30_000,
    maxOutputBytes: 16 * 1024 * 1024,
    ...(currentSignal() === undefined ? {} : { signal: currentSignal() }),
  })
  if (result.outputTruncated) throw machineFailure("OUTPUT_TRUNCATED", "remote file exceeds the 16MB P1 read limit")
  if (result.exitCode !== 0) throw sshFailureFromResult(result, `cannot read ${resolvedPath}`, auth.machine)
  return result.stdout
}

export async function remoteWriteBuffer(runtime: RemoteToolRuntime, tool: "write" | "edit", resolvedPath: string, content: string): Promise<void> {
  const auth = authorizeState(runtime, tool)
  const result = await execSsh(auth.machine, runtime.ctrlRoot, scriptCommand(WRITE_SCRIPT, [resolvedPath]), {
    input: content,
    timeoutMs: 30_000,
    maxOutputBytes: 64 * 1024,
    ...(currentSignal() === undefined ? {} : { signal: currentSignal() }),
  })
  if (result.exitCode !== 0) throw sshFailureFromResult(result, `cannot write ${resolvedPath}`, auth.machine)
}

function globToRegExp(pattern: string, ignoreCase: boolean): RegExp {
  let regex = "^"
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          regex += "(?:.*/)?"
          index += 2
        } else {
          regex += ".*"
          index += 1
        }
      } else {
        regex += "[^/]*"
      }
      continue
    }
    if (char === "?") {
      regex += "[^/]"
      continue
    }
    if ("\\^$+?.()|{}[]".includes(char)) regex += `\\${char}`
    else regex += char
  }
  regex += "$"
  return new RegExp(regex, ignoreCase ? "u" : "u")
}

export function matchGlob(relativePath: string, pattern: string, ignoreCase: boolean): boolean {
  const normalizedPattern = pattern.replace(/^(?:\.\/)+/u, "")
  const normalizedPath = relativePath.replace(/^\.\//u, "")
  if (!normalizedPattern.includes("/")) {
    const base = normalizedPath.split("/").pop() ?? normalizedPath
    return globToRegExp(normalizedPattern, ignoreCase).test(base)
  }
  return globToRegExp(normalizedPattern, ignoreCase).test(normalizedPath)
}

export function splitLines(buffer: Buffer): string[] {
  const text = buffer.toString("utf8")
  return text.split(/\r?\n/u).filter((line) => line !== "")
}

export async function runRemoteLs(runtime: RemoteToolRuntime, pi: typeof import("@earendil-works/pi-coding-agent"), params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const rawPath = typeof params.path === "string" && params.path.trim() !== "" ? params.path : "."
  const absolutePath = cleanRemotePath(runtime.cwd, rawPath)
  const info = await pathInfo(runtime, "ls", absolutePath, "read")
  if (info.resolution.kind === "missing") throw new Error(`Path not found: ${absolutePath}`)
  if (info.resolution.kind !== "dir") throw new Error(`Not a directory: ${absolutePath}`)
  const auth = authorizeState(runtime, "ls")
  const limitRaw = typeof params.limit === "number" ? params.limit : undefined
  const effectiveLimit = Math.max(1, Math.floor(limitRaw ?? 500))
  const result = await execSsh(auth.machine, runtime.ctrlRoot, scriptCommand(LS_SCRIPT, [info.resolution.resolvedPath]), {
    timeoutMs: 20_000,
    maxOutputBytes: 4 * 1024 * 1024,
    ...(signal === undefined ? {} : { signal }),
  })
  if (result.exitCode === 4) throw new Error(`Path not found: ${absolutePath}`)
  if (result.exitCode !== 0) throw sshFailureFromResult(result, `cannot list ${absolutePath}`, auth.machine)
  const entries = splitLines(result.stdout).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
  let entryLimitReached = false
  const kept: string[] = []
  for (const entry of entries) {
    if (kept.length >= effectiveLimit) {
      entryLimitReached = true
      break
    }
    kept.push(entry)
  }
  if (kept.length === 0) return { content: [{ type: "text", text: "(empty directory)" }], details: undefined }
  const truncation = pi.truncateHead(kept.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER })
  let output = truncation.content
  const details: Record<string, unknown> = {}
  const notices: string[] = []
  if (entryLimitReached) {
    notices.push(`${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`)
    details.entryLimitReached = effectiveLimit
  }
  if (truncation.truncated) {
    notices.push(`${pi.formatSize(pi.DEFAULT_MAX_BYTES)} limit reached`)
    details.truncation = truncation
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`
  return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined }
}

interface GrepLine {
  file: string
  lineNumber: string
  lineText: string
  isContext: boolean
}

function parseGrepLine(raw: string): GrepLine | undefined {
  const match = /^(.+?):(\d+):(.*)$/u.exec(raw)
  if (match !== null) {
    return { file: match[1] as string, lineNumber: match[2] as string, lineText: match[3] as string, isContext: false }
  }
  const ctx = /^(.+?)-(\d+)-(.*)$/u.exec(raw)
  if (ctx === null) return undefined
  return { file: ctx[1] as string, lineNumber: ctx[2] as string, lineText: ctx[3] as string, isContext: true }
}

function formatGrepDisplayPath(file: string, isDir: boolean, searchRoot: string): string {
  if (!isDir) {
    const parts = file.split("/")
    return parts[parts.length - 1] ?? file
  }
  const displayPath = file.startsWith("./") ? file.slice(2) : file
  return displayPath === searchRoot ? "." : displayPath
}

function formatGrepLine(line: GrepLine, isDir: boolean, searchRoot: string): { text: string; truncated: boolean } {
  const displayPath = formatGrepDisplayPath(line.file, isDir, searchRoot)
  let displayText = line.lineText
  let truncated = false
  if (displayText.length > 2000) {
    displayText = `${displayText.slice(0, 2000)}…`
    truncated = true
  }
  const text = line.isContext
    ? `${displayPath}-${line.lineNumber}- ${displayText}`
    : `${displayPath}:${line.lineNumber}: ${displayText}`
  return { text, truncated }
}

function collectGrepMatches(
  lines: string[],
  searchRoot: string,
  isDir: boolean,
  limitRaw: number,
): { matches: string[]; matchCount: number; matchLimitReached: boolean; linesTruncated: boolean } {
  const matches: string[] = []
  let matchCount = 0
  let matchLimitReached = false
  let linesTruncated = false
  for (const raw of lines) {
    const line = parseGrepLine(raw)
    if (line === undefined) continue
    if (!line.isContext) {
      if (matchCount >= limitRaw) {
        matchLimitReached = true
        break
      }
      matchCount += 1
    }
    const formatted = formatGrepLine(line, isDir, searchRoot)
    if (formatted.truncated) linesTruncated = true
    matches.push(formatted.text)
  }
  return { matches, matchCount, matchLimitReached, linesTruncated }
}

function formatGrepOutput(
  matches: string[],
  limitRaw: number,
  matchLimitReached: boolean,
  linesTruncated: boolean,
): unknown {
  const rawOutput = matches.join("\n")
  const truncation = piTruncate(rawOutput)
  let output = truncation.content
  const details: Record<string, unknown> = {}
  const notices: string[] = []
  if (matchLimitReached) {
    notices.push(`${limitRaw} matches limit reached. Use limit=${limitRaw * 2} for more, or refine pattern`)
    details.matchLimitReached = limitRaw
  }
  if (truncation.truncated) {
    notices.push(`${formatBytes(truncation.truncatedBytes ?? 0)} limit reached`)
    details.truncation = truncation
  }
  if (linesTruncated) {
    notices.push("Some lines truncated to 2000 chars. Use read tool to see full lines")
    details.linesTruncated = true
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`
  return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined }
}

export async function runRemoteGrep(runtime: RemoteToolRuntime, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const pattern = typeof params.pattern === "string" ? params.pattern : ""
  if (pattern === "") throw new Error("grep: pattern is required")
  const rawPath = typeof params.path === "string" && params.path.trim() !== "" ? params.path : "."
  const absolutePath = cleanRemotePath(runtime.cwd, rawPath)
  const info = await pathInfo(runtime, "grep", absolutePath, "read")
  if (info.resolution.kind === "missing") throw new Error(`Path not found: ${absolutePath}`)
  const auth = authorizeState(runtime, "grep")
  const glob = typeof params.glob === "string" ? params.glob : ""
  const ignoreCase = params.ignoreCase === true ? "1" : "0"
  const literal = params.literal === true ? "1" : "0"
  const contextRaw = typeof params.context === "number" ? Math.max(0, Math.min(Math.floor(params.context), 100)) : 0
  const limitRaw = typeof params.limit === "number" ? Math.max(1, Math.floor(params.limit)) : 100
  const result = await execSsh(
    auth.machine,
    runtime.ctrlRoot,
    scriptCommand(GREP_SCRIPT, [
      pattern,
      info.resolution.resolvedPath,
      "",
      glob,
      ignoreCase,
      literal,
      String(contextRaw),
      info.resolution.kind === "dir" ? "D" : "F",
    ]),
    {
      timeoutMs: 60_000,
      maxOutputBytes: 4 * 1024 * 1024,
      ...(signal === undefined ? {} : { signal }),
    },
  )
  if (result.aborted) throw machineFailure("CANCELLED", "operation aborted")
  if (result.timedOut) throw machineFailure("TIMEOUT", "remote grep timed out")
  if (result.exitCode === 1) return { content: [{ type: "text", text: "No matches found" }], details: undefined }
  if (result.exitCode !== 0) {
    const stderr = firstLineOf(result.stderr.toString("utf8").trim())
    throw new Error(stderr === "" ? `grep exited with code ${String(result.exitCode)}` : stderr)
  }
  const collected = collectGrepMatches(
    splitLines(result.stdout),
    info.resolution.resolvedPath,
    info.resolution.kind === "dir",
    limitRaw,
  )
  if (collected.matchCount === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined }
  return formatGrepOutput(collected.matches, limitRaw, collected.matchLimitReached, collected.linesTruncated)
}

const GREP_MAX_BYTES = 50 * 1024

function piTruncate(text: string): { content: string; truncated: boolean; truncatedBytes?: number } {
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes <= GREP_MAX_BYTES) return { content: text, truncated: false }
  return { content: Buffer.from(text, "utf8").subarray(0, GREP_MAX_BYTES).toString("utf8"), truncated: true, truncatedBytes: GREP_MAX_BYTES }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`
  return `${bytes}B`
}
