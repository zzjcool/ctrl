import type { ToolSpec } from "../engine/types.ts"
import {
  FOCUS_STAGE_MAX_NAME_LENGTH,
  FOCUS_STAGE_MAX_STAGES,
  FOCUS_STAGE_MIN_STAGES,
} from "../focus/stage.ts"
import { MAX_FOCUS_TITLE } from "../kernel/focus/state.ts"
import { MAX_FOCUS_CHECKS, MAX_FOCUS_CHECK_TEXT } from "../kernel/focus/checks.ts"
import { QUESTION_OPTIONS_MAX, QUESTION_OPTION_MAX, QUESTION_TEXT_MAX } from "../kernel/ask/questions.ts"
import { REMEMBER_BATCH_MAX, REMEMBER_TAG_MAX } from "../memory/remember-tool.ts"
import { MAX_MEMORY_TAGS, MAX_MEMORY_TEXT } from "../memory/domain.ts"
import { RECALL_GREP_MAX_PATTERNS, RECALL_MAX_CONTEXT, RECALL_MAX_LIMIT, RECALL_READ_MAX_IDS } from "../memory/recall.ts"
import { oneLine } from "../shared/strings.ts"

export const TOOL_SUMMARY_MAX_CHARS = 120

export const TOOL_SUMMARY = {
  job_status: "Look at a worker mid-flight: its state, elapsed time, exit code and output tail; ids checks several jobs in one call.",
  job_stop: "End a stuck or looping worker (id or ids required); ids stops several jobs in one call.",
  proposal_action:
    "Apply, discard or reverify a self-edit proposal; apply and reverify return as soon as they are accepted.",
  focus_open:
    `Open Focus Agent(s): stages ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} short names ≤${FOCUS_STAGE_MAX_NAME_LENGTH} chars, items/key/depends_on; new work, reuse focus_message(reopen=true).`,
  focus_message:
    "Send changes (focus_id+text required); reopen=true reuses done/dropped focus, resets stage; redirect overturns.",
  focus_update:
    `Revise a Focus Agent's title (≤${MAX_FOCUS_TITLE}), stages, checks (≤${MAX_FOCUS_CHECKS}×${MAX_FOCUS_CHECK_TEXT}), goal or budgets in place without losing context.`,
  focus_inspect:
    "Read one focus, focus_ids, or all when omitted; page deliverable/evidence with section+offset+limit; never cuts JSON.",
  focus_drop: "Drop focuses (focus_id/focus_ids + reason required); stop subagents, abort and hibernate; focus_ids drops several.",
  role_capability:
    "Manage roles and capabilities by resource + action (list/get/create/update/delete/probe); secrets stay masked.",
  install_capability:
    "Install/update MCP, Skill or Extension (plugin) in one command; validates+probes, masks secrets, optional role binding.",
  trigger_manage:
    "Ctrl triggers via action list/get/preview/create/update/pause/resume/run/runs/delete; run costs tokens, delete final.",
  machine_manage:
    "Inspect machines (list/get/test/probe); add/update/remove/trust_host are human-only and denied for agents in MVP.",
  ask_user: `Put a user-only decision in their focus list (question ≤${QUESTION_TEXT_MAX} chars, ≤${QUESTION_OPTIONS_MAX} options ≤${QUESTION_OPTION_MAX} each), holding the waiting item.`,
  answer_question: "Answer a question you left open, so the item that was waiting for it starts again.",
  search_context:
    "Recall a dropped decision, file or phrase by searching the whole log and memories; queries batches several searches.",
  recall:
    `Recall memories: mode optional (ids→read, pattern/patterns→grep, else ls); limit 1–${RECALL_MAX_LIMIT}, context 0–${RECALL_MAX_CONTEXT}.`,
  remember: `Write durable facts or lessons down to outlive this window (text ≤${MAX_MEMORY_TEXT} chars, ≤${MAX_MEMORY_TAGS} tags ≤${REMEMBER_TAG_MAX}, salience 0–1; entries ≤${REMEMBER_BATCH_MAX}).`,
  memory_pin: "Mark memories as important for the compactor, or clear the mark; ids pins several in one call.",
  memory_rollback:
    "Undo one compaction pass or one memory op by its id when a merge, a supersede or a retire lost something you can name.",
  view_image: "Look at screenshots or pictures a worker produced when the answer depends on what they show; paths batches several.",
  preview:
    `Show a rendered page to the user interface and get a receipt; content/file ≤1 MB, one of content/file, name ≤120.`,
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
