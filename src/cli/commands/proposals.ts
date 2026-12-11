import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, flatLine, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const PROPOSALS_PATH = `${API_ROOT}/proposals`

export const PROPOSAL_TASK_CHARS = 100

export interface CliProposal {
  id?: string
  branch?: string
  base?: string
  task?: string
  summary?: string
  diffstat?: string
  status?: string
  reason?: string
  createdAt?: string
  endedAt?: string
}

export interface CliProposalsPayload {
  proposals?: CliProposal[]
  etag?: string
}

export interface CliProposalDetail {
  proposal?: CliProposal
  diff?: string
}

export interface CliProposalApply {
  applied?: boolean
  restarting?: boolean
}

export interface CliProposalDiscard {
  discarded?: boolean
  proposal?: CliProposal
}

export interface ProposalTargetOptions extends ClientOptions {
  id: string
}

export function proposalPath(id: string): string {
  return `${PROPOSALS_PATH}/${encodeURIComponent(id)}`
}

export function proposalActionPath(id: string, action: string): string {
  return `${proposalPath(id)}/${action}`
}

export async function runProposalsListCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const payload = await apiRequest<CliProposalsPayload>(PROPOSALS_PATH, requestOf(options))
    out(options.json ? JSON.stringify(payload, null, 2) : formatProposals(payload))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runProposalsShowCommand(options: ProposalTargetOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const detail = await apiRequest<CliProposalDetail>(proposalPath(options.id), requestOf(options))
    out(options.json ? JSON.stringify(detail, null, 2) : formatProposalDetail(detail, options.id))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runProposalsApplyCommand(options: ProposalTargetOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliProposalApply>(proposalActionPath(options.id, "apply"), {
      ...requestOf(options),
      method: "POST",
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatProposalApply(reply, options.id))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runProposalsDiscardCommand(options: ProposalTargetOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliProposalDiscard>(proposalActionPath(options.id, "discard"), {
      ...requestOf(options),
      method: "POST",
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatProposalDiscard(reply, options.id))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatProposals(payload: CliProposalsPayload): string {
  const proposals = payload.proposals ?? []
  if (proposals.length === 0) return "no proposals"
  const statusWidth = Math.max(...proposals.map((proposal) => (proposal.status ?? "unknown").length))
  return proposals
    .map((proposal) => {
      const diffstat = (proposal.diffstat ?? "").trim()
      const tail = diffstat === "" ? "" : `  ${flatLine(diffstat, 40)}`
      return (
        `${proposal.id ?? "?"}  ${(proposal.status ?? "unknown").padEnd(statusWidth)}  ` +
        `${flatLine(proposal.task ?? "", PROPOSAL_TASK_CHARS)}${tail}`
      )
    })
    .join("\n")
}

export function formatProposalDetail(detail: CliProposalDetail, id: string): string {
  const proposal = detail.proposal ?? {}
  const lines = [`${proposal.id ?? id} — ${proposal.status ?? "unknown"}`]
  lines.push(`  task: ${flatLine(proposal.task ?? "", PROPOSAL_TASK_CHARS)}`)
  if (proposal.branch !== undefined || proposal.base !== undefined) {
    lines.push(`  branch: ${proposal.branch ?? "-"}  base: ${proposal.base ?? "-"}`)
  }
  if (proposal.diffstat !== undefined && proposal.diffstat.trim() !== "") lines.push(`  diffstat: ${proposal.diffstat.trim()}`)
  lines.push(`  created: ${proposal.createdAt ?? "-"}   ended: ${proposal.endedAt === undefined || proposal.endedAt === "" ? "-" : proposal.endedAt}`)
  if (proposal.reason !== undefined && proposal.reason !== "") lines.push(`  reason: ${flatLine(proposal.reason, PROPOSAL_TASK_CHARS)}`)
  if (proposal.summary !== undefined && proposal.summary.trim() !== "") lines.push(`  summary: ${flatLine(proposal.summary, PROPOSAL_TASK_CHARS)}`)
  const diff = detail.diff ?? ""
  if (diff !== "") lines.push("", diff)
  return lines.join("\n")
}

export function formatProposalApply(reply: CliProposalApply, id: string): string {
  if (reply.applied !== true) return `apply of ${id} reported nothing`
  return `applied ${id}${reply.restarting === true ? " — ctrl is restarting" : ""}`
}

export function formatProposalDiscard(reply: CliProposalDiscard, id: string): string {
  const status = reply.proposal?.status
  if (reply.discarded !== true) return `discard of ${id} reported nothing`
  return `discarded ${reply.proposal?.id ?? id}${status === undefined ? "" : ` (${status})`}`
}
