import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CTRL_PI_MODEL, CTRL_PI_PROVIDER_ID } from "../../src/shared/ctrl-pi.ts"

export function seedFakePiAuth(ctrlRoot: string, baseUrl: string, model: string = CTRL_PI_MODEL): void {
  const agentDir = path.join(ctrlRoot, "pi-agent")
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        type: "oauth",
        access: "fake-key",
        refresh: "none",
        expires: 1,
        baseUrl,
        api: "openai-completions",
      },
    }),
  )
  writeFileSync(
    path.join(agentDir, "models-store.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        checkedAt: 1,
        models: [
          {
            id: model,
            name: model,
            api: "openai-completions",
            baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 8192,
          },
        ],
      },
    }),
  )
}
