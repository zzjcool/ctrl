import type { IncomingMessage } from "node:http"
import { isSender } from "../focus/service-helpers.ts"
import type { FocusMessageSender } from "../ports/focus-actor.ts"
import { bearerToken } from "./auth.ts"
import type { RequestCredential } from "./auth.ts"
import { HttpError } from "./http.ts"
import type { AppContext } from "./route-shared.ts"

export function requestCredential(request: IncomingMessage, ctx: AppContext): RequestCredential {
  if (ctx.auth !== undefined) return ctx.auth.credentialOf(request)
  if (request.headers === undefined) return "anonymous"
  return bearerToken(request) === undefined ? "anonymous" : "bearer"
}

export function focusMessageSenderOf(
  request: IncomingMessage,
  ctx: AppContext,
  requested: unknown,
): FocusMessageSender {
  if (requested !== undefined && requested !== null && !isSender(requested)) {
    throw new HttpError(400, "sender must be one of main, human, system, subagent")
  }
  const asked = requested === undefined || requested === null ? undefined : (requested as FocusMessageSender)
  if (requestCredential(request, ctx) === "bearer") {
    if (asked === "human") {
      throw new HttpError(403, "a machine credential cannot send as human; use main or system")
    }
    if (asked === "subagent") {
      throw new HttpError(403, "a machine credential can send only as main or system")
    }
    return asked ?? "main"
  }
  return asked ?? "human"
}

export function actorRoleOf(sender: FocusMessageSender): "human" | "system" {
  return sender === "human" ? "human" : "system"
}

export const ACK_AGENT_REFUSED = "acknowledging a delivery is the user's own action; an agent credential cannot acknowledge for them"

export const ACK_HUMAN_ONLY = "acknowledging a delivery needs the user's browser session"

export function requireHumanAck(request: IncomingMessage, ctx: AppContext): void {
  if (request.headers !== undefined && bearerToken(request) !== undefined) {
    throw new HttpError(403, ACK_AGENT_REFUSED)
  }
  if (ctx.auth === undefined) {
    throw new HttpError(403, ACK_HUMAN_ONLY)
  }
  const credential = ctx.auth.credentialOf(request)
  if (credential === "bearer") {
    throw new HttpError(403, ACK_AGENT_REFUSED)
  }
  if (credential === "session") return
  if (credential === "anonymous" && !ctx.auth.required) return
  throw new HttpError(403, ACK_HUMAN_ONLY)
}
