import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { AGENT_ACTOR, ROLLBACK_OP, rollbackCompactionOps } from "./compaction-rollback.ts"
import { renderRollback, replayGuardReason, type RollbackMark } from "./domain-rollback.ts"
import { isRecord } from "./events.ts"
import { asString, parseStringList } from "./values.ts"
import {
  listRollbackMemoryOpRows,
  type MemoryDb,
} from "./store-compaction.ts"

const MEMORY_ROLLBACK_TOOL = "memory_rollback"

interface MemoryRollbackOptions {
  db?: MemoryDb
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
        const got = runId === undefined && opId === undefined ? "neither" : "both"
        return {
          ok: false,
          output:
            `memory_rollback takes exactly one of runId or opId (got ${got}); ` +
            "请只传其中一个：runId 回滚整次压缩，opId 只回滚单步（示例 {opId:\"memop-...\"}）",
        }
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

function replayGuard(db: MemoryDb, ref: { runId?: string; opId?: string }): string | undefined {
  const marks: RollbackMark[] = []
  for (const raw of listRollbackMemoryOpRows(db, ROLLBACK_OP)) {
    if (!isRecord(raw)) continue
    const runId = asString(raw.run_id)
    marks.push({
      at: asString(raw.at) ?? "",
      ...(runId === undefined ? {} : { runId }),
      targets: parseStringList(asString(raw.targets)),
    })
  }
  return replayGuardReason(ref, marks)
}

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text === "" ? undefined : text
}
