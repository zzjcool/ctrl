import type { ToolSpec } from "../engine/types.ts"
import { oneLine } from "../shared/strings.ts"

export const TOOL_SUMMARY_MAX_CHARS = 120

export const TOOL_SUMMARY = {
  read: "Open one file by absolute path, inside the repo or outside it, when you need its exact text.",
  grep: "Find the lines that match a pattern wherever it lives, when you know the text but not the file.",
  find: "Locate files by name or glob anywhere on disk when you know what they are called, not where.",
  ls: "List one directory by absolute path to see what sits next to a file before you read or edit it.",
  codemode: "Run several read-only lookups in one snippet when the answer needs a filter, a count or a join.",
  delegate: "Hand a shell command, a test run or an edit to a background pi worker, and be woken when it exits.",
  job_status: "Look at a worker mid-flight: its state, elapsed time, exit code and the tail of its output.",
  job_continue: "Send a follow-up to a finished worker, keeping its model, thinking budget, cwd and worktree.",
  job_diff: "Read what a worker changed in its worktree before you report it, merge it or throw it away.",
  job_cleanup: "Remove a finished worker's worktree and its delegate branch once that work is merged or dropped.",
  job_stop: "End a worker that is stuck, looping or working on something you have moved past.",
  search_context:
    "Recall a decision, a file or a phrase the recent window has dropped by searching the whole log and your memories.",
  focus_set:
    "Open or update one piece of work under a stable key, so the user sees it and a repeat call lands on that item.",
  focus_list: "Read the focus list back with keys, states, ages and blockers before you claim what is in flight.",
  ask_user: "Put a decision only the user can make into their focus list, holding the item that waits for the answer.",
  recall:
    "Recall a past decision, lesson or pitfall before it shapes this step: ls the library, grep its text, read one row.",
  remember: "Write a durable fact, preference or lesson down when it should outlive this conversation's window.",
  memory_pin: "Mark one memory as important for the compactor, or clear the mark you set.",
  memory_rollback:
    "Undo one compaction pass or one memory op by its id when a merge, a supersede or a retire lost something you can name.",
  view_image: "Look at a screenshot or a picture a worker produced when the answer depends on what it shows.",
  preview:
    "Show a rendered page to the user's interface and get back only a receipt: the file, its size and its preview URL.",
  self_edit: "Change your own source: hand the edit to a worker and get a proposal with the checks already run.",
  apply_proposal: "Merge one of your self-edit proposals into the running code after you read its diff and checks.",
  reverify_proposal: "Re-run the checks of a proposal whose slot failed on a flaky suite, leaving the branch alone.",
  tool_help: "Fetch the full description and parameter schema of the tools you name, or the one-line catalogue.",
} as const

export function toolSummaryOf(name: string): string | undefined {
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
