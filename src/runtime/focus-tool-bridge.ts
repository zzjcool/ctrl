import type { ToolDefinition } from "@earendil-works/pi-coding-agent"
import {
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  RECALL_TOOL_PARAMETERS,
} from "../memory/recall.ts"
import {
  REMEMBER_TOOL_DESCRIPTION,
  REMEMBER_TOOL_PARAMETERS,
  REMEMBER_TOOL_NAME,
} from "../memory/shared-memory.ts"

export interface RemoteToolCallRequest {
  push: "tool_call"
  callId: string
  focusId: string
  name: string
  args: Record<string, unknown>
}

export interface RemoteToolResultPayload {
  callId: string
  ok: boolean
  output: string
}

export type RemoteToolExecutor = (
  focusId: string,
  name: string,
  args: Record<string, unknown>,
) => Promise<{ ok: boolean; output: string }>

type ToolSchema = ToolDefinition["parameters"]

function objectSchema(
  properties: Record<string, Record<string, unknown>>,
  required: string[] = [],
): ToolSchema {
  return {
    type: "object",
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  } as unknown as ToolSchema
}

const DISPATCH_ITEM_PROPERTIES = {
  task: { type: "string", description: "Clear task instructions for the worker." },
  cwd: { type: "string", description: "Working directory for the worker." },
  readOnly: { type: "boolean", description: "true runs a read-only worker (read/grep/find/ls + recall/remember)." },
  role: { type: "string", description: "Optional legacy role label." },
  model: { type: "string", description: "Optional model override." },
  thinking: { type: "string", description: "Optional thinking level." },
}

const DISPATCH_SCHEMA = objectSchema(DISPATCH_ITEM_PROPERTIES, ["task"])

const DISPATCH_WORKERS_SCHEMA = objectSchema(
  {
    tasks: {
      type: "array",
      description: "The workers to start in parallel; each item is { task, cwd?, readOnly?, model?, thinking? }.",
      items: objectSchema(DISPATCH_ITEM_PROPERTIES, ["task"]),
    },
  },
  ["tasks"],
)

const WAIT_SCHEMA = objectSchema({
  jobIds: { type: "array", items: { type: "string" }, description: "Optional specific worker job ids." },
  all: { type: "boolean", description: "Wait for all targets (default true)." },
  any: { type: "boolean", description: "Return as soon as any one target settles." },
  timeoutMs: { type: "number", description: "Maximum wait in milliseconds; default 120000, max 600000." },
})

const STATUS_SCHEMA = objectSchema({
  jobId: { type: "string", description: "Optional specific subagent job id." },
})

const STOP_SCHEMA = objectSchema(
  {
    jobId: { type: "string", description: "The subagent job id to stop." },
    reason: { type: "string", description: "Why the subagent is being stopped." },
  },
  ["jobId"],
)

const PROGRESS_SCHEMA = objectSchema(
  {
    stage: { type: "string", description: "Short stage label." },
    summary: { type: "string", description: "Concise one-line progress summary." },
  },
  ["summary"],
)

const ASK_SCHEMA = objectSchema(
  {
    question: { type: "string", description: "The question that only the human can decide." },
    options: { type: "array", items: { type: "string" }, description: "Optional concise choices." },
  },
  ["question"],
)

const SUBMIT_SCHEMA = objectSchema(
  {
    summary: { type: "string", description: "Concise evidence-backed summary of what was completed." },
    deliverable: {
      type: "string",
      description: "Deliverable shown on the focus detail: what was done and what was produced (files, paths, commits, reports, links).",
    },
    evidence: { type: "array", items: { type: "string" }, description: "Optional evidence lines." },
  },
  ["summary", "deliverable"],
)

const RECALL_SCHEMA = RECALL_TOOL_PARAMETERS as unknown as ToolSchema

const REMEMBER_SCHEMA = REMEMBER_TOOL_PARAMETERS as unknown as ToolSchema

export function isRemoteToolCallPush(value: unknown): value is RemoteToolCallRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    record.push === "tool_call" &&
    typeof record.callId === "string" &&
    typeof record.focusId === "string" &&
    typeof record.name === "string" &&
    typeof record.args === "object" &&
    record.args !== null
  )
}

function remoteTool(
  focusId: string,
  name: string,
  label: string,
  description: string,
  parameters: ToolSchema,
  executeRemote: RemoteToolExecutor,
): ToolDefinition {
  return {
    name,
    label,
    description,
    parameters,
    async execute(_toolCallId, params) {
      const args =
        typeof params === "object" && params !== null && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {}
      const result = await executeRemote(focusId, name, args)
      return {
        content: [{ type: "text", text: result.output }],
        details: { ok: result.ok },
      }
    },
  }
}

export function createRemoteFocusTools(
  focusId: string,
  executeRemote: RemoteToolExecutor,
): ToolDefinition[] {
  return [
    remoteTool(
      focusId,
      "dispatch_subagent",
      "Dispatch Subagent",
      "Dispatch one worker (own git worktree, runs immediately); set readOnly:true for recon/review.",
      DISPATCH_SCHEMA,
      executeRemote,
    ),
    remoteTool(
      focusId,
      "dispatch_workers",
      "Dispatch Workers",
      "Dispatch N workers in one call, all in parallel, each in its own git worktree. Follow with subagent_wait.",
      DISPATCH_WORKERS_SCHEMA,
      executeRemote,
    ),
    remoteTool(
      focusId,
      "subagent_wait",
      "Wait Subagents",
      "Wait for this focus's workers (all, or any:true) with an optional timeout and return each worker's result summary.",
      WAIT_SCHEMA,
      executeRemote,
    ),
    remoteTool(
      focusId,
      "subagent_status",
      "Subagent Status",
      "Check status of subagent workers belonging to this focus.",
      STATUS_SCHEMA,
      executeRemote,
    ),
    remoteTool(
      focusId,
      "subagent_stop",
      "Stop Subagent",
      "Stop a running subagent worker belonging to this focus.",
      STOP_SCHEMA,
      executeRemote,
    ),
    remoteTool(
      focusId,
      "focus_report_progress",
      "Report Progress",
      "Record a concise stage and progress summary visible to the user and Main.",
      PROGRESS_SCHEMA,
      executeRemote,
    ),
    remoteTool(
      focusId,
      "focus_ask_user",
      "Ask User",
      "Pause this focus in waiting_human when a human decision or missing credential is required.",
      ASK_SCHEMA,
      executeRemote,
    ),
    remoteTool(
      focusId,
      "focus_submit_completion",
      "Submit Completion",
      "Submit this focus for deterministic acceptance check verification with a deliverable (what was done and what was produced). Must be called when the goal is finished.",
      SUBMIT_SCHEMA,
      executeRemote,
    ),
    remoteTool(focusId, RECALL_TOOL_NAME, "Recall", RECALL_TOOL_DESCRIPTION, RECALL_SCHEMA, executeRemote),
    remoteTool(focusId, REMEMBER_TOOL_NAME, "Remember", REMEMBER_TOOL_DESCRIPTION, REMEMBER_SCHEMA, executeRemote),
  ]
}

export interface RemoteToolHubOptions {
  reconnectWaitMs?: number
  callTimeoutMs?: number
}

export interface RemoteToolHub {
  invoke(
    focusId: string,
    name: string,
    args: Record<string, unknown>,
    send: (frame: RemoteToolCallRequest) => boolean,
  ): Promise<{ ok: boolean; output: string }>
  flushPending(trySend: (frame: RemoteToolCallRequest) => boolean): void
  resolve(payload: RemoteToolResultPayload): void
  failAll(reason: string): void
}

const REMOTE_TOOL_TIMEOUT_MS = 600_000
const REMOTE_TOOL_RECONNECT_WAIT_MS = 20_000

interface PendingToolCall {
  resolve: (value: { ok: boolean; output: string }) => void
  timer: NodeJS.Timeout
  frame: RemoteToolCallRequest
  queued: boolean
}

function armTimer(ms: number, run: () => void): NodeJS.Timeout {
  return setTimeout(run, ms)
}

function positiveMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

export function createRemoteToolHub(options: RemoteToolHubOptions = {}): RemoteToolHub {
  const reconnectWaitMs = positiveMs(options.reconnectWaitMs, REMOTE_TOOL_RECONNECT_WAIT_MS)
  const callTimeoutMs = positiveMs(options.callTimeoutMs, REMOTE_TOOL_TIMEOUT_MS)
  let seq = 0
  const pending = new Map<string, PendingToolCall>()
  const settle = (callId: string, result: { ok: boolean; output: string }): void => {
    const entry = pending.get(callId)
    if (entry === undefined) return
    pending.delete(callId)
    clearTimeout(entry.timer)
    entry.resolve(result)
  }
  const schedule = (callId: string, entry: PendingToolCall, ms: number, output: string): void => {
    clearTimeout(entry.timer)
    entry.timer = armTimer(ms, () => {
      settle(callId, { ok: false, output })
    })
  }
  const waitCall = (
    callId: string,
    frame: RemoteToolCallRequest,
    queued: boolean,
    timeoutMs: number,
    timeoutOutput: string,
  ): Promise<{ ok: boolean; output: string }> => {
    return new Promise((resolve) => {
      const entry: PendingToolCall = {
        resolve,
        frame,
        queued,
        timer: armTimer(0, () => undefined),
      }
      pending.set(callId, entry)
      schedule(callId, entry, timeoutMs, timeoutOutput)
    })
  }
  return {
    invoke(focusId, name, args, send) {
      seq += 1
      const callId = `ftc-${seq}-${Date.now().toString(36)}`
      const frame: RemoteToolCallRequest = { push: "tool_call", callId, focusId, name, args }
      if (send(frame)) return waitCall(callId, frame, false, callTimeoutMs, `focus tool ${name} timed out`)
      return waitCall(
        callId,
        frame,
        true,
        reconnectWaitMs,
        `ctrl server client did not reconnect for tool ${name}`,
      )
    },
    flushPending(trySend) {
      for (const [callId, entry] of [...pending.entries()]) {
        if (!entry.queued) continue
        if (!trySend(entry.frame)) continue
        entry.queued = false
        schedule(callId, entry, callTimeoutMs, `focus tool ${entry.frame.name} timed out`)
      }
    },
    resolve(payload) {
      settle(payload.callId, { ok: payload.ok, output: payload.output })
    },
    failAll(reason) {
      for (const callId of [...pending.keys()]) settle(callId, { ok: false, output: reason })
    },
  }
}
