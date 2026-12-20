import type { ToolSpec } from "../engine/types.ts"
import { oneLine } from "../shared/strings.ts"

export const TOOL_SUMMARY_MAX_CHARS = 120

export const TOOL_SUMMARY = {
  job_status: "Look at a worker mid-flight: its state, elapsed time, exit code and output tail; ids checks several jobs in one call.",
  job_stop: "End a stuck or looping worker; ids stops several jobs in one call.",
  proposal_action:
    "Apply, discard or reverify a self-edit proposal; apply and reverify return as soon as they are accepted.",
  focus_open:
    "Open Focus Agent(s) (stages, items/depends_on/key) for new work; reuse small changes via focus_message(reopen=true).",
  focus_message:
    "Send changes; reopen=true reuses done/dropped focus, resets to first stage and takes stages; redirect overturns.",
  focus_update:
    "Revise a Focus Agent's stages, checks, goal, title or budgets in place and wake or reopen it without losing its session.",
  focus_inspect:
    "Read one focus, focus_ids subset or all with state, actor, checks, subagents, usage and recent messages.",
  focus_drop: "Give up focuses with a reason: stop subagents, abort and hibernate; focus_ids drops several in one call.",
  role_create:
    "Create a reusable role for focus_open; names must come from registered skills, mcpServers and extensions.",
  role_list: "List available roles so focus_open can reference one by id or name when opening a focus.",
  role_get: "Read one role by id or name with its prompt and resolved capability bindings and health status.",
  role_update: "Update a role's name, description, prompt or skill/MCP/extension names; referenced names must exist.",
  role_delete: "Delete a role by id or name; existing focuses keep their snapshot, new opens can no longer use it.",
  capability_list:
    "List skill/mcp/extension capabilities with id, status, masked config, source path and bound roles; kind filters.",
  capability_get: "Read one capability by id or name: masked config, validation/health, source and roles that bind it.",
  capability_create: "Create a skill, MCP server or extension capability with API validation; returns its id and masked config.",
  capability_update: "Update capability description, enabled, content/path or MCP config; secrets stay masked or preserved.",
  capability_delete: "Delete a capability; conflicts list binding roles unless force=true unlinks and deletes it.",
  capability_probe: "Deep-probe a capability: static checks or MCP tools/list, returning ok, tools and errors.",
  ask_user: "Put a decision only the user can make into their focus list, holding the item that waits for the answer.",
  answer_question: "Answer a question you left open, so the item that was waiting for it starts again.",
  search_context:
    "Recall a dropped decision, file or phrase by searching the whole log and memories; queries batches several searches.",
  recall:
    "Recall a past decision, lesson or pitfall: ls the library, grep multiple patterns, read up to 20 ids.",
  remember: "Write durable facts, preferences or lessons down when they should outlive this window; entries batches several.",
  memory_pin: "Mark memories as important for the compactor, or clear the mark; ids pins several in one call.",
  memory_rollback:
    "Undo one compaction pass or one memory op by its id when a merge, a supersede or a retire lost something you can name.",
  view_image: "Look at screenshots or pictures a worker produced when the answer depends on what they show; paths batches several.",
  preview:
    "Show a rendered page to the user's interface and get back only a receipt: the file, its size and its preview URL.",
  tool_help: "Fetch the full description and parameter schema of the tools you name, or the one-line catalogue.",
} as const

function toolSummaryOf(name: string): string | undefined {
  return (TOOL_SUMMARY as Record<string, string | undefined>)[name]
}

export function requireToolSummary(name: string): string {
  const summary = toolSummaryOf(name)
  if (summary === undefined) throw new Error(`tool ${name} has no summary in TOOL_SUMMARY`)
  return summary
}

export function clippedSummary(tool: { name: string; description: string }): string {
  const summary = toolSummaryOf(tool.name)
  if (summary !== undefined) return summary
  return oneLine(tool.description, TOOL_SUMMARY_MAX_CHARS)
}

export function withSummaries(tools: ToolSpec[]): ToolSpec[] {
  return tools.map((tool) => (tool.summary === undefined ? { ...tool, summary: clippedSummary(tool) } : tool))
}
