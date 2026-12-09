import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { errorMessage } from "./git.ts"
import type { SelfEditGate } from "./gate.ts"

export interface SelfEditToolOptions {
  gate: SelfEditGate
}

function schema(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

export function createSelfEditTool(opts: SelfEditToolOptions): ToolSpec[] {
  const { gate } = opts
  return [
    {
      name: "self_edit",
      description:
        "Change your own source code: create branch self/<stamp>, hand the task to a pi worker on it, " +
        "and return at once. When the worker exits ctrl runs the full verification suite and records a " +
        "proposal (never a direct commit to main) that a human can apply or discard. " +
        "The workspace has to be clean and no other self-edit may be running.",
      parameters: schema(
        {
          task: {
            type: "string",
            description: "What to change, in full sentences. The worker sees only this text, so name files, commands and expected results.",
          },
          focus: {
            type: "string",
            description:
              "Focus id this edit belongs to. Default: the focus in doing, when exactly one is doing. " +
              "No doing item, or several doing items and no focus, is refused, and the refusal lists their ids. " +
              "An unknown id is refused.",
          },
        },
        ["task"],
      ),
      async execute(args): Promise<ToolResult> {
        try {
          const focusId = typeof args.focus === "string" ? args.focus.trim() : ""
          const result = await gate.start(typeof args.task === "string" ? args.task : "", {
            ...(focusId === "" ? {} : { focusId }),
            refuseAmbiguous: true,
          })
          return result.ok ? { ok: true, output: result.output } : { ok: false, output: result.output }
        } catch (error) {
          return { ok: false, output: errorMessage(error) }
        }
      },
    },
  ]
}
