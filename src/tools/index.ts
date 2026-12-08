import type { DatabaseSync } from "node:sqlite"
import { buildTools } from "../engine/durable.ts"
import type { ToolSpec } from "../engine/durable.ts"
import { CORE_MEMORY_TOOL_NAMES } from "../engine/tools.ts"
import { createJobTools } from "../jobs/tools.ts"
import type { JobRunner } from "../jobs/runner.ts"
import { updateJobMeta } from "../jobs/store.ts"
import type { ImageAttachments } from "../media/attachments.ts"
import { createViewImageTool } from "../media/tool.ts"
import { errorMessage } from "../memory/events.ts"
import type { MemoryIndex } from "../memory/index.ts"
import { TICKET_UNSTARTED_WHY, attachTicketJob, closeTicketUnstarted, openDispatchTicket, settleTicketIfExited } from "../memory/focus.ts"
import { syncFocusOnApplied } from "../memory/proposal-focus.ts"
import { getProposal } from "../memory/proposals.ts"
import { createMemoryRollbackTool } from "../memory/rollback-tool.ts"
import { createAskTool } from "../memory/ask.ts"
import { createFocusListTool, createFocusSetTool, createMemoryPinTool, createSearchContextTool } from "../memory/tools.ts"
import { createRecallTool } from "../memory/recall.ts"
import { createApplyProposalTool, createReverifyProposalTool } from "../selfedit/apply.ts"
import type { SelfEditGate } from "../selfedit/gate.ts"
import { createSelfEditTool } from "../selfedit/tool.ts"
import { applyCodemodeMode, createCodemodeTool, type CodemodeMode } from "./codemode.ts"
import { createToolHelpTool } from "./help.ts"
import { createPiReadOnlyTools } from "./pi-readonly.ts"
import { createPreviewTool, previewDirOf } from "./preview.ts"
import { withSummaries } from "./summary.ts"


const LONG_TOOL_TIMEOUT_MS = 180_000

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

  codemodeMode?: CodemodeMode

  codemodeStore?: Map<string, unknown>

  onFocusChange?: () => void

  onQuestionsChange?: () => void

  onQuestionAsked?: (question: { id: string; text: string; focusId?: string }) => void

  lastSeq?: () => number | undefined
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

function withLongTimeout(tools: ToolSpec[]): ToolSpec[] {
  return tools.map((tool) => ({ ...tool, timeoutMs: LONG_TOOL_TIMEOUT_MS }))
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
  const devMode = opts.devMode ?? true
  const gate = opts.selfEdit
  const base = [
    ...createJobTools({ agentHome: opts.agentHome, runner: opts.runner, db: opts.memory.handle() }),
    ...(gate !== undefined && devMode
      ? [
          ...withLongTimeout(
            createSelfEditTool({ gate }).map((tool) =>
              withSelfEditTicket(tool, { gate, agentHome: opts.agentHome, db: opts.memory.handle() }),
            ),
          ),
          ...withLongTimeout([
            withFocusSync(createApplyProposalTool({ gate }), opts.memory.handle()),
            createReverifyProposalTool({ gate }),
          ]),
        ]
      : []),

    createSearchContextTool({ index: opts.memory }),
    createRecallTool({ db: opts.memory.handle() }),
    createMemoryPinTool({ db: opts.memory.handle() }),
    createMemoryRollbackTool({ db: opts.memory.handle(), agentHome: opts.agentHome }),
    createFocusSetTool({
      db: opts.memory.handle(),
      agentHome: opts.agentHome,
      ...(opts.onFocusChange === undefined ? {} : { onFocusChange: () => opts.onFocusChange?.() }),
    }),
    createFocusListTool({ db: opts.memory.handle(), agentHome: opts.agentHome }),
    createAskTool({
      db: opts.memory.handle(),
      lastSeq: opts.lastSeq,
      ...(opts.onQuestionsChange === undefined ? {} : { onQuestionsChange: () => opts.onQuestionsChange?.() }),
      ...(opts.onQuestionAsked === undefined ? {} : { onQuestionAsked: (question) => opts.onQuestionAsked?.(question) }),
    }),
    ...memoryTools(),
    createViewImageTool({
      agentHome: opts.agentHome,
      sessionId: opts.sessionId,
      attachments: opts.attachments,
    }),
    ...createPiReadOnlyTools(opts.cwd),
    createPreviewTool({
      previewDir: opts.previewDir ?? previewDirOf(opts.agentHome),
      ...(opts.onPreview === undefined ? {} : { onShow: opts.onPreview }),
    }),
  ]
  const registry = withSummaries(applyCodemodeMode([...base, createCodemodeTool({ tools: base, ...(opts.codemodeStore === undefined ? {} : { store: opts.codemodeStore }) })], opts.codemodeMode ?? "on"))
  registry.push(createToolHelpTool({ tools: registry }))
  return registry
}
