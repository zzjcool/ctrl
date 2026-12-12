import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import {
  anchorLosses,
  anchorReason,
  evidenceIssues,
  missingMemoryIds,
  pendingBatchIds,
  protectionReason,
  visibilityIssues,
} from "./compaction-guards.ts"
import {
  REJECT_ANCHORS,
  REJECT_EVIDENCE,
  REJECT_INVENTED,
  REJECT_OTHER,
  REJECT_PROTECTED,
  REJECT_VISIBILITY,
  issueCode,
  problem,
  type CodedProblem,
  type MemoryOpRejectCode,
} from "./compaction-reject.ts"
import { applyCompactionOp } from "./compaction-exec.ts"
import { auditMemoryOp, auditRejectedOp, newCompactionOpId } from "./compaction-ops.ts"
import {
  COMPACTION_PROMOTE_TARGETS,
  opTargets,
  parseCompactionOp,
  type CompactionOpRequest,
} from "./compaction-request.ts"
import {
  agentsMdBudget,
  promoteToAgentsMd,
  restoreAgentsMdSnapshot,
  type AgentsMdOpSnapshot,
} from "./agents-md-promote.ts"
import { compactionScopeOf, noteCompactionAccept, noteCompactionReject, type CompactionRunState } from "./compaction-run-state.ts"
import { MEMORY_EDGE_KINDS } from "./edges.ts"
import { errorMessage } from "./events.ts"
import type { MemoryIndex } from "./index.ts"
import { MAX_MEMORY_TEXT, MEMORY_KINDS, getMemory } from "./memories.ts"
import { PROFILE_MAX_BYTES, PROFILE_PATCH_MAX_CHARS, PROFILE_SECTIONS, PROFILE_SHRINK_GUARD_MIN_BYTES } from "./profile.ts"
import { promoteToProfile, restoreProfileSnapshot, type ProfileOpSnapshot } from "./profile-promote.ts"
import { createRecallTool } from "./recall.ts"
import { createSearchContextTool } from "./tools.ts"
import type { MemoryDb } from "./store-compaction.ts"

export const COMPACTION_KEEP_TOOL = "memory_keep"
export const COMPACTION_MERGE_TOOL = "memory_merge"
export const COMPACTION_SUPERSEDE_TOOL = "memory_supersede"
export const COMPACTION_RETIRE_TOOL = "memory_retire"
export const COMPACTION_EDGE_TOOL = "memory_edge"
export const COMPACTION_PROMOTE_TOOL = "memory_promote"

export const COMPACTION_PROPOSAL_TOOL_NAMES: readonly string[] = [
  COMPACTION_KEEP_TOOL,
  COMPACTION_MERGE_TOOL,
  COMPACTION_SUPERSEDE_TOOL,
  COMPACTION_RETIRE_TOOL,
  COMPACTION_EDGE_TOOL,
  COMPACTION_PROMOTE_TOOL,
]

export const COMPACTION_RECALL_TOOL = "recall"
export const COMPACTION_SEARCH_TOOL = "search_context"

export const COMPACTION_TOOL_NAMES: readonly string[] = [
  COMPACTION_RECALL_TOOL,
  COMPACTION_SEARCH_TOOL,
  ...COMPACTION_PROPOSAL_TOOL_NAMES,
]

export const COMPACTION_SEARCH_LIMIT = 20
export const COMPACTION_ACTOR = "compactor"

export interface CompactionToolsOptions {
  db: MemoryDb
  index: MemoryIndex
  state: CompactionRunState
  home?: string
  now?: () => Date
  stagingId?: () => string
}

interface AppliedOp {
  op: string
  ids: string[]
  createdId?: string
}

interface RejectedOp {
  op: string
  ids: string[]
  reason: string
}

interface Ledger {
  applied: AppliedOp[]
  rejected: RejectedOp[]
}

export interface PromotionNote {
  profile?: { path: string; bytes: number; budget: number; overBudget: boolean }
  agentsMd?: { path: string; chars: number; budget: number; overBudget: boolean }
  diff?: { added: string[]; removed: string[] }
  unchanged?: boolean
  duplicate?: boolean
  protected?: Array<{ id: string; reason: string }>
}

interface ToolContext {
  db: MemoryDb
  state: CompactionRunState
  now: Date
}

const idsSchema = {
  type: "array",
  items: { type: "string" },
  maxItems: 20,
  description: "Memory ids, each one either in this batch or returned by recall this round.",
}

const evidenceSchema = {
  type: "array",
  items: { type: "string" },
  maxItems: 20,
  description: "Memory ids that justify the change; required for lossy operations.",
}

const tagsSchema = {
  type: "array",
  items: { type: "string" },
  maxItems: 12,
  description: "Tags for the resulting row.",
}

const importanceSchema = { type: "number", minimum: 0, maximum: 1, description: "Importance of the resulting row." }

function schema(properties: Record<string, unknown>, required: string[]): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

export function createCompactionTools(opts: CompactionToolsOptions): ToolSpec[] {
  const now = opts.now ?? (() => new Date())
  const recall = createRecallTool({
    db: opts.db,
    now,
    onHits: (ids) => {
      for (const id of ids) opts.state.recallIds.add(id)
    },
  })
  const search = createSearchContextTool({ index: opts.index, defaultLimit: COMPACTION_SEARCH_LIMIT, archives: false })
  return [
    recall,
    search,
    keepTool(opts),
    mergeTool(opts),
    supersedeTool(opts),
    retireTool(opts),
    edgeTool(opts),
    promoteTool(opts),
  ]
}

function keepTool(opts: CompactionToolsOptions): ToolSpec {
  return {
    name: COMPACTION_KEEP_TOOL,
    description:
      "Keep memories as they are: raw becomes live, so they stay out of later batches. " +
      "Only this batch's unprocessed ids qualify. Use it when a memory is already right as written.",
    parameters: schema({ ids: idsSchema }, ["ids"]),
    async execute(args): Promise<ToolResult> {
      const context = contextOf(opts)
      const parsed = parseCompactionOp("keep", args)
      if ("error" in parsed) return rejectTool(context, "keep", idsOf(args.ids), parsed.error, { code: REJECT_OTHER })
      const pending = new Set(pendingBatchIds(context.db, context.state.batch))
      const outside = parsed.ids.filter((id) => !pending.has(id))
      if (outside.length > 0) {
        const reason = `not unprocessed raw of this batch: ${outside.join(", ")}`
        return rejectTool(context, "keep", parsed.ids, reason, { code: REJECT_VISIBILITY })
      }
      const issues = visibleIssues(context, parsed.ids)
      if (issues.length > 0) return rejectIssues(context, "keep", parsed.ids, issues)
      return applyTool(context, parsed)
    },
  }
}

function mergeTool(opts: CompactionToolsOptions): ToolSpec {
  return {
    name: COMPACTION_MERGE_TOOL,
    description:
      "Fold two or more memories into one: every member becomes merged and the survivor (into) or a new row carries the text. " +
      "The merged text must keep every number, every path and every command line the members hold.",
    parameters: schema(
      {
        ids: idsSchema,
        into: { type: "string", description: "Optional id of the member that survives; omit to create a new row." },
        text: { type: "string", description: `The merged text, at most ${MAX_MEMORY_TEXT} characters.` },
        tags: tagsSchema,
        importance: importanceSchema,
      },
      ["ids", "text"],
    ),
    async execute(args): Promise<ToolResult> {
      const context = contextOf(opts)
      const parsed = parseCompactionOp("merge", args)
      if ("error" in parsed) return rejectTool(context, "merge", idsOf(args.ids), parsed.error, { code: REJECT_OTHER })
      const issues = mergeIssues(context, parsed)
      if (issues.length > 0) return rejectIssues(context, "merge", opTargets(parsed), issues)
      return applyTool(context, parsed)
    },
  }
}

function supersedeTool(opts: CompactionToolsOptions): ToolSpec {
  return {
    name: COMPACTION_SUPERSEDE_TOOL,
    description:
      "Replace old memories with one new memory: the olds become superseded and point at the new row. " +
      "Evidence must name the olds. The new text replaces them, so it may carry different numbers and paths.",
    parameters: schema(
      {
        olds: idsSchema,
        kind: { type: "string", enum: [...MEMORY_KINDS], description: "Kind of the superseding memory." },
        text: { type: "string", description: `The new text, at most ${MAX_MEMORY_TEXT} characters.` },
        tags: tagsSchema,
        importance: importanceSchema,
        evidence: evidenceSchema,
      },
      ["olds", "text", "kind", "evidence"],
    ),
    async execute(args): Promise<ToolResult> {
      const context = contextOf(opts)
      const parsed = parseCompactionOp("supersede", args)
      if ("error" in parsed) return rejectTool(context, "supersede", idsOf(args.olds), parsed.error, { code: REJECT_OTHER })
      const issues = supersedeIssues(context, parsed)
      if (issues.length > 0) return rejectIssues(context, "supersede", parsed.olds, issues)
      return applyTool(context, parsed)
    },
  }
}

function retireTool(opts: CompactionToolsOptions): ToolSpec {
  return {
    name: COMPACTION_RETIRE_TOOL,
    description:
      "Retire memories that should stop shaping future work. Lossy: evidence must name the memories this rests on. " +
      "Pinned, high-importance and keeper rows are retired the same way, with their protection recorded in the reason; " +
      "decisions are never retired. Nothing is deleted: the row stays as a tombstone and a rollback restores it.",
    parameters: schema(
      {
        ids: idsSchema,
        evidence: evidenceSchema,
        note: { type: "string", description: "Optional note kept with the retire reason." },
      },
      ["ids", "evidence"],
    ),
    async execute(args): Promise<ToolResult> {
      const context = contextOf(opts)
      const parsed = parseCompactionOp("retire", args)
      if ("error" in parsed) return rejectTool(context, "retire", idsOf(args.ids), parsed.error, { code: REJECT_OTHER })
      const blocking = visibleIssues(context, parsed.ids)
      blocking.push(...evidenceIssues(context.db, parsed.evidence, undefined))
      if (blocking.length > 0) return rejectIssues(context, "retire", parsed.ids, blocking)
      const protectedRows: Array<{ id: string; reason: string }> = []
      for (const id of parsed.ids) {
        const row = getMemory(context.db, id)
        if (row === undefined) continue
        const why = protectionReason(context.db, row)
        if (why !== undefined && why !== "kind decision") protectedRows.push({ id, reason: why })
      }
      const protectionNote =
        protectedRows.length === 0
          ? undefined
          : `protected but retired anyway (a tombstone, not a delete): ${protectedRows
              .map((entry) => `${entry.id} is ${entry.reason}`)
              .join("; ")}`
      const note = [parsed.note, protectionNote]
        .filter((part): part is string => part !== undefined && part.trim() !== "")
        .join(" — ")
      const request = { ...parsed, ...(note === "" ? {} : { note }) }
      return applyTool(context, request, protectedRows.length === 0 ? {} : { protected: protectedRows })
    },
  }
}

function edgeTool(opts: CompactionToolsOptions): ToolSpec {
  return {
    name: COMPACTION_EDGE_TOOL,
    description:
      "Link two memories: refines, contradicts, supports, derives or related. " +
      "Both ends must be in this batch, recalled this round, or created by this run.",
    parameters: schema(
      {
        from: { type: "string", description: "Source memory id." },
        to: { type: "string", description: "Target memory id." },
        kind: { type: "string", enum: [...MEMORY_EDGE_KINDS], description: "Edge kind." },
      },
      ["from", "to", "kind"],
    ),
    async execute(args): Promise<ToolResult> {
      const context = contextOf(opts)
      const parsed = parseCompactionOp("edge", args)
      if ("error" in parsed) {
        return rejectTool(context, "edge", [textOf(args.from), textOf(args.to)], parsed.error, { code: REJECT_OTHER })
      }
      const issues = visibleIssues(context, [parsed.from, parsed.to])
      if (issues.length > 0) return rejectIssues(context, "edge", [parsed.from, parsed.to], issues)
      return applyTool(context, parsed)
    },
  }
}

function promoteTool(opts: CompactionToolsOptions): ToolSpec {
  return {
    name: COMPACTION_PROMOTE_TOOL,
    description:
      "Promote something into the long-term context. target=profile writes it straight into profile.md, which is capped " +
      `at ${PROFILE_MAX_BYTES} bytes: appending to an over-budget profile is refused, while a shrinking replace may cut ` +
      `as deep as it likes as long as it sheds at least ${PROFILE_SHRINK_GUARD_MIN_BYTES} bytes (or 1% of the file) in ` +
      "one go. target=agents_md writes straight into AGENTS.md: the text is merged under its `## ` heading, the receipt " +
      `carries the diff, and ${agentsMdBudget()} characters is the injection ceiling (an over-budget promote is refused).`,
    parameters: schema(
      {
        target: { type: "string", enum: [...COMPACTION_PROMOTE_TARGETS], description: "profile or agents_md." },
        section: {
          type: "string",
          description:
            `Profile section for target=profile, one of ${PROFILE_SECTIONS.join(" / ")}; ` +
            "the four-value restriction applies only to target=profile. For target=agents_md this is a free-form AGENTS.md heading.",
        },
        mode: {
          type: "string",
          enum: ["append", "replace"],
          description: "profile only: append to the section, or replace the whole section with this text.",
        },
        text: {
          type: "string",
          description: `The text to promote, at most ${PROFILE_PATCH_MAX_CHARS} characters for profile, ${MAX_MEMORY_TEXT} for agents_md.`,
        },
        evidence: evidenceSchema,
      },
      ["target", "text"],
    ),
    async execute(args): Promise<ToolResult> {
      const context = contextOf(opts)
      const parsed = parseCompactionOp("promote", args)
      if ("error" in parsed) return rejectTool(context, "promote", [], parsed.error, { code: REJECT_OTHER })
      const blocking = visibleIssues(context, parsed.evidence)
      const missing = missingMemoryIds(context.db, parsed.evidence)
      if (missing.length > 0) blocking.push(problem(REJECT_INVENTED, `evidence does not exist: ${missing.join(", ")}`))
      if (blocking.length > 0) return rejectIssues(context, "promote", parsed.evidence, blocking)
      if (parsed.target === "agents_md") return writeToAgentsMd(context, opts, parsed)
      return writeToProfile(context, opts, parsed)
    },
  }
}

function writeToAgentsMd(
  context: ToolContext,
  opts: CompactionToolsOptions,
  request: Extract<CompactionOpRequest, { op: "promote" }>,
): ToolResult {
  const home = opts.home
  if (home === undefined) {
    return rejectTool(context, "promote", [], "promoting into AGENTS.md needs an agent home", { code: REJECT_OTHER })
  }
  if (request.evidence.length === 0) {
    return rejectTool(context, "promote", [], "promoting into AGENTS.md needs evidence ids", { code: REJECT_EVIDENCE })
  }
  const outcome = promoteToAgentsMd({
    agentHome: home,
    ...(request.section === undefined ? {} : { section: request.section }),
    text: request.text,
    now: context.now,
    ...(opts.stagingId === undefined ? {} : { stagingId: opts.stagingId }),
  })
  if (!outcome.ok) return rejectTool(context, "promote", [], outcome.reason, { code: REJECT_OTHER })
  const receipt = {
    agentsMd: { path: outcome.path, chars: outcome.chars, budget: agentsMdBudget(), overBudget: outcome.overBudget },
  }
  if (outcome.unchanged) return ledgerResult({ applied: [], rejected: [] }, { ...receipt, unchanged: true })
  const audited = auditMemoryOp(context.db, {
    id: newCompactionOpId(context.now),
    runId: context.state.runId,
    at: context.now.toISOString(),
    op: "promote",
    actor: COMPACTION_ACTOR,
    targets: [],
    before: [outcome.before],
    after: [outcome.after],
    accepted: true,
  })
  if (!audited) {
    return rejectTool(context, "promote", [], putAgentsMdBack(context, home, outcome.before), { code: REJECT_OTHER })
  }
  noteCompactionAccept(context.state)
  return ledgerResult(
    { applied: [{ op: "promote", ids: request.evidence }], rejected: [] },
    { ...receipt, diff: outcome.diff },
  )
}

function putAgentsMdBack(context: ToolContext, home: string, before: AgentsMdOpSnapshot): string {
  try {
    restoreAgentsMdSnapshot(home, before, context.now)
  } catch (error) {
    return (
      "AGENTS.md was written but the promotion could not be recorded in memory_ops, and putting AGENTS.md back failed " +
      `too: ${errorMessage(error)}`
    )
  }
  return "AGENTS.md was put back as it was: the promotion could not be recorded in memory_ops, so nothing changed"
}

function writeToProfile(
  context: ToolContext,
  opts: CompactionToolsOptions,
  request: Extract<CompactionOpRequest, { op: "promote" }>,
): ToolResult {
  const home = opts.home
  if (home === undefined) {
    return rejectTool(context, "promote", [], "promoting into the profile needs an agent home", { code: REJECT_OTHER })
  }
  if (request.evidence.length === 0) {
    return rejectTool(context, "promote", [], "promoting into the profile needs evidence ids", { code: REJECT_EVIDENCE })
  }
  const outcome = promoteToProfile({
    agentHome: home,
    ...(request.section === undefined ? {} : { section: request.section }),
    ...(request.mode === undefined ? {} : { mode: request.mode }),
    text: request.text,
    now: context.now,
    ...(opts.stagingId === undefined ? {} : { stagingId: opts.stagingId }),
  })
  if (!outcome.ok) return rejectTool(context, "promote", [], outcome.reason, { code: REJECT_OTHER })
  const receipt = {
    profile: { path: outcome.path, bytes: outcome.bytes, budget: PROFILE_MAX_BYTES, overBudget: outcome.overBudget },
  }
  if (outcome.unchanged) return ledgerResult({ applied: [], rejected: [] }, { ...receipt, unchanged: true })
  const audited = auditMemoryOp(context.db, {
    id: newCompactionOpId(context.now),
    runId: context.state.runId,
    at: context.now.toISOString(),
    op: "promote",
    actor: COMPACTION_ACTOR,
    targets: [],
    before: [outcome.before],
    after: [outcome.after],
    accepted: true,
  })
  if (!audited) {
    return rejectTool(context, "promote", [], putProfileBack(context, home, outcome.before), { code: REJECT_OTHER })
  }
  noteCompactionAccept(context.state)
  return ledgerResult({ applied: [{ op: "promote", ids: request.evidence }], rejected: [] }, { ...receipt, diff: outcome.diff })
}

function putProfileBack(context: ToolContext, home: string, before: ProfileOpSnapshot): string {
  try {
    restoreProfileSnapshot(home, before, context.now)
  } catch (error) {
    return (
      "profile.md was written but the promotion could not be recorded in memory_ops, and putting profile.md back failed " +
      `too: ${errorMessage(error)}`
    )
  }
  return "profile.md was put back as it was: the promotion could not be recorded in memory_ops, so nothing changed"
}

function mergeIssues(context: ToolContext, request: Extract<CompactionOpRequest, { op: "merge" }>): CodedProblem[] {
  const problems = visibleIssues(context, request.ids)
  if (new Set(request.ids).size < 2) problems.push(problem(REJECT_OTHER, "merge needs at least two members"))
  const sources = request.ids.map((id) => ({ id, text: getMemory(context.db, id)?.text ?? "" }))
  if (request.into !== undefined && !request.ids.includes(request.into)) {
    problems.push(...visibleIssues(context, [request.into]))
    sources.push({ id: request.into, text: getMemory(context.db, request.into)?.text ?? "" })
  }
  const anchor = anchorReason(anchorLosses(sources, request.text))
  if (anchor !== undefined) problems.push(problem(REJECT_ANCHORS, anchor))
  return problems
}

function supersedeIssues(context: ToolContext, request: Extract<CompactionOpRequest, { op: "supersede" }>): CodedProblem[] {
  const problems = visibleIssues(context, request.olds)
  problems.push(...evidenceIssues(context.db, request.evidence, request.olds))
  return problems
}

function visibleIssues(context: ToolContext, ids: readonly string[]): CodedProblem[] {
  return visibilityIssues(context.db, compactionScopeOf(context.state), ids)
}

function rejectIssues(context: ToolContext, op: string, ids: readonly string[], issues: readonly CodedProblem[]): ToolResult {
  const reason = issues.map((entry) => entry.text).join("; ")
  return rejectTool(context, op, ids, reason, { code: issueCode(issues) })
}

function contextOf(opts: CompactionToolsOptions): ToolContext {
  return { db: opts.db, state: opts.state, now: opts.now === undefined ? new Date() : opts.now() }
}

function opContext(context: ToolContext): { actor: string; runId: string; now: Date } {
  return { actor: COMPACTION_ACTOR, runId: context.state.runId, now: context.now }
}

function applyTool(context: ToolContext, request: CompactionOpRequest, note: Partial<PromotionNote> = {}): ToolResult {
  const outcome = applyCompactionOp(context.db, request, opContext(context))
  if (!outcome.ok) {
    return rejectTool(context, request.op, outcome.targets, outcome.reason, { code: outcome.code, audited: true })
  }
  noteCompactionAccept(context.state, outcome.createdId)
  const applied: AppliedOp = {
    op: request.op,
    ids: outcome.targets,
    ...(outcome.createdId === undefined ? {} : { createdId: outcome.createdId }),
  }
  return ledgerResult({ applied: [applied], rejected: [] }, note)
}

interface RejectOptions {
  code?: MemoryOpRejectCode
  audited?: boolean
}

function rejectTool(
  context: ToolContext,
  op: string,
  ids: readonly string[],
  reason: string,
  options: RejectOptions = {},
): ToolResult {
  const missing = missingMemoryIds(context.db, ids)
  const code: MemoryOpRejectCode = missing.length > 0 ? REJECT_INVENTED : options.code ?? REJECT_OTHER
  if (options.audited !== true) {
    auditRejectedOp(context.db, {
      runId: context.state.runId,
      actor: COMPACTION_ACTOR,
      now: context.now,
      op,
      targets: ids,
      reason,
      code,
    })
  }
  noteCompactionReject(context.state, op, ids, reason, missing.length)
  return ledgerResult({ applied: [], rejected: [{ op, ids: [...ids], reason }] })
}

function ledgerResult(ledger: Ledger, extra?: PromotionNote): ToolResult {
  const output = {
    ok: ledger.rejected.length === 0,
    applied: ledger.applied,
    rejected: ledger.rejected,
    ...extra,
  }
  return { ok: ledger.rejected.length === 0, output: JSON.stringify(output) }
}

function idsOf(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : []
  return raw.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim())
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}
