import type { JsonSchema } from "../engine/types.ts"
import { MAX_FOCUS_CHECK_TEXT } from "../kernel/focus/checks.ts"
import { QUESTION_OPTIONS_MAX, QUESTION_OPTION_MAX, QUESTION_TEXT_MAX } from "../kernel/ask/questions.ts"

export const FOCUS_WAIT_DEFAULT_MS = 120_000

export const FOCUS_WAIT_MAX_MS = 600_000

export const FOCUS_CHECK_ITEM_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["command", "file", "url", "git", "deploy"],
      description: "command needs run; file needs path; url needs url; git needs sha; deploy needs url or sha (plus path with sha).",
    },
    label: { type: "string", description: `Short name used in evidence lines; at most ${MAX_FOCUS_CHECK_TEXT} Unicode characters.` },
    run: { type: "string", description: `Command line for kind=command; at most ${MAX_FOCUS_CHECK_TEXT} Unicode characters (e.g. npm test).` },
    cwd: { type: "string", description: `Working directory for kind=command; at most ${MAX_FOCUS_CHECK_TEXT} Unicode characters.` },
    path: { type: "string", description: `File path for kind=file, or repo/dist directory for git/deploy; at most ${MAX_FOCUS_CHECK_TEXT} Unicode characters.` },
    url: { type: "string", description: `HTTP(S) URL for kind=url/deploy; at most ${MAX_FOCUS_CHECK_TEXT} Unicode characters.` },
    expect: { type: "string", description: `Regex/substring output or body must match, or status:200; at most ${MAX_FOCUS_CHECK_TEXT} Unicode characters.` },
    sha: { type: "string", description: `Commit id for kind=git/deploy; at most ${MAX_FOCUS_CHECK_TEXT} Unicode characters.` },
    timeoutMs: {
      type: "integer",
      minimum: 1000,
      maximum: 600000,
      description: "Integer timeout in ms, range 1000–600000 (e.g. 120000 for a full test suite).",
    },
  },
  required: ["kind"],
  additionalProperties: false,
}

export function focusWaitTimeoutProblem(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
    return (
      `timeoutMs 当前 ${JSON.stringify(raw)}，必须是 1–${FOCUS_WAIT_MAX_MS} 之间的整数毫秒` +
      `（got ${JSON.stringify(raw)}, range 1–${FOCUS_WAIT_MAX_MS}）；默认 ${FOCUS_WAIT_DEFAULT_MS}，请传范围内的整数`
    )
  }
  if (raw > FOCUS_WAIT_MAX_MS) {
    return (
      `timeoutMs 当前 ${raw} 毫秒，超过上限 ${FOCUS_WAIT_MAX_MS} 毫秒` +
      `（got ${raw}, max ${FOCUS_WAIT_MAX_MS}）；请减小到 ≤${FOCUS_WAIT_MAX_MS}（默认 ${FOCUS_WAIT_DEFAULT_MS}）`
    )
  }
  return undefined
}

export const FOCUS_ASK_USER_DESCRIPTION =
  "Ask the human a non-empty question and move this focus to waiting_human. " +
  `Limits are strict: question 1–${QUESTION_TEXT_MAX} Unicode characters; optional options at most ${QUESTION_OPTIONS_MAX} items, each 1–${QUESTION_OPTION_MAX} characters; oversized or malformed arguments are rejected with a fix hint, never truncated.`

export const FOCUS_ASK_USER_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    question: {
      type: "string",
      description: `The question for the human; required, 1–${QUESTION_TEXT_MAX} Unicode characters (over ${QUESTION_TEXT_MAX} rejected with a fix hint).`,
    },
    options: {
      type: "array",
      maxItems: QUESTION_OPTIONS_MAX,
      items: { type: "string" },
      description: `Optional answer choices: up to ${QUESTION_OPTIONS_MAX} options, each 1–${QUESTION_OPTION_MAX} characters (more or longer rejected with a fix hint).`,
    },
  },
  required: ["question"],
  additionalProperties: false,
}
