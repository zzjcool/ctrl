import { charLimit, countLimit, limitExceededMessage } from "../shared/limits.ts"
import { errorMessage } from "../shared/strings.ts"
import { toEntry } from "./agent-memory.ts"
import { hasAssertionEvidence, isCountClaim } from "./claims.ts"
import {
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TAGS_HARD,
  MEMORY_TAGS_LIMIT,
  MEMORY_TEXT_LIMIT,
  MAX_MEMORY_TEXT,
  MAX_MEMORY_TEXT_HARD,
  addMemory,
  cleanMemoryOrigin,
  isMemoryKind,
  type MemoryKindName,
} from "./memories.ts"
import {
  MAX_MEMORY_POINTER_REFS,
  MAX_MEMORY_POINTER_REFS_HARD,
  MEMORY_POINTER_REFS_LIMIT,
  addMemoryPointer,
  memoryPointerEntry,
} from "./pointers.ts"
import type { MemoryDb } from "./store-sqlite.ts"

export const REMEMBER_TOOL_NAME = "remember"

export const REMEMBER_BATCH_MAX = 10

export const REMEMBER_BATCH_LIMIT = countLimit(REMEMBER_BATCH_MAX)

export const REMEMBER_BATCH_MAX_HARD = REMEMBER_BATCH_LIMIT.hard

export const REMEMBER_TAG_MAX = 64

export const REMEMBER_TAG_LIMIT = charLimit(REMEMBER_TAG_MAX)

export const REMEMBER_TAG_MAX_HARD = REMEMBER_TAG_LIMIT.hard

export const REMEMBER_TOOL_DESCRIPTION =
  "Write a durable memory or pointer to long-term memory. Prefer pointer memories: pass refs (1–32 unique non-negative " +
  "event seq numbers) pointing at the original events, and note (at most 2000 Unicode characters) as one short sentence " +
  "annotation; pin marks an important pointer (default false). 优先用 refs 指向原始事件 seq，note 只写一句标注。 " +
  "Pick kind deliberately for text memories: fact for stable facts about the user, " +
  "the codebase or the environment; preference for how the user wants you to work; decision for a choice already made; " +
  "event for something that happened at a point in time; skill for reusable how-to knowledge (a command, a workflow, a recipe); " +
  "lesson for experience to do differently next time — a mistake you made, a pitfall you hit, what went " +
  "wrong and what to do instead. Prefer lesson over skill whenever the text is about avoiding a repeat. " +
  `Use entries to write up to ${REMEMBER_BATCH_MAX} memories in one call. ` +
  `Each text is 1–${MAX_MEMORY_TEXT} Unicode characters; tags are at most ${MAX_MEMORY_TAGS} unique tags, each 1–${REMEMBER_TAG_MAX} characters; ` +
  "salience is a number in 0–1. Oversized or malformed arguments are rejected with a fix hint, never truncated."

const MEMORY_KIND_GUIDE = "fact|preference|decision|event|skill|lesson"

export function rememberTextProblem(label: string, text: string): string | undefined {
  const length = Array.from(text.trim()).length
  if (length <= MAX_MEMORY_TEXT_HARD) return undefined
  return limitExceededMessage({
    label,
    current: length,
    spec: MEMORY_TEXT_LIMIT,
    kind: "char",
    fix:
      `请压缩到 ≤${MAX_MEMORY_TEXT} 字（容错上限 ${MAX_MEMORY_TEXT_HARD} 字；保留结论和关键证据，长说明写入文件或后续消息），` +
      `或拆成多条 entries（每条记住一个事实/教训，示例 [{"kind":"fact","text":"…"}]）`,
  })
}

export const REMEMBER_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["fact", "preference", "decision", "event", "skill", "lesson"],
      description:
        `${MEMORY_KIND_GUIDE}. Use decision for a choice already made; lesson for lessons learned: what went wrong, pitfalls, ` +
        "and how to do it better next time. Use skill only for reusable procedures with no failure story.",
    },
    text: {
      type: "string",
      description: `The memory text; required, 1–${MAX_MEMORY_TEXT} Unicode characters (Chinese counts 1; longer rejected with a fix hint).`,
    },
    refs: {
      type: "array",
      minItems: 1,
      maxItems: MAX_MEMORY_POINTER_REFS,
      items: { type: "integer", minimum: 0 },
      description: `Pointer mode: 1–${MAX_MEMORY_POINTER_REFS} unique non-negative event seq numbers (e.g. [12, 13]); prefer refs over retelling the events in text.`,
    },
    note: {
      type: "string",
      description: `Pointer mode annotation: one short sentence, at most ${MAX_MEMORY_TEXT} Unicode characters (longer rejected with a fix hint).`,
    },
    pin: {
      type: "boolean",
      description: "Pointer mode: true marks an important pointer; defaults to false.",
    },
    tags: {
      type: "array",
      maxItems: MAX_MEMORY_TAGS,
      items: { type: "string" },
      description: `Optional tags: at most ${MAX_MEMORY_TAGS} unique tags, each 1–${REMEMBER_TAG_MAX} Unicode characters (trimmed, duplicates merged; more/longer rejected).`,
    },
    salience: {
      type: "number",
      description:
        "How much this matters long-term, 0 to 1 (number; outside 0–1 or non-number rejected). 0.9-1.0 for identity, " +
        "hard constraints and standing preferences the user expects you to " +
        "always honour; 0.6-0.8 for durable project context; 0.3-0.5 for " +
        "useful-but-routine facts; 0.1-0.2 for transient or one-off details.",
    },
    entries: {
      type: "array",
      minItems: 1,
      maxItems: REMEMBER_BATCH_MAX,
      description: `Batch write 1–${REMEMBER_BATCH_MAX} memories in one call (each { kind, text, tags?, salience? }; text ≤${MAX_MEMORY_TEXT} chars, tags ≤${MAX_MEMORY_TAGS} unique each ≤${REMEMBER_TAG_MAX} chars, salience 0–1; more entries rejected with a fix hint). Give either kind+text or entries, not both.`,
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["fact", "preference", "decision", "event", "skill", "lesson"], description: `${MEMORY_KIND_GUIDE}; use lesson for lessons learned and skill for reusable procedures.` },
          text: { type: "string", description: `Memory text, 1–${MAX_MEMORY_TEXT} Unicode characters (longer rejected).` },
          tags: { type: "array", maxItems: MAX_MEMORY_TAGS, items: { type: "string" }, description: `Up to ${MAX_MEMORY_TAGS} unique tags, each 1–${REMEMBER_TAG_MAX} characters.` },
          salience: { type: "number", description: "Importance in 0–1; outside range rejected." },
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
  refs?: number[]
  pinned?: boolean
  pointer?: boolean
  note?: string
}

type SharedRememberParse = { ok: true; input: SharedRememberInput } | { ok: false; output: string }

export type SharedRememberBatchParse =
  | { ok: true; single: boolean; inputs: SharedRememberInput[] }
  | { ok: false; output: string }

function rememberTags(raw: unknown): { ok: true; value?: string[] } | { ok: false; output: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      output:
        `remember: tags must be an array of strings（提示上限 ${MAX_MEMORY_TAGS} 个不重复标签，容错上限 ${MAX_MEMORY_TAGS_HARD} 个；` +
        `每个 1–${REMEMBER_TAG_MAX} 字，容错上限 ${REMEMBER_TAG_MAX_HARD} 字）；示例 ["ui","routing"]`,
    }
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index]
    if (typeof entry !== "string") {
      return {
        ok: false,
        output: `remember: tags[${index}]（第 ${index + 1} 个）必须是字符串；请改成 1–${REMEMBER_TAG_MAX} 字的标签（如 "ui"）`,
      }
    }
    const trimmed = entry.trim()
    if (trimmed === "") {
      return {
        ok: false,
        output: `remember: tags[${index}]（第 ${index + 1} 个）为空；请删除空标签或填写 1–${REMEMBER_TAG_MAX} 字标签`,
      }
    }
    const length = Array.from(trimmed).length
    if (length > REMEMBER_TAG_MAX_HARD) {
      return {
        ok: false,
        output: limitExceededMessage({
          prefix: "remember: ",
          label: `tags[${index}]（第 ${index + 1} 个）${JSON.stringify(trimmed)}`,
          current: length,
          spec: REMEMBER_TAG_LIMIT,
          kind: "char",
          fix: `请缩短到 ≤${REMEMBER_TAG_MAX} 字（容错上限 ${REMEMBER_TAG_MAX_HARD} 字；如 "routing"）`,
        }),
      }
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  if (out.length > MAX_MEMORY_TAGS_HARD) {
    return {
      ok: false,
      output: limitExceededMessage({
        prefix: "remember: ",
        label: "tags",
        current: out.length,
        spec: MEMORY_TAGS_LIMIT,
        kind: "count",
        fix: `请保留最重要的 ≤${MAX_MEMORY_TAGS} 个标签（容错上限 ${MAX_MEMORY_TAGS_HARD} 个；如 ["ui","routing"]），其余写进 text`,
      }),
    }
  }
  return { ok: true, value: out }
}

function rememberSalience(raw: unknown): { ok: true; value?: number } | { ok: false; output: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return {
      ok: false,
      output:
        `remember: salience 当前 ${JSON.stringify(raw)}，必须是 0–1 之间的数字（got ${JSON.stringify(raw)}, range 0..1）；` +
        "请传 0 到 1 的数字（0=最不重要，1=最重要；省略默认 0.5）",
    }
  }
  if (raw < 0 || raw > 1) {
    return {
      ok: false,
      output:
        `remember: salience 当前 ${raw}，超出范围 0–1（got ${raw}, range 0..1）；` +
        "请改成 0 到 1 之间的数字（例如 0.8；省略默认 0.5）",
    }
  }
  return { ok: true, value: raw }
}

function rememberRefs(raw: unknown): { ok: true; value: number[] } | { ok: false; output: string } {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      output:
        `remember: refs 当前 ${JSON.stringify(raw)}，必须是事件 seq 的整数数组` +
        `（got ${JSON.stringify(raw)}, expected array of non-negative integers）；示例 [12, 13]`,
    }
  }
  if (raw.length < 1) {
    return {
      ok: false,
      output:
        `remember: refs 当前 ${raw.length} 项，至少需要 1 个唯一非负整数 seq` +
        `（got ${raw.length}, min 1）；请传事件 seq 数组，示例 [12, 13]`,
    }
  }
  if (raw.length > MAX_MEMORY_POINTER_REFS_HARD) {
    return {
      ok: false,
      output: limitExceededMessage({
        prefix: "remember: ",
        label: "refs",
        current: raw.length,
        spec: MEMORY_POINTER_REFS_LIMIT,
        kind: "count",
        fix: `请保留最重要的 ≤${MAX_MEMORY_POINTER_REFS} 个 seq（容错上限 ${MAX_MEMORY_POINTER_REFS_HARD} 个；示例 [12, 13]）`,
      }),
    }
  }
  const refs: number[] = []
  const seen = new Set<number>()
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index]
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      return {
        ok: false,
        output:
          `remember: refs[${index}] 当前 ${JSON.stringify(value)}，必须是非负整数` +
          `（got ${JSON.stringify(value)}, expected non-negative integer）；请改成 ≥0 的 seq，示例 [12, 13]`,
      }
    }
    if (seen.has(value)) {
      return {
        ok: false,
        output:
          `remember: refs[${index}] 当前 ${value} 重复，refs 必须是唯一整数` +
          `（duplicate ref ${value}, refs must be unique）；请去重，示例 [12, 13]`,
      }
    }
    seen.add(value)
    refs.push(value)
  }
  return { ok: true, value: refs }
}

function rememberPointerNote(args: Record<string, unknown>): { ok: true; value: string } | { ok: false; output: string } {
  const useNote = args.note !== undefined && args.note !== null
  const source = useNote ? args.note : args.text
  const label = useNote ? "note" : "text"
  if (source === undefined || source === null) return { ok: true, value: "" }
  if (typeof source !== "string") {
    return {
      ok: false,
      output:
        `remember: ${label} 当前 ${JSON.stringify(source)}，必须是字符串` +
        `（got ${JSON.stringify(source)}, expected string）；请写一句 ≤${MAX_MEMORY_TEXT} 字（容错上限 ${MAX_MEMORY_TEXT_HARD} 字）的标注，示例 "部署窗口"`,
    }
  }
  const note = source.trim()
  const length = Array.from(note).length
  if (length > MAX_MEMORY_TEXT_HARD) {
    return {
      ok: false,
      output: limitExceededMessage({
        prefix: "remember: ",
        label,
        current: length,
        spec: MEMORY_TEXT_LIMIT,
        kind: "char",
        fix: `请压缩到 ≤${MAX_MEMORY_TEXT} 字（容错上限 ${MAX_MEMORY_TEXT_HARD} 字），只写一句标注（如 "部署窗口"）`,
      }),
    }
  }
  return { ok: true, value: note }
}

function rememberPin(raw: unknown): { ok: true; value: boolean } | { ok: false; output: string } {
  if (raw === undefined || raw === null) return { ok: true, value: false }
  if (typeof raw !== "boolean") {
    return {
      ok: false,
      output:
        `remember: pin 当前 ${JSON.stringify(raw)}，必须是 true 或 false` +
        `（got ${JSON.stringify(raw)}, expected boolean）；示例 true，或省略（默认 false）`,
    }
  }
  return { ok: true, value: raw }
}

function parseRememberPointerArgs(args: Record<string, unknown>): SharedRememberParse {
  const refsResult = rememberRefs(args.refs)
  if (!refsResult.ok) return refsResult
  const noteResult = rememberPointerNote(args)
  if (!noteResult.ok) return noteResult
  const tagsResult = rememberTags(args.tags)
  if (!tagsResult.ok) return { ok: false, output: tagsResult.output }
  const pinResult = rememberPin(args.pin !== undefined ? args.pin : args.pinned)
  if (!pinResult.ok) return pinResult
  const kind = isMemoryKind(args.kind) ? args.kind : "fact"
  return {
    ok: true,
    input: {
      kind,
      text: noteResult.value,
      refs: refsResult.value,
      pointer: true,
      pinned: pinResult.value,
      note: noteResult.value,
      ...(tagsResult.value === undefined ? {} : { tags: tagsResult.value }),
    },
  }
}

export function parseRememberArgs(args: Record<string, unknown>): SharedRememberParse {
  if (args.refs !== undefined) return parseRememberPointerArgs(args)
  const kind = args.kind
  const text = args.text
  if (!isMemoryKind(kind) || typeof text !== "string") {
    return {
      ok: false,
      output: `remember requires a valid kind and text（kind: ${MEMORY_KIND_GUIDE}；text 为非空字符串）`,
    }
  }
  if (text.trim() === "") {
    return { ok: false, output: "remember requires text that says something; an empty memory is not stored" }
  }
  const textProblem = rememberTextProblem("remember: text", text)
  if (textProblem !== undefined) return { ok: false, output: textProblem }
  if (isCountClaim(text) && !hasAssertionEvidence(text)) {
    return {
      ok: false,
      output:
        'a count is a claim: quote the assertion as tests/unit/foo.test.ts:79 "断言原文", ' +
        "or write 未核实 and say where the evidence would be.",
    }
  }
  const tagsResult = rememberTags(args.tags)
  if (!tagsResult.ok) return { ok: false, output: tagsResult.output }
  const salienceResult = rememberSalience(args.salience)
  if (!salienceResult.ok) return { ok: false, output: salienceResult.output }
  return {
    ok: true,
    input: {
      kind,
      text,
      ...(tagsResult.value === undefined ? {} : { tags: tagsResult.value }),
      ...(salienceResult.value === undefined ? {} : { salience: salienceResult.value }),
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
    if (args.entries.length < 1) {
      return {
        ok: false,
        output: `remember entries needs at least 1 item (got ${args.entries.length})；请至少传 1 条记忆（示例 entries: [{"kind":"fact","text":"…"}]）`,
      }
    }
    if (args.entries.length > REMEMBER_BATCH_MAX_HARD) {
      return {
        ok: false,
        output: limitExceededMessage({
          prefix: "remember: ",
          label: "entries",
          current: args.entries.length,
          spec: REMEMBER_BATCH_LIMIT,
          kind: "count",
          fix: `请拆成多次 remember 调用（每批 ≤${REMEMBER_BATCH_MAX} 条，容错上限 ${REMEMBER_BATCH_MAX_HARD} 条；如每次 entries 传 2–5 条）或合并相近条目`,
        }),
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
  if (input.refs !== undefined) {
    const pointer = addMemoryPointer(db, {
      refs: input.refs,
      note: input.note !== undefined ? input.note : input.text,
      ...(input.tags === undefined ? {} : { tags: input.tags }),
      pinned: input.pinned === true,
      ...(origin === undefined ? {} : { origin }),
      ...(opts.now === undefined ? {} : { now: opts.now() }),
    })
    return memoryPointerEntry(pointer)
  }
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
