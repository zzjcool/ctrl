import { spawn } from "node:child_process"
import { errorText } from "./validate.ts"

export interface McpProbeResult {
  ok: boolean
  tools?: string[]
  toolCount?: number
  durationMs: number
  error?: string
}

const DEFAULT_TIMEOUT_MS = 10_000

function expandEnv(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (_match, name: string) => env[name] ?? "")
}

function recordOf(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry
  }
  return result
}

function resolvedEnv(record: Record<string, unknown>, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const extra: Record<string, string> = {}
  for (const [key, value] of Object.entries(recordOf(record.env))) {
    extra[key] = value.startsWith("!") ? value : expandEnv(value, base)
  }
  return { ...base, ...extra }
}

function resolvedHeaders(record: Record<string, unknown>, base: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(recordOf(record.headers))) {
    headers[key] = value.startsWith("!") ? value : expandEnv(value, base)
  }
  return headers
}

function jsonRpcLines(buffer: string): { messages: Array<Record<string, unknown>>; rest: string } {
  const messages: Array<Record<string, unknown>> = []
  const lines = buffer.split("\n")
  const rest = lines.pop() ?? ""
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        messages.push(parsed as Record<string, unknown>)
      }
    } catch {}
  }
  return { messages, rest }
}

function probeStdio(config: Record<string, unknown>, timeoutMs: number): Promise<McpProbeResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const command = typeof config.command === "string" ? config.command : ""
    const args = Array.isArray(config.args) ? config.args.filter((entry): entry is string => typeof entry === "string") : []
    const cwd = typeof config.cwd === "string" && config.cwd !== "" ? config.cwd : process.cwd()
    const env = resolvedEnv(config, process.env)
    let settled = false
    let buffer = ""
    let stderr = ""
    const finish = (result: Omit<McpProbeResult, "durationMs">): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill("SIGKILL")
      } catch {}
      resolve({ ...result, durationMs: Date.now() - startedAt })
    }
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
    const timer = setTimeout(() => finish({ ok: false, error: "MCP connection timed out" }), timeoutMs)
    const send = (message: Record<string, unknown>): void => {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`)
      } catch (error) {
        finish({ ok: false, error: errorText(error) })
      }
    }
    child.on("error", (error) => finish({ ok: false, error: `MCP server failed to start: ${error.message}` }))
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8")
    })
    child.on("exit", (code) => {
      if (!settled) finish({ ok: false, error: `MCP server exited (code ${String(code)}): ${stderr.trim()}` })
    })
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      const parsed = jsonRpcLines(buffer)
      buffer = parsed.rest
      for (const message of parsed.messages) {
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
        }
        if (message.id === 2) {
          if (message.error !== undefined) {
            finish({ ok: false, error: `tools/list failed: ${JSON.stringify(message.error)}` })
            return
          }
          const result = message.result as Record<string, unknown> | undefined
          const tools = Array.isArray(result?.tools)
            ? result.tools
                .map((tool) => (typeof tool === "object" && tool !== null ? (tool as Record<string, unknown>).name : undefined))
                .filter((name): name is string => typeof name === "string")
            : []
          finish({ ok: true, tools, toolCount: tools.length })
        }
      }
    })
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ctrl", version: "0.1.0" },
      },
    })
  })
}

function parseSseOrJson(text: string, contentType: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  if (!contentType.includes("text/event-stream")) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }
  let last: Record<string, unknown> | undefined
  for (const block of trimmed.split(/\n\n+/u)) {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n")
    if (data === "") continue
    try {
      const parsed: unknown = JSON.parse(data)
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) last = parsed as Record<string, unknown>
    } catch {}
  }
  return last
}

async function postJsonRpc(
  url: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ message: Record<string, unknown> | undefined; sessionId: string | undefined }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(payload),
    signal,
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const text = await response.text()
  const contentType = response.headers.get("content-type") ?? ""
  return {
    message: parseSseOrJson(text, contentType),
    sessionId: response.headers.get("mcp-session-id") ?? undefined,
  }
}

async function probeHttp(config: Record<string, unknown>, timeoutMs: number): Promise<McpProbeResult> {
  const startedAt = Date.now()
  const url = typeof config.url === "string" ? config.url : ""
  const headers = resolvedHeaders(config, process.env)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const init = await postJsonRpc(
      url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ctrl", version: "0.1.0" } },
      },
      headers,
      controller.signal,
    )
    const session = init.sessionId
    const nextHeaders = session === undefined ? headers : { ...headers, "mcp-session-id": session }
    await postJsonRpc(url, { jsonrpc: "2.0", method: "notifications/initialized", params: {} }, nextHeaders, controller.signal).catch(
      () => undefined,
    )
    const listed = await postJsonRpc(url, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, nextHeaders, controller.signal)
    if (listed.message?.error !== undefined) {
      return { ok: false, error: `tools/list failed: ${JSON.stringify(listed.message.error)}`, durationMs: Date.now() - startedAt }
    }
    const result = listed.message?.result as Record<string, unknown> | undefined
    const tools = Array.isArray(result?.tools)
      ? result.tools
          .map((tool) => (typeof tool === "object" && tool !== null ? (tool as Record<string, unknown>).name : undefined))
          .filter((name): name is string => typeof name === "string")
      : []
    return { ok: true, tools, toolCount: tools.length, durationMs: Date.now() - startedAt }
  } catch (error) {
    const message = controller.signal.aborted ? "MCP connection timed out" : errorText(error)
    return { ok: false, error: message, durationMs: Date.now() - startedAt }
  } finally {
    clearTimeout(timer)
  }
}

export function probeMcp(config: Record<string, unknown>, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<McpProbeResult> {
  if (typeof config.url === "string" && config.url !== "") return probeHttp(config, timeoutMs)
  if (typeof config.command === "string" && config.command !== "") return probeStdio(config, timeoutMs)
  return Promise.resolve({ ok: false, error: "MCP server needs a command or a url", durationMs: 0 })
}
