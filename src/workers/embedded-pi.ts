import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)

export const EMBEDDED_PI_RPC_SPECIFIER = "@earendil-works/pi-coding-agent/rpc-entry"

export const LEAF_SUBAGENT_EXCLUDED_TOOLS = [
  "focus_open",
  "focus_set",
  "focus_message",
  "focus_drop",
  "dispatch_subagent",
  "delegate",
] as const

export interface PiAgentDirOptions {
  ctrlRoot?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
}

export interface EmbeddedPiCommandOptions {
  nodeBin?: string
  rpcEntry?: string
  noMcp?: boolean
  excludeTools?: readonly string[]
  extensions?: readonly string[]
}

export const MEMORY_EXTENSION_BASENAME = "memory-extension"

export function memoryExtensionPath(moduleUrl: string = import.meta.url): string {
  const self = fileURLToPath(moduleUrl)
  const extension = path.extname(self) === ".js" ? ".js" : ".ts"
  return path.join(path.dirname(self), `${MEMORY_EXTENSION_BASENAME}${extension}`)
}

export interface EmbeddedPiCommand {
  bin: string
  argv: string[]
}

export function resolveEmbeddedPiRpcEntry(): string {
  const resolved = resolveRpcEntryPath()
  if (resolved === undefined || !existsSync(resolved)) {
    throw new Error(`embedded pi rpc entry not found: ${EMBEDDED_PI_RPC_SPECIFIER}`)
  }
  return resolved
}

function resolveRpcEntryPath(): string | undefined {
  try {
    return require.resolve(EMBEDDED_PI_RPC_SPECIFIER)
  } catch {
    return resolveRpcEntryViaImportMeta()
  }
}

function resolveRpcEntryViaImportMeta(): string | undefined {
  try {
    const url = import.meta.resolve(EMBEDDED_PI_RPC_SPECIFIER)
    return url.startsWith("file:") ? fileURLToPath(url) : url
  } catch {
    return undefined
  }
}

export function resolvePiAgentDir(opts: PiAgentDirOptions = {}): string {
  const env = opts.env ?? process.env
  const explicit = env.PI_CODING_AGENT_DIR?.trim()
  if (explicit !== undefined && explicit !== "") return path.resolve(explicit)
  const home = opts.homeDir ?? homedir()
  const base = path.join(home, ".pi", "agent")
  const ctrlRoot = opts.ctrlRoot ?? path.join(home, ".ctrl")
  return overlayPiConfigDir(base, path.join(ctrlRoot, "pi"))
}

export function overlayPiConfigDir(baseDir: string, overrideDir: string): string {
  if (overrideDir.trim() === "") return baseDir
  return existsSync(overrideDir) ? overrideDir : baseDir
}

export function embeddedPiCommand(
  args: readonly string[],
  opts: EmbeddedPiCommandOptions = {},
): EmbeddedPiCommand {
  const bin = opts.nodeBin ?? process.execPath
  const rpcEntry = opts.rpcEntry ?? resolveEmbeddedPiRpcEntry()
  const extraFlags: string[] = []
  if (opts.noMcp !== false) extraFlags.push("--no-mcp")
  const exclude = (opts.excludeTools ?? []).map((name) => name.trim()).filter((name) => name !== "")
  if (exclude.length > 0) extraFlags.push("--exclude-tools", exclude.join(","))
  for (const extension of opts.extensions ?? []) {
    const clean = extension.trim()
    if (clean !== "") extraFlags.push("--extension", clean)
  }
  return { bin, argv: [rpcEntry, ...extraFlags, ...args] }
}
