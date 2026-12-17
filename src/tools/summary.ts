import type { ToolSpec } from "../engine/types.ts"
import { oneLine } from "../shared/strings.ts"

export const TOOL_SUMMARY_MAX_CHARS = 120

export const TOOL_SUMMARY = {
  job_status: "Look at a worker mid-flight: its state, elapsed time, exit code and the tail of its output.",
  job_stop: "End a worker that is stuck, looping or working on something you have moved past.",
  proposal_action:
    "Apply, discard or reverify a self-edit proposal; apply and reverify return as soon as they are accepted.",
  focus_open:
    "Open a new Focus Agent for new work or big change (required stages); reuse small changes via focus_message(reopen=true).",
  focus_message:
    "Send changes; reopen=true reuses done/dropped focus, resets to first stage and takes stages; redirect overturns.",
  focus_update:
    "Revise a Focus Agent's stages, checks, goal, title or budgets in place and wake or reopen it without losing its session.",
  focus_inspect:
    "Read one Focus Agent or all of them back with state, actor status, checks, subagents, usage and recent messages.",
  focus_drop: "Give up a Focus Agent with a reason: stop its subagents, abort it and hibernate it.",
  role_create:
    "Create a reusable role for focus_open; names must come from registered skills, mcpServers and extensions.",
  role_list: "List available roles so focus_open can reference one by id or name when opening a focus.",
  ask_user: "Put a decision only the user can make into their focus list, holding the item that waits for the answer.",
  answer_question: "Answer a question you left open, so the item that was waiting for it starts again.",
  search_context:
    "Recall a decision, a file or a phrase the recent window has dropped by searching the whole log and your memories.",
  recall:
    "Recall a past decision, lesson or pitfall before it shapes this step: ls the library, grep its text, read one row.",
  remember: "Write a durable fact, preference or lesson down when it should outlive this conversation's window.",
  memory_pin: "Mark one memory as important for the compactor, or clear the mark you set.",
  memory_rollback:
    "Undo one compaction pass or one memory op by its id when a merge, a supersede or a retire lost something you can name.",
  view_image: "Look at a screenshot or a picture a worker produced when the answer depends on what it shows.",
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
