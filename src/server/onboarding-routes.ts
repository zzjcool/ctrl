import type { IncomingMessage, ServerResponse } from "node:http"
import { readJson, sendJson } from "./http.ts"
import {
  ONBOARDING_PATH,
  onboardingSnapshot,
  updateOnboarding,
  type OnboardingOptions,
} from "./onboarding.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export { ONBOARDING_PATH }

function optionsFor(ctx: AppContext): OnboardingOptions {
  return {
    root: ctx.root,
    agent: ctx.agent,
    agentHome: ctx.agentHome,
    workspace: ctx.workspace,
    env: ctx.env,
    db: ctx.memory.handle(),
  }
}

export async function handleOnboardingRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method === "GET") {
    sendJson(response, 200, onboardingSnapshot(optionsFor(ctx)))
    return
  }
  if (method === "PUT") {
    const body = await readJson(request)
    sendJson(response, 200, updateOnboarding(optionsFor(ctx), body))
    return
  }
  methodNotAllowed(response, method)
}
