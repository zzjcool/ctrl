import type { ToolDefinition } from "@earendil-works/pi-coding-agent"
import type { Machine, RoleMachinePolicy } from "../shared/machine-types.ts"
import { scriptCommand } from "./remote-env.ts"
import { execSsh, machineFailure, shellQuote } from "./ssh.ts"
import {
  FIND_SCRIPT,
  imageExtension,
  matchGlob,
  remoteReadBuffer,
  remoteWriteBuffer,
  runRemoteGrep,
  runRemoteLs,
  splitLines,
  sshFailureFromResult,
} from "./remote-tools-fs.ts"
import {
  REMOTE_CODING_TOOLS,
  authorizeState,
  currentSignal,
  pathInfo,
  remoteToolProfile,
  wrapDefinition,
  type RemoteToolProfile,
  type RemoteToolRuntime,
} from "./remote-tools-runtime.ts"

function bashOperations(runtime: RemoteToolRuntime) {
  return {
    exec: async (
      command: string,
      cwd: string,
      options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number },
    ): Promise<{ exitCode: number | null }> => {
      const auth = authorizeState(runtime, "bash")
      const limitSec = auth.policy.limits.bashTimeoutSec
      const requested = typeof options.timeout === "number" && options.timeout > 0 ? options.timeout : limitSec
      const timeoutSec = Math.max(1, Math.min(requested, limitSec))
      const remoteCwd = cwd === "" ? runtime.cwd : cwd
      if (options.signal?.aborted) {
        options.onData(Buffer.from("\n[CANCELLED] 连接已取消，远端进程可能仍在运行\n"))
        throw new Error("aborted")
      }
      const remoteCommand = `cd -- ${shellQuote(remoteCwd)} && exec sh -lc ${shellQuote(command)}`
      const result = await execSsh(auth.machine, runtime.ctrlRoot, remoteCommand, {
        timeoutMs: timeoutSec * 1000,
        streamOnly: true,
        onData: (chunk) => options.onData(chunk),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (result.aborted) {
        options.onData(Buffer.from("\n[CANCELLED] 连接已取消，远端进程可能仍在运行\n"))
        throw new Error("aborted")
      }
      if (result.timedOut) {
        options.onData(Buffer.from(`\n[TIMEOUT] 命令超过 ${timeoutSec}s 超时；已终止本地 ssh，远端进程可能仍在运行\n`))
        throw new Error(`timeout:${timeoutSec}`)
      }
      return { exitCode: result.exitCode ?? 1 }
    },
  }
}

function addReadDefinition(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  runtime: RemoteToolRuntime,
  defs: ToolDefinition[],
): void {
  const operations = {
    readFile: async (absolutePath: string): Promise<Buffer> => {
      const info = await pathInfo(runtime, "read", absolutePath, "read")
      if (info.resolution.kind === "missing") throw machineFailure("PATH_DENIED", `path not found: ${absolutePath}`)
      if (info.resolution.kind === "dir") throw machineFailure("PATH_DENIED", `path is a directory: ${absolutePath}`)
      return await remoteReadBuffer(runtime, "read", info.resolution.resolvedPath)
    },
    access: async (absolutePath: string): Promise<void> => {
      const info = await pathInfo(runtime, "read", absolutePath, "read")
      if (info.resolution.kind === "missing") throw machineFailure("PATH_DENIED", `path not found: ${absolutePath}`)
      if (info.resolution.kind === "dir") throw machineFailure("PATH_DENIED", `path is a directory: ${absolutePath}`)
    },
    detectImageMimeType: async (absolutePath: string): Promise<string | null | undefined> => {
      if (imageExtension(absolutePath)) {
        throw machineFailure("UNSUPPORTED", "image read over SSH is not supported in P1; use bash or text files")
      }
      return null
    },
    createReadStream: async function* (absolutePath: string, options: { signal?: AbortSignal }): AsyncIterable<Uint8Array> {
      const info = await pathInfo(runtime, "read", absolutePath, "read")
      if (info.resolution.kind === "missing") throw machineFailure("PATH_DENIED", `path not found: ${absolutePath}`)
      const buffer = await remoteReadBuffer(runtime, "read", info.resolution.resolvedPath)
      const chunkSize = 64 * 1024
      for (let offset = 0; offset < buffer.length; offset += chunkSize) {
        if (options.signal?.aborted || currentSignal()?.aborted) throw new Error("Operation aborted")
        yield buffer.subarray(offset, Math.min(buffer.length, offset + chunkSize))
      }
    },
  }
  const def = pi.createReadToolDefinition(runtime.cwd, { operations, autoResizeImages: false })
  defs.push(wrapDefinition(def as unknown as ToolDefinition, runtime, "read"))
}

function addWriteDefinition(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  runtime: RemoteToolRuntime,
  defs: ToolDefinition[],
): void {
  const operations = {
    writeFile: async (absolutePath: string, content: string): Promise<void> => {
      const info = await pathInfo(runtime, "write", absolutePath, "write")
      if (info.resolution.kind === "dir") throw machineFailure("PATH_DENIED", `path is a directory: ${absolutePath}`)
      await remoteWriteBuffer(runtime, "write", info.resolution.resolvedPath, content)
    },
    mkdir: async (dir: string): Promise<void> => {
      const info = await pathInfo(runtime, "write", dir, "write")
      if (info.resolution.kind !== "missing" && info.resolution.kind !== "dir") {
        throw machineFailure("PATH_DENIED", `parent path is not a directory: ${dir}`)
      }
    },
  }
  const def = pi.createWriteToolDefinition(runtime.cwd, { operations })
  defs.push(wrapDefinition(def as unknown as ToolDefinition, runtime, "write"))
}

function addEditDefinition(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  runtime: RemoteToolRuntime,
  defs: ToolDefinition[],
): void {
  const operations = {
    access: async (absolutePath: string): Promise<void> => {
      const info = await pathInfo(runtime, "edit", absolutePath, "write")
      if (info.resolution.kind === "missing") throw machineFailure("PATH_DENIED", `path not found: ${absolutePath}`)
      if (info.resolution.kind === "dir") throw machineFailure("PATH_DENIED", `path is a directory: ${absolutePath}`)
    },
    readFile: async (absolutePath: string): Promise<Buffer> => {
      const info = await pathInfo(runtime, "edit", absolutePath, "write")
      if (info.resolution.kind !== "file") throw machineFailure("PATH_DENIED", `path not found: ${absolutePath}`)
      return await remoteReadBuffer(runtime, "edit", info.resolution.resolvedPath)
    },
    writeFile: async (absolutePath: string, content: string): Promise<void> => {
      const info = await pathInfo(runtime, "edit", absolutePath, "write")
      if (info.resolution.kind === "dir") throw machineFailure("PATH_DENIED", `path is a directory: ${absolutePath}`)
      await remoteWriteBuffer(runtime, "edit", info.resolution.resolvedPath, content)
    },
  }
  const def = pi.createEditToolDefinition(runtime.cwd, { operations })
  defs.push(wrapDefinition(def as unknown as ToolDefinition, runtime, "edit"))
}

function addBashDefinition(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  runtime: RemoteToolRuntime,
  defs: ToolDefinition[],
): void {
  const def = pi.createBashToolDefinition(runtime.cwd, { operations: bashOperations(runtime), exposeSessionEnvironment: false })
  defs.push(wrapDefinition(def as unknown as ToolDefinition, runtime, "bash"))
}

function addLsDefinition(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  runtime: RemoteToolRuntime,
  defs: ToolDefinition[],
): void {
  const def = {
    name: "ls",
    label: "ls",
    description: "List directory contents on the remote machine. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles.",
    promptSnippet: "List directory contents",
    promptGuidelines: [],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to list (default: current directory)" },
        limit: { type: "number", description: "Maximum number of entries to return (default: 500)" },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) {
      return await runRemoteLs(runtime, pi, params ?? {}, signal)
    },
  } as unknown as ToolDefinition
  defs.push(wrapDefinition(def, runtime, "ls"))
}

function addFindOperations(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  runtime: RemoteToolRuntime,
  defs: ToolDefinition[],
): void {
  const operations = {
    exists: async (absolutePath: string): Promise<boolean> => {
      const info = await pathInfo(runtime, "find", absolutePath, "read")
      return info.resolution.kind !== "missing"
    },
    glob: async (pattern: string, searchPath: string, options: { ignore: string[]; limit: number }): Promise<string[]> => {
      const info = await pathInfo(runtime, "find", searchPath, "read")
      if (info.resolution.kind === "missing") throw new Error(`Path not found: ${searchPath}`)
      if (info.resolution.kind !== "dir") throw new Error(`Not a directory: ${searchPath}`)
      const auth = authorizeState(runtime, "find")
      const result = await execSsh(auth.machine, runtime.ctrlRoot, scriptCommand(FIND_SCRIPT, [info.resolution.resolvedPath]), {
        timeoutMs: 30_000,
        maxOutputBytes: 8 * 1024 * 1024,
        ...(currentSignal() === undefined ? {} : { signal: currentSignal() }),
      })
      if (result.exitCode !== 0) {
        if (result.exitCode === 4) throw new Error(`Path not found: ${searchPath}`)
        throw sshFailureFromResult(result, `cannot search ${searchPath}`)
      }
      const ignoreCase = pattern === pattern.toLowerCase()
      const matches: string[] = []
      for (const line of splitLines(result.stdout)) {
        const relative = line === "." ? "" : line.replace(/^\.\//u, "")
        if (relative === "" || relative === ".git" || relative === "node_modules") continue
        if (!matchGlob(relative, pattern, ignoreCase)) continue
        matches.push(relative)
        if (matches.length >= options.limit) break
      }
      return matches
    },
  }
  const def = pi.createFindToolDefinition(runtime.cwd, { operations })
  defs.push(wrapDefinition(def as unknown as ToolDefinition, runtime, "find"))
}

function addGrepDefinition(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  runtime: RemoteToolRuntime,
  defs: ToolDefinition[],
): void {
  void pi
  const def = {
    name: "grep",
    label: "grep",
    description: "Search file contents for a pattern on the remote machine. Returns matching lines with file paths and line numbers.",
    promptSnippet: "Search file contents for patterns",
    promptGuidelines: [],
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Search pattern (regex or literal string)" },
        path: { type: "string", description: "Directory or file to search (default: current directory)" },
        glob: { type: "string", description: "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'" },
        ignoreCase: { type: "boolean", description: "Case-insensitive search (default: false)" },
        literal: { type: "boolean", description: "Treat pattern as literal string instead of regex (default: false)" },
        context: { type: "number", description: "Number of lines to show before and after each match (default: 0)" },
        limit: { type: "number", description: "Maximum number of matches to return (default: 100)" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) {
      return await runRemoteGrep(runtime, params ?? {}, signal)
    },
  } as unknown as ToolDefinition
  defs.push(wrapDefinition(def, runtime, "grep"))
}

export function createRemoteCodingToolDefinitions(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  runtime: RemoteToolRuntime,
): ToolDefinition[] {
  const profile = remoteToolProfile(runtime)
  const defs: ToolDefinition[] = []
  if (!profile.machineAllowed) return defs
  if (profile.allowedCoding.includes("read")) addReadDefinition(pi, runtime, defs)
  if (profile.allowedCoding.includes("write")) addWriteDefinition(pi, runtime, defs)
  if (profile.allowedCoding.includes("edit")) addEditDefinition(pi, runtime, defs)
  if (profile.allowedCoding.includes("bash")) addBashDefinition(pi, runtime, defs)
  if (profile.allowedCoding.includes("ls")) addLsDefinition(pi, runtime, defs)
  if (profile.allowedCoding.includes("find")) addFindOperations(pi, runtime, defs)
  if (profile.allowedCoding.includes("grep")) addGrepDefinition(pi, runtime, defs)
  return defs
}

export function remoteCodingExcludedTools(profile: RemoteToolProfile): string[] {
  const excluded: string[] = []
  for (const tool of REMOTE_CODING_TOOLS) {
    if (!profile.allowedCoding.includes(tool)) excluded.push(tool)
  }
  if (!profile.codemode) excluded.push("codemode")
  excluded.push("powershell")
  return [...new Set(excluded)]
}

export function remoteLocationBlock(input: { machine: Machine; cwd: string; policy?: RoleMachinePolicy }): string {
  const access = input.policy?.tools.write || input.policy?.tools.edit ? "rw" : "ro"
  const roots = input.machine.roots.map((root) => `${root.path}(${root.access})`).join(", ")
  return [
    "[执行位置]",
    `machine: ${input.machine.name} (${input.machine.id}, ssh)`,
    `workdir: ${input.cwd}`,
    `access: ${access}`,
    ...(roots === "" ? [] : [`roots: ${roots}`]),
    "connection: online",
    "所有 read/write/edit/bash/grep/find/ls 都在该机器执行；远端失败不会回落本机。切机器请新开 Focus。",
  ].join("\n")
}

export function createRemoteCodingToolsFromDb(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  input: { dbPath: string; ctrlRoot: string; machineId: string; roleId: string; focusId?: string; cwd: string },
): ToolDefinition[] {
  return createRemoteCodingToolDefinitions(pi, {
    machineId: input.machineId,
    roleId: input.roleId,
    ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
    cwd: input.cwd,
    ctrlRoot: input.ctrlRoot,
    dbPath: input.dbPath,
  })
}

