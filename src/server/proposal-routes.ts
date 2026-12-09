import type { IncomingMessage, ServerResponse } from "node:http"
import { errorMessage } from "../memory/events.ts"
import { GateError } from "../selfedit/gate.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { syncFocusOnApplied, syncFocusOnClosed } from "../memory/proposal-focus.ts"
import { slimProposalTests } from "../memory/proposals.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { notifyScheduler } from "./scheduler-hook.ts"

export function isProposalPath(_pathname: string, segments: string[]): boolean {
  return segments[1] === "proposals"
}

export async function handleProposalRoutes(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  segments: string[],
  request?: IncomingMessage,
): Promise<void> {
  const id = segments[2]
  const action = segments[3]
  if (segments[4] !== undefined) {
    notFound(response)
    return
  }

  if (id === "timeline") {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return
    }
    const timeline = await guard(() => ctx.selfEdit.timeline())
    sendJson(response, 200, timeline)
    return
  }

  if (id === "rollback") {
    if (method !== "POST") {
      methodNotAllowed(response, method)
      return
    }
    if (request === undefined) throw new HttpError(400, "rollback needs a JSON body")
    const body = await readJson(request)
    if (typeof body.sha !== "string") throw new HttpError(400, "sha must be a string")
    const result = await guard(() => ctx.selfEdit.rollbackToCheckpoint(body.sha as string))
    notifyScheduler(ctx, "proposal")
    ctx.eventBus?.publish("proposal.update", { id: "rollback", status: "applied" })
    sendJson(response, 200, { rolledBack: true, sha: result.sha, reverted: result.reverted, restarting: true })
    return
  }

  if (id === undefined) {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return
    }
    sendJson(response, 200, { proposals: ctx.selfEdit.list().map((proposal) => ({ ...proposal, tests: slimProposalTests(proposal.tests) })) })
    return
  }

  if (action === undefined) {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return
    }
    const detail = await guard(() => ctx.selfEdit.detail(id))
    sendJson(response, 200, { proposal: detail.proposal, diff: detail.diff })
    return
  }

  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }

  if (action === "apply") {
    const proposal = await guard(() => ctx.selfEdit.apply(id))
    try {
      syncFocusOnApplied(ctx.memory.handle(), proposal.id, proposal.mergedCommit)
    } catch (error) {
      console.error(`could not sync focus for applied proposal ${proposal.id}: ${errorMessage(error)}`)
    }
    notifyScheduler(ctx, "proposal")
    ctx.eventBus?.publish("proposal.update", { id: proposal.id, status: proposal.status })
    sendJson(response, 200, { applied: true, restarting: true })
    ctx.selfEdit.scheduleRestart()
    return
  }

  if (action === "reverify") {
    const proposal = await guard(() => ctx.selfEdit.reverify(id))
    notifyScheduler(ctx, "proposal")
    ctx.eventBus?.publish("proposal.update", { id: proposal.id, status: proposal.status })
    sendJson(response, 200, { proposal })
    return
  }

  if (action === "discard") {
    const proposal = await guard(() => ctx.selfEdit.discard(id))
    try {
      syncFocusOnClosed(ctx.memory.handle(), proposal.id, "discarded", "")
    } catch (error) {
      console.error(`could not sync focus for discarded proposal ${proposal.id}: ${errorMessage(error)}`)
    }
    notifyScheduler(ctx, "proposal")
    ctx.eventBus?.publish("proposal.update", { id: proposal.id, status: proposal.status })
    sendJson(response, 200, { discarded: true, proposal })
    return
  }

  notFound(response)
}

async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof GateError) throw new HttpError(error.status, error.message)
    throw error
  }
}
