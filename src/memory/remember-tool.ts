import { errorMessage } from "../shared/strings.ts"
import { toEntry } from "./agent-memory.ts"
import { hasAssertionEvidence, isCountClaim } from "./claims.ts"
import { addMemory, cleanMemoryOrigin, isMemoryKind, type MemoryKindName } from "./memories.ts"
import type { MemoryDb } from "./store-sqlite.ts"

export const REMEMBER_TOOL_NAME = "remember"

export const REMEMBER_TOOL_DESCRIPTION =
  "Write a durable memory to long-term memory. Pick kind deliberately: fact for stable facts about the user, " +
  "the codebase or the environment; preference for how the user wants you to work; event for something that " +
  "happened at a point in time; skill for reusable how-to knowledge (a command, a workflow, a recipe); " +
  "lesson for experience to do differently next time — a mistake you made, a pitfall you hit, what went " +
  "wrong and what to do instead. Prefer lesson over skill whenever the text is about avoiding a repeat."

export const REMEMBER_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["fact", "preference", "decision", "event", "skill", "lesson"],
      description:
        "fact | preference | event | skill | lesson. Use lesson for lessons learned: what went wrong, pitfalls, " +
        "and how to do it better next time. Use skill only for reusable procedures with no failure story.",
    },
    text: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    salience: {
      type: "number",
      description:
        "How much this matters long-term, 0 to 1. 0.9-1.0 for identity, " +
        "hard constraints and standing preferences the user expects you to " +
        "always honour; 0.6-0.8 for durable project context; 0.3-0.5 for " +
        "useful-but-routine facts; 0.1-0.2 for transient or one-off details.",
    },
  },
  required: ["kind", "text"],
  additionalProperties: false,
}

export interface SharedRememberInput {
  kind: MemoryKindName
  text: string
  tags?: string[]
  salience?: number
}

export type SharedRememberParse = { ok: true; input: SharedRememberInput } | { ok: false; output: string }

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined
}

export function parseRememberArgs(args: Record<string, unknown>): SharedRememberParse {
  const kind = args.kind
  const text = args.text
  if (!isMemoryKind(kind) || typeof text !== "string") {
    return { ok: false, output: "remember requires a valid kind and text" }
  }
  if (text.trim() === "") {
    return { ok: false, output: "remember requires text that says something; an empty memory is not stored" }
  }
  if (isCountClaim(text) && !hasAssertionEvidence(text)) {
    return {
      ok: false,
      output:
        'a count is a claim: quote the assertion as tests/unit/foo.test.ts:79 "断言原文", ' +
        "or write 未核实 and say where the evidence would be.",
    }
  }
  const tags = stringArray(args.tags)
  const rawSalience = typeof args.salience === "number" && Number.isFinite(args.salience) ? args.salience : undefined
  const salience = rawSalience === undefined ? undefined : Math.min(1, Math.max(0, rawSalience))
  return {
    ok: true,
    input: {
      kind,
      text,
      ...(tags === undefined ? {} : { tags }),
      ...(salience === undefined ? {} : { salience }),
    },
  }
}

export interface SharedRememberOptions {
  origin?: string
  now?: () => Date
}

export function rememberSharedMemory(db: MemoryDb, input: SharedRememberInput, opts: SharedRememberOptions = {}) {
  const origin = cleanMemoryOrigin(opts.origin)
  const written = addMemory(db, {
    text: input.text,
    kind: input.kind,
    ...(input.tags === undefined ? {} : { tags: input.tags }),
    ...(input.salience === undefined ? {} : { importance: input.salience }),
    ...(origin === undefined ? {} : { origin }),
    ...(opts.now === undefined ? {} : { now: opts.now() }),
  })
  return toEntry(written.memory)
}

export interface SharedMemoryToolOptions {
  db: MemoryDb | undefined
  origin?: string
  now?: () => Date
}

export function createSharedRememberTool(opts: SharedMemoryToolOptions) {
  return {
    name: REMEMBER_TOOL_NAME,
    description: REMEMBER_TOOL_DESCRIPTION,
    parameters: REMEMBER_TOOL_PARAMETERS,
    async execute(args: Record<string, unknown>, _ctx?: unknown) {
      const db = opts.db
      if (db === undefined) return { ok: false, output: "memory unavailable" }
      const parsed = parseRememberArgs(args)
      if (!parsed.ok) return { ok: false, output: parsed.output }
      try {
        const entry = rememberSharedMemory(db, parsed.input, {
          ...(opts.origin === undefined ? {} : { origin: opts.origin }),
          ...(opts.now === undefined ? {} : { now: opts.now }),
        })
        return { ok: true, output: JSON.stringify(entry) }
      } catch (error) {
        return { ok: false, output: `remember failed: ${errorMessage(error)}` }
      }
    },
  }
}
