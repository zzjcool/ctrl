import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ctrlPiAgentDir } from "../shared/ctrl-pi.ts"
import type { CtrlPiLocationOptions } from "../shared/ctrl-pi.ts"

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

export type PiAgentDirOptions = CtrlPiLocationOptions

export interface EmbeddedPiCommandOptions {
  nodeBin?: string
  rpcEntry?: string
  noMcp?: boolean
  noExtensions?: boolean
  noSkills?: boolean
  agentDir?: string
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
  return ctrlPiAgentDir(opts)
}

export function embeddedPiCommand(
  args: readonly string[],
  opts: EmbeddedPiCommandOptions = {},
): EmbeddedPiCommand {
  const bin = opts.nodeBin ?? process.execPath
  const rpcEntry = opts.rpcEntry ?? resolveEmbeddedPiRpcEntry()
  const extraFlags: string[] = []
  if (opts.noMcp !== false) extraFlags.push("--no-mcp")
  if (opts.noExtensions === true) extraFlags.push("-ne")
  if (opts.noSkills === true) extraFlags.push("-ns")
  const agentDir = opts.agentDir?.trim() ?? ""
  if (agentDir !== "") extraFlags.push("--agent-dir", path.resolve(agentDir))
  const exclude = (opts.excludeTools ?? []).map((name) => name.trim()).filter((name) => name !== "")
  if (exclude.length > 0) extraFlags.push("--exclude-tools", exclude.join(","))
  for (const extension of opts.extensions ?? []) {
    const clean = extension.trim()
    if (clean !== "") extraFlags.push("--extension", clean)
  }
  return { bin, argv: [rpcEntry, ...extraFlags, ...args] }
}
