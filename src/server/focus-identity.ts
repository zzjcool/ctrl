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
