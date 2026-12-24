import type { DatabaseSync } from "node:sqlite"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { getProposal } from "../memory/proposals.ts"
import { errorMessage } from "../shared/strings.ts"

const PROPOSAL_ACTION_TOOL = "proposal_action"

const PROPOSAL_ACTIONS = ["apply", "discard", "reverify"] as const

type ProposalAction = (typeof PROPOSAL_ACTIONS)[number]

interface ProposalActionGate {
  apply(id: string): Promise<{ id: string; status: string }>
  discard(id: string): Promise<{ id: string; status: string }>
  reverify(id: string): Promise<{ id: string; status: string }>
  scheduleRestart(): void
}

interface ProposalActionOptions {
  db: DatabaseSync | undefined
  gate?: ProposalActionGate
  onDone?: (event: { id: string; action: ProposalAction; ok: boolean; message: string }) => void
}

const inFlight = new Map<string, ProposalAction>()

const lastFailure = new Map<string, string>()

const PROPOSAL_ACTION_DESCRIPTION =
  "Move one self-edit proposal along without holding the turn; requires `id` and `action`: `apply` merges the branch and restarts ctrl, " +
  "`discard` throws the branch away, and `reverify` runs the four verification slots again in a fresh worktree. " +
  "`apply` and `reverify` are accepted at once and finish in the background — the diff, the checks and the merge cost " +
  "far more than a turn may hold, so this answers `已受理` and the completion wakes you. Their result lands on the " +
  "proposal panel and, for `apply`, in the message that follows the restart. `discard` finishes before it answers. " +
  "Asking twice for the same proposal while it is in flight answers that it is already running instead of starting a " +
  "second merge. A proposal that does not exist is refused before anything is queued."

const PROPOSAL_ACTION_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string", description: "Id of the proposal to act on, as the panel or self_edit reported it." },
    action: {
      type: "string",
      enum: [...PROPOSAL_ACTIONS],
      description: "apply merges and restarts; discard drops the branch; reverify re-runs the checks without merging.",
    },
  },
  required: ["id", "action"],
  additionalProperties: false,
}

export function createProposalActionTool(opts: ProposalActionOptions): ToolSpec {
  return {
    name: PROPOSAL_ACTION_TOOL,
    description: PROPOSAL_ACTION_DESCRIPTION,
    parameters: PROPOSAL_ACTION_PARAMETERS,
    async execute(args): Promise<ToolResult> {
      const db = opts.db
      const gate = opts.gate
      if (db === undefined || gate === undefined) {
        return { ok: true, output: "proposal_action is unavailable: proposals are not wired in this process" }
      }
      const id = typeof args.id === "string" ? args.id.trim() : ""
      if (id === "") return { ok: true, output: "proposal_action requires an id（proposal id 非空字符串，示例 prop-...）" }
      const action = actionArg(args.action)
      if (action === undefined) {
        return { ok: true, output: `proposal_action failed: unknown action "${String(args.action)}": use one of ${PROPOSAL_ACTIONS.join(", ")}` }
      }
      const proposal = getProposal(db, id)
      if (proposal === undefined) return { ok: true, output: `proposal_action failed: no proposal ${id}` }
      const running = inFlight.get(id)
      if (running !== undefined) return { ok: true, output: `提案 ${id} 的 ${running} 已经在跑，完成后会通知你` }
      const stale = lastFailure.get(id)
      if (action === "discard") return await discardOne(gate, id, stale)
      enqueue(gate, opts, id, action)
      const note = stale === undefined ? "" : `\n上一次失败：${stale}`
      return { ok: true, output: `已受理：提案 ${id} 的 ${action} 已排队在后台执行，完成后会通知你${note}` }
    },
  }
}

async function discardOne(gate: ProposalActionGate, id: string, stale: string | undefined): Promise<ToolResult> {
  lastFailure.delete(id)
  try {
    const proposal = await gate.discard(id)
    return { ok: true, output: `已丢弃提案 ${proposal.id}（status ${proposal.status}）` }
  } catch (error) {
    return { ok: true, output: `proposal_action failed: ${errorMessage(error)}${stale === undefined ? "" : `（上一次失败：${stale}）`}` }
  }
}

function enqueue(gate: ProposalActionGate, opts: ProposalActionOptions, id: string, action: ProposalAction): void {
  inFlight.set(id, action)
  const run = action === "apply" ? gate.apply(id) : gate.reverify(id)
  void run
    .then((proposal) => {
      if (action === "apply") gate.scheduleRestart()
      lastFailure.delete(id)
      finish(opts, id, action, true, `${proposal.id}: ${proposal.status}`)
    })
    .catch((error: unknown) => {
      const message = errorMessage(error)
      lastFailure.set(id, `${action}: ${message}`)
      process.stderr.write(`ctrl: proposal_action ${action} ${id} failed: ${message}\n`)
      finish(opts, id, action, false, message)
    })
}

function finish(
  opts: ProposalActionOptions,
  id: string,
  action: ProposalAction,
  ok: boolean,
  message: string,
): void {
  inFlight.delete(id)
  try {
    opts.onDone?.({ id, action, ok, message })
  } catch (error) {
    process.stderr.write(`ctrl: proposal_action completion hook failed: ${errorMessage(error)}\n`)
  }
}

function actionArg(value: unknown): ProposalAction | undefined {
  return value === "apply" || value === "discard" || value === "reverify" ? value : undefined
}
