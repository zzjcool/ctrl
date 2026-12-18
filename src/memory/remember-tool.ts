import { errorMessage } from "../shared/strings.ts"
import { toEntry } from "./agent-memory.ts"
import { hasAssertionEvidence, isCountClaim } from "./claims.ts"
import { addMemory, cleanMemoryOrigin, isMemoryKind, type MemoryKindName } from "./memories.ts"
import type { MemoryDb } from "./store-sqlite.ts"

export const REMEMBER_TOOL_NAME = "remember"

export const REMEMBER_BATCH_MAX = 10

export const REMEMBER_TOOL_DESCRIPTION =
  "Write a durable memory to long-term memory. Pick kind deliberately: fact for stable facts about the user, " +
  "the codebase or the environment; preference for how the user wants you to work; event for something that " +
  "happened at a point in time; skill for reusable how-to knowledge (a command, a workflow, a recipe); " +
  "lesson for experience to do differently next time — a mistake you made, a pitfall you hit, what went " +
  "wrong and what to do instead. Prefer lesson over skill whenever the text is about avoiding a repeat. " +
  `Use entries to write up to ${REMEMBER_BATCH_MAX} memories in one call.`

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
    entries: {
      type: "array",
      minItems: 1,
      maxItems: REMEMBER_BATCH_MAX,
      description: `Batch write up to ${REMEMBER_BATCH_MAX} memories in one call (each { kind, text, tags?, salience? }). Give either kind+text or entries, not both.`,
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["fact", "preference", "decision", "event", "skill", "lesson"] },
          text: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          salience: { type: "number" },
        },
        required: ["kind", "text"],
        additionalProperties: false,
      },
    },
  },
  required: [],
  additionalProperties: false,
}

export interface SharedRememberInput {
  kind: MemoryKindName
  text: string
  tags?: string[]
  salience?: number
}

type SharedRememberParse = { ok: true; input: SharedRememberInput } | { ok: false; output: string }

export type SharedRememberBatchParse =
  | { ok: true; single: boolean; inputs: SharedRememberInput[] }
  | { ok: false; output: string }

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

export function parseRememberBatchArgs(args: Record<string, unknown>): SharedRememberBatchParse {
  if (args.entries !== undefined) {
    if (args.kind !== undefined || args.text !== undefined) {
      return { ok: false, output: "remember takes either kind+text or entries, not both" }
    }
    if (!Array.isArray(args.entries)) {
      return { ok: false, output: "remember entries must be an array" }
    }
    if (args.entries.length < 1 || args.entries.length > REMEMBER_BATCH_MAX) {
      return {
        ok: false,
        output: `remember entries takes 1 to ${REMEMBER_BATCH_MAX} items (got ${args.entries.length})`,
      }
    }
    const inputs: SharedRememberInput[] = []
    for (let index = 0; index < args.entries.length; index += 1) {
      const raw = args.entries[index]
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { ok: false, output: `entries[${index}]: remember requires a valid kind and text` }
      }
      const parsed = parseRememberArgs(raw as Record<string, unknown>)
      if (!parsed.ok) return { ok: false, output: `entries[${index}]: ${parsed.output}` }
      inputs.push(parsed.input)
    }
    return { ok: true, single: false, inputs }
  }
  const parsed = parseRememberArgs(args)
  if (!parsed.ok) return parsed
  return { ok: true, single: true, inputs: [parsed.input] }
}

interface SharedRememberOptions {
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

export function rememberManySharedMemory(
  db: MemoryDb,
  inputs: readonly SharedRememberInput[],
  opts: SharedRememberOptions = {},
): ReturnType<typeof rememberSharedMemory>[] {
  return inputs.map((input) => rememberSharedMemory(db, input, opts))
}

interface SharedMemoryToolOptions {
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
      const parsed = parseRememberBatchArgs(args)
      if (!parsed.ok) return { ok: false, output: parsed.output }
      try {
        const writeOpts = {
          ...(opts.origin === undefined ? {} : { origin: opts.origin }),
          ...(opts.now === undefined ? {} : { now: opts.now }),
        }
        if (parsed.single) {
          const entry = rememberSharedMemory(db, parsed.inputs[0] as SharedRememberInput, writeOpts)
          return { ok: true, output: JSON.stringify(entry) }
        }
        const entries = rememberManySharedMemory(db, parsed.inputs, writeOpts)
        return { ok: true, output: JSON.stringify({ count: entries.length, entries }) }
      } catch (error) {
        return { ok: false, output: `remember failed: ${errorMessage(error)}` }
      }
    },
  }
}
