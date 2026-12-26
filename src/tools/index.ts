import type { DatabaseSync } from "node:sqlite"
import { buildTools } from "../engine/durable.ts"
import type { ToolSpec } from "../engine/durable.ts"
import { CORE_MEMORY_TOOL_NAMES } from "../engine/tools.ts"
import { createJobTools } from "../jobs/tools.ts"
import type { JobRunner } from "../jobs/runner.ts"
import type { ImageAttachments } from "../media/attachments.ts"
import { createViewImageTool } from "../media/tool.ts"
import type { MemoryIndex } from "../memory/index.ts"
import { createAnswerQuestionTool } from "../memory/answer-question.ts"
import { createAskTool } from "../memory/ask.ts"
import { createMemoryRollbackTool } from "../memory/rollback-tool.ts"
import { createMemoryPinTool, createSearchContextTool } from "../memory/tools.ts"
import { createRecallTool } from "../memory/recall.ts"
import type { SelfEditGate } from "../selfedit/gate.ts"
import { createMainFocusTools, MAIN_FOCUS_TOOL_NAMES } from "../focus/main-tools.ts"
import { createMainRoleCapabilityTools, ROLE_CAPABILITY_TOOL_NAMES } from "../focus/main-role-capability-tools.ts"
import { createMainInstallCapabilityTools, INSTALL_CAPABILITY_TOOL_NAMES } from "../focus/main-install-capability-tools.ts"
import { createMainTriggerTool, TRIGGER_MANAGE_TOOL_NAME } from "./trigger-manage.ts"
import type { TriggerService } from "../triggers/service-types.ts"
import { createCapabilityService } from "../capabilities/service.ts"
import { createRoleService } from "../focus/roles.ts"
import type { FocusActorService } from "../focus/service.ts"
import { resolveFocusPiConfig } from "../runtime/pi-config.ts"
import type { FocusPiConfig } from "../runtime/pi-config.ts"
import { createToolHelpTool, TOOL_HELP_TOOL_NAME } from "./help.ts"
import { createPreviewTool, previewDirOf } from "./preview.ts"
import { createMachineManageTool, MACHINE_MANAGE_TOOL_NAME } from "./machine-manage.ts"
import { dataRootOfAgentHome } from "../shared/data-dirs.ts"
import { createProposalActionTool } from "./proposal-action.ts"
import { withSummaries } from "./summary.ts"

export const CONTROL_PLANE_TOOL_NAMES: readonly string[] = [
  "job_status",
  "job_stop",
  "proposal_action",
  "focus_open",
  "focus_message",
  "focus_update",
  "focus_inspect",
  "focus_drop",
  ...ROLE_CAPABILITY_TOOL_NAMES,
  ...INSTALL_CAPABILITY_TOOL_NAMES,
  TRIGGER_MANAGE_TOOL_NAME,
  MACHINE_MANAGE_TOOL_NAME,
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

interface CreateToolsOptions {
  agentHome: string
  runner: JobRunner

  memory: MemoryIndex

  selfEdit?: SelfEditGate

  sessionId: string

  attachments: ImageAttachments

  cwd?: string

  previewDir?: string

  onPreview?: (file: string) => void

  codemodeMode?: "on" | "only"

  codemodeStore?: Map<string, unknown>

  onFocusChange?: (id?: string) => void

  onQuestionsChange?: () => void

  onQuestionAsked?: (question: { id: string; text: string; focusId?: string }) => void

  onProposalDone?: () => void

  lastSeq?: () => number | undefined

  focusActors?: FocusActorService

  triggers?: TriggerService

  onTriggerChange?: () => void

  roleConfig?: FocusPiConfig
  ctrlRoot?: string
}

function memoryTools(): ToolSpec[] {
  return buildTools().filter((tool) => CORE_MEMORY_TOOL_NAMES.includes(tool.name))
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
  const focusActors = opts.focusActors
  const focusTools = focusActors === undefined ? unavailableFocusTools() : createMainFocusTools(focusActors)
  const roleConfig = opts.roleConfig ?? resolveFocusPiConfig({ ctrlRoot: opts.agentHome, env: {} })
  const roleService = createRoleService({ db, config: roleConfig })
  const capabilityService = createCapabilityService({ db, config: roleConfig })
  const roleCapabilityTools = createMainRoleCapabilityTools(capabilityService, roleService)
  const installCapabilityTools = createMainInstallCapabilityTools(capabilityService, roleService, roleConfig)
  const triggerTool = createMainTriggerTool(opts.triggers, {
    ...(opts.onTriggerChange === undefined ? {} : { onTriggerChange: opts.onTriggerChange }),
  })
  const machineManageTool = createMachineManageTool({
    db,
    ctrlRoot: opts.ctrlRoot ?? opts.roleConfig?.ctrlRoot ?? dataRootOfAgentHome(opts.agentHome) ?? opts.agentHome,
  })
  const tools = [
    ...createJobTools({ agentHome: opts.agentHome, runner: opts.runner, db }),
    createProposalActionTool({
      db,
      ...(opts.selfEdit === undefined ? {} : { gate: opts.selfEdit }),
      ...(opts.onProposalDone === undefined ? {} : { onDone: () => opts.onProposalDone?.() }),
    }),
    ...focusTools,
    ...roleCapabilityTools,
    ...installCapabilityTools,
    triggerTool,
    machineManageTool,
    createAskTool({
      db,
      lastSeq: opts.lastSeq,
      ...questionsChange,
      ...(opts.onQuestionAsked === undefined ? {} : { onQuestionAsked: (question) => opts.onQuestionAsked?.(question) }),
    }),
    createAnswerQuestionTool({
      db,
      ...questionsChange,
      ...focusChange,
      ...(focusActors === undefined
        ? {}
        : {
            wakeFocus: (focusId: string, questionId: string, answer: string) =>
              focusActors.answerQuestionAndWake(focusId, questionId, answer, "main"),
          }),
    }),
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

function unavailableFocusTool(name: string): ToolSpec {
  return {
    name,
    ...(name === "focus_inspect" ? { parallel: true } : {}),
    description: `${name} operates on persistent focus actors when focus actors are wired in this process.`,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: true },
    async execute() {
      return { ok: true, output: `${name} is unavailable: focus actors are not wired in this process` }
    },
  }
}

function unavailableFocusTools(): ToolSpec[] {
  return [...MAIN_FOCUS_TOOL_NAMES].map(unavailableFocusTool)
}
