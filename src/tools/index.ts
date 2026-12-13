import type { DatabaseSync } from "node:sqlite"
import { buildTools } from "../engine/durable.ts"
import type { ToolSpec } from "../engine/durable.ts"
import { CORE_MEMORY_TOOL_NAMES } from "../engine/tools.ts"
import { createJobTools } from "../jobs/tools.ts"
import type { JobRunner } from "../jobs/runner.ts"
import { listJobRecords } from "../jobs/records.ts"
import { updateJobMeta } from "../jobs/store.ts"
import type { ImageAttachments } from "../media/attachments.ts"
import { createViewImageTool } from "../media/tool.ts"
import { errorMessage } from "../memory/events.ts"
import type { MemoryIndex } from "../memory/index.ts"
import { createAnswerQuestionTool } from "../memory/answer-question.ts"
import { createAskTool } from "../memory/ask.ts"
import { createFocusHeartbeatTool } from "../memory/focus-heartbeat.ts"
import { TICKET_UNSTARTED_WHY, attachTicketJob, closeTicketUnstarted, openDispatchTicket, settleTicketIfExited } from "../memory/focus.ts"
import { createFocusAmendTool } from "../memory/focus-amend.ts"
import { syncFocusOnApplied } from "../memory/proposal-focus.ts"
import { getProposal } from "../memory/proposals.ts"
import { createMemoryRollbackTool } from "../memory/rollback-tool.ts"
import { createFocusAckTool, createFocusListTool, createFocusSetTool, createMemoryPinTool, createSearchContextTool } from "../memory/tools.ts"
import type { FocusDispatchabilityLookup } from "../memory/focus-dispatch-note.ts"
import { createRecallTool } from "../memory/recall.ts"
import type { SelfEditGate } from "../selfedit/gate.ts"
import { createToolHelpTool, TOOL_HELP_TOOL_NAME } from "./help.ts"
import { createPreviewTool, previewDirOf } from "./preview.ts"
import { createProposalActionTool } from "./proposal-action.ts"
import { withSummaries } from "./summary.ts"
import { workerImagesOf } from "./worker-images.ts"

export const CONTROL_PLANE_TOOL_NAMES: readonly string[] = [
  "job_status",
  "job_stop",
  "proposal_action",
  "focus_set",
  "focus_amend",
  "focus_list",
  "focus_ack",
  "focus_heartbeat",
  "ask_user",
  "answer_question",
  "search_context",
  "recall",
  "remember",
  "memory_pin",
  "memory_rollback",
  "view_image",
  "preview",
  TOOL_HELP_TOOL_NAME,
]

export interface CreateToolsOptions {
  agentHome: string
  runner: JobRunner

  memory: MemoryIndex

  selfEdit?: SelfEditGate

  sessionId: string

  attachments: ImageAttachments

  cwd?: string

  previewDir?: string

  onPreview?: (file: string) => void

  devMode?: boolean

  codemodeMode?: "on" | "only"

  codemodeStore?: Map<string, unknown>

  onFocusChange?: (id?: string) => void

  onQuestionsChange?: () => void

  onQuestionAsked?: (question: { id: string; text: string; focusId?: string }) => void

  onProposalDone?: () => void

  lastSeq?: () => number | undefined

  dispatchability?: FocusDispatchabilityLookup
}

export function memoryTools(): ToolSpec[] {
  return buildTools().filter((tool) => CORE_MEMORY_TOOL_NAMES.includes(tool.name))
}

export function withFocusSync(tool: ToolSpec, db: DatabaseSync | undefined): ToolSpec {
  return {
    ...tool,
    async execute(args, ctx) {
      const result = await tool.execute(args, ctx)
      if (result.ok !== true) return result
      const id = typeof args.id === "string" ? args.id.trim() : ""
      try {
        const mergedCommit = db === undefined ? undefined : getProposal(db, id)?.mergedCommit
        syncFocusOnApplied(db, id, mergedCommit)
      } catch (error) {
        console.error(`could not sync focus for applied proposal ${id}: ${errorMessage(error)}`)
      }
      return result
    },
  }
}

export function withSelfEditTicket(
  tool: ToolSpec,
  deps: { gate: SelfEditGate; agentHome: string; db: DatabaseSync | undefined },
): ToolSpec {
  return {
    ...tool,
    async execute(args, ctx) {
      const { db } = deps
      const task = typeof args.task === "string" ? args.task : ""
      const ticket = db === undefined ? undefined : openDispatchTicket(db, { task, source: "self-edit" })
      const result = await tool.execute(args, ctx)
      const jobId = deps.gate.startedJobIdFor?.(task) ?? deps.gate.activeJobId()
      if (ticket !== undefined && db !== undefined) {
        if (result.ok === true && jobId !== undefined) {
          try {
            updateJobMeta(deps.agentHome, jobId, { focusId: ticket.id })
          } catch (error) {
            console.error(`could not record focus ${ticket.id} on job ${jobId}: ${errorMessage(error)}`)
          }
          attachTicketJob(db, { focusId: ticket.id, jobId })
          settleTicketIfExited(db, { agentHome: deps.agentHome, focusId: ticket.id, jobId })
        } else if (result.ok !== true) {
          closeTicketUnstarted(db, { focusId: ticket.id, why: `${TICKET_UNSTARTED_WHY}：${result.output}`.slice(0, 240) })
        }
      }
      return result
    },
  }
}

export function createTools(opts: CreateToolsOptions): ToolSpec[] {
  const db = opts.memory.handle()
  const built = controlPlaneTools(opts, db)
  const registry: ToolSpec[] = []
  for (const name of CONTROL_PLANE_TOOL_NAMES) {
    if (name === TOOL_HELP_TOOL_NAME) {
      registry.push(createToolHelpTool({ tools: registry }))
      continue
    }
    const tool = built.get(name)
    if (tool === undefined) throw new Error(`control plane tool ${name} is not assembled`)
    registry.push(tool)
  }
  const leftovers = [...built.keys()].filter((name) => !CONTROL_PLANE_TOOL_NAMES.includes(name))
  if (leftovers.length > 0) throw new Error(`control plane assembled tools nobody advertises: ${leftovers.join(", ")}`)
  return withSummaries(registry)
}

function controlPlaneTools(opts: CreateToolsOptions, db: DatabaseSync | undefined): Map<string, ToolSpec> {
  const focusChange = opts.onFocusChange === undefined ? {} : { onFocusChange: (id: string) => opts.onFocusChange?.(id) }
  const questionsChange = opts.onQuestionsChange === undefined ? {} : { onQuestionsChange: () => opts.onQuestionsChange?.() }
  const tools = [
    ...createJobTools({ agentHome: opts.agentHome, runner: opts.runner, db }),
    createProposalActionTool({
      db,
      ...(opts.selfEdit === undefined ? {} : { gate: opts.selfEdit }),
      ...(opts.onProposalDone === undefined ? {} : { onDone: () => opts.onProposalDone?.() }),
    }),
    createFocusSetTool({ db, agentHome: opts.agentHome, ...focusChange }),
    createFocusAmendTool({
      db,
      worker: opts.runner,
      runningJobIds: (focusId) => runningJobIds(db, focusId),
      loadImages: (names) => workerImagesOf(opts.agentHome, names),
      ...focusChange,
    }),
    createFocusListTool({
      db,
      agentHome: opts.agentHome,
      ...(opts.dispatchability === undefined ? {} : { dispatchability: opts.dispatchability }),
    }),
    createFocusAckTool({ db, ...focusChange }),
    createFocusHeartbeatTool({ db, ...focusChange }),
    createAskTool({
      db,
      lastSeq: opts.lastSeq,
      ...questionsChange,
      ...(opts.onQuestionAsked === undefined ? {} : { onQuestionAsked: (question) => opts.onQuestionAsked?.(question) }),
    }),
    createAnswerQuestionTool({ db, ...questionsChange, ...focusChange }),
    createSearchContextTool({ index: opts.memory }),
    createRecallTool({ db }),
    createMemoryPinTool({ db }),
    createMemoryRollbackTool({ db, agentHome: opts.agentHome }),
    ...memoryTools(),
    createViewImageTool({
      agentHome: opts.agentHome,
      sessionId: opts.sessionId,
      attachments: opts.attachments,
    }),
    createPreviewTool({
      previewDir: opts.previewDir ?? previewDirOf(opts.agentHome),
      ...(opts.onPreview === undefined ? {} : { onShow: opts.onPreview }),
    }),
  ]
  const allowed = new Set<string>(CONTROL_PLANE_TOOL_NAMES)
  return new Map(tools.filter((tool) => allowed.has(tool.name)).map((tool) => [tool.name, tool]))
}

function runningJobIds(db: DatabaseSync | undefined, focusId: string): string[] {
  if (db === undefined) return []
  return listJobRecords(db, { state: "running", focusId }).map((record) => record.id)
}
