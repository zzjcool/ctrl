import type { DatabaseSync } from "node:sqlite"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { AGENT_ACTOR, ROLLBACK_OP, rollbackCompactionOps } from "./compaction-rollback.ts"
import type { RollbackSummary } from "./compaction-rollback.ts"
import { isRecord } from "./events.ts"
import { asString, parseStringList } from "./values.ts"

export const MEMORY_ROLLBACK_TOOL = "memory_rollback"

interface MemoryRollbackOptions {
  db?: DatabaseSync
  agentHome?: string
  now?: () => Date
}

export function createMemoryRollbackTool(opts: MemoryRollbackOptions): ToolSpec {
  return {
    name: MEMORY_ROLLBACK_TOOL,
    description:
      "Undo what one compaction pass did to your memory library: replay every op it accepted in reverse, drop the rows " +
      "it created, rebuild their search index and record the rollback itself as an op. Give a runId to undo a whole " +
      "pass, or an opId from recall's ops: line to undo one step. Reach for it when a merge, a supersede or a retire " +
      "lost something you can still name. An op already rolled back is refused instead of applied twice, and a row whose " +
      "text now lives in another active row is restored as merged into it rather than overwriting that row. A profile " +
      "promotion is undone only while profile.md still holds exactly the version that op wrote.",
    parameters: {
      type: "object",
      properties: {
        runId: { type: "string", description: "The compaction run id, as printed by ctrl compaction or a run summary." },
        opId: { type: "string", description: "One memory op id, as shown by recall read under ops:." },
      },
      required: [],
      additionalProperties: false,
    } as JsonSchema,
    async execute(args): Promise<ToolResult> {
      const db = opts.db
      if (db === undefined) return { ok: false, output: "memory unavailable" }
      const runId = trimmed(args.runId)
      const opId = trimmed(args.opId)
      if ((runId === undefined) === (opId === undefined)) {
        return { ok: false, output: "memory_rollback takes exactly one of runId or opId" }
      }
      const summary = rollbackCompactionOps(db, {
        actor: AGENT_ACTOR,
        ...(runId === undefined ? {} : { runId }),
        ...(opId === undefined ? {} : { opId }),
        ...(opts.agentHome === undefined ? {} : { agentHome: opts.agentHome }),
        ...(opts.now === undefined ? {} : { now: opts.now() }),
      })
      const again = summary.replayed === 0 ? replayGuard(db, { runId, opId }) : undefined
      return { ok: summary.ok, output: renderRollback(summary, again) }
    },
  }
}

function renderRollback(summary: RollbackSummary, guard?: string): string {
  if (summary.replayed === 0) {
    const reason = guard ?? summary.reason ?? "the rollback replayed nothing"
    return [reason, ...conflictLines(summary), ...missingLines(summary), ...keptLines(summary)].join("\n")
  }
  const lines = [
    `rolled back ${summary.replayed} op(s): restored ${summary.restored.length}, deleted ${summary.deleted.length}, ` +
      `edges removed ${summary.edgesRemoved}, proposals reopened ${summary.proposalsReset.length}, ` +
      `profile rewritten ${summary.profiles.length + summary.profilesRemoved.length}`,
  ]
  if (summary.deleted.length > 0) lines.push(`deleted: ${summary.deleted.join(", ")}`)
  if (summary.restored.length > 0) lines.push(`restored: ${summary.restored.join(", ")}`)
  if (summary.profiles.length > 0) lines.push(`profile.md restored: ${summary.profiles.join(", ")}`)
  if (summary.profilesRemoved.length > 0) {
    lines.push(`profile.md removed (those promotions created it): ${summary.profilesRemoved.join(", ")}`)
  }
  if (summary.proposalsReset.length > 0) lines.push(`reopened proposals: ${summary.proposalsReset.join(", ")}`)
  lines.push(...conflictLines(summary), ...missingLines(summary), ...keptLines(summary))
  if (summary.reason !== undefined) lines.push(`note: ${summary.reason}`)
  return lines.join("\n")
}

function replayGuard(db: DatabaseSync, ref: { runId?: string; opId?: string }): string | undefined {
  const rows = db.prepare("SELECT run_id, targets, at FROM memory_ops WHERE op = ? AND accepted = 1 ORDER BY rowid DESC").all(ROLLBACK_OP)
  for (const raw of rows) {
    if (!isRecord(raw)) continue
    const at = asString(raw.at) ?? "an unrecorded time"
    if (ref.runId !== undefined && asString(raw.run_id) === ref.runId) {
      return `run ${ref.runId} was already rolled back at ${at}; replaying it twice would undo the later work`
    }
    if (ref.opId !== undefined && parseStringList(asString(raw.targets)).includes(ref.opId)) {
      return `op ${ref.opId} was already rolled back at ${at}; replaying it twice would undo the later work`
    }
  }
  return undefined
}

function conflictLines(summary: RollbackSummary): string[] {
  return summary.conflicts.map((conflict) => `conflict: ${conflict.reason}`)
}

function keptLines(summary: RollbackSummary): string[] {
  return summary.kept.map((id) => `kept: ${id} was approved by a human, so it stays as it is`)
}

function missingLines(summary: RollbackSummary): string[] {
  return summary.missing.map((id) => `missing: ${id} is gone, so there was nothing to restore`)
}

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text === "" ? undefined : text
}
