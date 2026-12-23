import { countLimit } from "../shared/limits.ts"
import { oneLine } from "../shared/strings.ts"
import { formatBatchSummary, parseStringBatch } from "../shared/tool-batch.ts"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { errorMessage, clipChars } from "./events.ts"
import { integerArg } from "./args.ts"
import {
  BLOCKED_REF_KINDS,
  FOCUS_DISPATCH_KINDS,
  FOCUS_KINDS,
  FOCUS_STATES,
  MAX_FOCUS_LIMIT,
  isFocusState,
  isFocusUnread,
  listFocus,
  listUnreadFocus,
  resolveRef,
  unreadFocusCount,
  writeFocus,
  type BlockedRef,
  type FocusItem,
  type FocusWriteOutcome,
  type FocusWriteResult,
  type RefSource,
} from "./focus.ts"
import { AGENT_FOCUS_STATES } from "../kernel/focus/types.ts"
import { focusChecksSummary } from "../kernel/focus/checks.ts"
import { focusDispatchNote, type FocusDispatchabilityLookup, type FocusDispatchabilityNote } from "./focus-dispatch-note.ts"
import { planFocusSetWrite, unmetBlockerWarning } from "./focus-set-guard.ts"
import { focusKeySlug } from "./focus-key.ts"
import { focusAgeDays } from "./focus-age.ts"
import { getMemory, updateMemory, type MemoryRow } from "./memories.ts"
import { getMemoryPointer, getMemoryPointerByLegacyId, updateMemoryPointer, type MemoryPointer } from "./pointers.ts"
import type { MemoryDb } from "./store-ask.ts"

function schema(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

const MEMORY_TOOL = {
  focusSet: "focus_set",
  focusList: "focus_list",
  memoryPin: "memory_pin",
} as const

interface MemoryPinOptions {
  db?: MemoryDb
}

export const MEMORY_PIN_BATCH_MAX = 20

export const MEMORY_PIN_BATCH_LIMIT = countLimit(MEMORY_PIN_BATCH_MAX)

export const MEMORY_PIN_BATCH_MAX_HARD = MEMORY_PIN_BATCH_LIMIT.hard

type PinOutcome = { ok: true; kind: "memory"; row: MemoryRow } | { ok: true; kind: "pointer"; pointer: MemoryPointer } | { ok: false; output: string }

function pinMemoryRow(db: MemoryDb, id: string, pinned: boolean): PinOutcome {
  const pointer = getMemoryPointer(db, id) ?? getMemoryPointerByLegacyId(db, id)
  if (pointer !== undefined) {
    const updated = updateMemoryPointer(db, pointer.id, { pinned })
    return updated === undefined ? { ok: false, output: `memory ${pointer.id} could not be updated` } : { ok: true, kind: "pointer", pointer: updated }
  }
  const existing = getMemory(db, id)
  if (existing === undefined) return { ok: false, output: `no memory ${id}` }
  if (existing.state === "deleted") return { ok: false, output: `memory ${id} is deleted` }
  const row = updateMemory(db, id, { pinned })
  return row === undefined ? { ok: false, output: `memory ${id} could not be updated` } : { ok: true, kind: "memory", row }
}

function pinSingleOutput(outcome: Extract<PinOutcome, { ok: true }>): string {
  return outcome.kind === "pointer"
    ? JSON.stringify({ id: outcome.pointer.id, pinned: outcome.pointer.pinned, pointer: true, refs: outcome.pointer.refs })
    : JSON.stringify({ id: outcome.row.id, pinned: outcome.row.pinned, state: outcome.row.state })
}

function pinBatchLine(id: string, outcome: Extract<PinOutcome, { ok: true }>): string {
  return outcome.kind === "pointer"
    ? `${id}: pinned=${outcome.pointer.pinned} pointer=true refs=${outcome.pointer.refs.join(",")}`
    : `${id}: pinned=${outcome.row.pinned} state=${outcome.row.state}`
}

export function createMemoryPinTool(opts: MemoryPinOptions): ToolSpec {
  return {
    name: MEMORY_TOOL.memoryPin,
    description:
      "标记重要指针/记忆 — mark an important pointer or memory as important, or clear the mark you set. Use it for the standing constraints or pointers the user expects you to honour. " + `Pass ids to pin or unpin up to ${MEMORY_PIN_BATCH_MAX} pointers or memories in one call; more ids are rejected with a fix hint.`,
    parameters: schema(
      {
        id: { type: "string", description: "The id of the memory to pin, as returned by remember or memory_pin." },
        ids: { type: "array", items: { type: "string" }, maxItems: MEMORY_PIN_BATCH_MAX, description: `Several memory ids in one call (up to ${MEMORY_PIN_BATCH_MAX}); each is pinned or unpinned and reported.` },
        pinned: { type: "boolean", description: "true marks the memory as important (the default), false clears the mark." },
      },
      [],
    ),
    async execute(args) {
      const db = opts.db
      if (db === undefined) return { ok: false, output: "memory unavailable" }
      const parsed = parseStringBatch(args, {
        singleKey: "id",
        batchKey: "ids",
        maxItems: MEMORY_PIN_BATCH_MAX,
        hardMaxItems: MEMORY_PIN_BATCH_MAX_HARD,
        rejectOverflow: true,
        prefix: "memory_pin: ",
        emptyError: "memory_pin requires an id or ids",
      })
      if (!parsed.ok) return { ok: false, output: parsed.error }
      if (args.pinned !== undefined && typeof args.pinned !== "boolean") {
        return { ok: false, output: "memory_pin requires pinned to be true or false" }
      }
      const pinned = args.pinned === undefined ? true : args.pinned === true
      if (!parsed.usedBatch && parsed.values.length === 1) {
        const outcome = pinMemoryRow(db, parsed.values[0] as string, pinned)
        if (!outcome.ok) return { ok: false, output: outcome.output }
        return { ok: true, output: pinSingleOutput(outcome) }
      }
      const lines: string[] = []
      let succeeded = 0
      for (const id of parsed.values) {
        const outcome = pinMemoryRow(db, id, pinned)
        if (outcome.ok) {
          succeeded += 1
          lines.push(pinBatchLine(id, outcome))
        } else {
          lines.push(`${id}: ${outcome.output}`)
        }
      }
      return {
        ok: succeeded > 0,
        output: formatBatchSummary("memory_pin", parsed.values.length, succeeded, lines),
      }
    },
  }
}

export { createSearchContextTool, eventKind, formatEventTime, MAX_SEARCH_CHARS, MAX_SEARCH_QUERIES, MAX_SEARCH_QUERIES_HARD } from "./search-context-tool.ts"

export function renderFocus(item: FocusItem): string {
  const seq = item.seq !== undefined ? ` seq ${item.seq}` : ""
  return `[${item.state}] ${item.id}${seq} ${focusTitleNote(item)}${oneLine(item.text)}`
}

function focusTitleNote(item: FocusItem): string {
  const title = item.title === undefined ? "" : oneLine(item.title)
  return title === "" ? "" : `「${title}」 `
}

const FOCUS_SET_SYSTEM_REASON = "focus_set wrote the row"

export function focusSetReply(
  item: FocusItem,
  outcome: FocusWriteOutcome | undefined,
  changed: readonly string[] = [],
): string {
  const line = renderFocus(item)
  if (outcome === "created") return `已新建：${line}`
  const edit = changed.length === 0 ? "这一笔没有改动" : `这一笔改了 ${changed.join("、")}`
  if (outcome === "reused-key") return `已有同 key 的 focus，没有新建，${edit}：${line}；要改它就带上这个 id。`
  if (outcome === "reused-name") {
    return `已有同名 focus，没有新建，${edit}：${line}；要改它就带上这个 id，或者给它一个 key 表明这是另一件事。`
  }
  return line
}

interface FocusToolOptions {

  db: MemoryDb | undefined
  agentHome?: string
  onFocusChange?: (id: string) => void
}

const FOCUS_SET_DESCRIPTION =
  "Keep your own focus list — what you are working on right now (at most a few items). " +
  "Call it with `text` and a required `title` naming the item to add one (state open), or with `id` (and " +
  "optional `text`/`state`) to move an existing one. States you may set: open, blocked, review (waiting for a check), done " +
  "(finished), dropped (abandoned). A new item starts as open or blocked. `doing` is not yours to set: it means a " +
  "background worker is running this item, the scheduler claims the item into doing when it dispatches one and settles it " +
  "when that job exits, so open the work as open and let the dispatcher run it. " +
  "Optional notes travel with the item: `accept` (what finished means), " +
  "`evidence` (proof), `why` (what blocks it), `reason` (why it was abandoned). " +
  "`key` is a stable short name for the piece of work: the same key means the same item. " +
  "`parent` links this item to the focus it follows up on: it is the earlier item's id, and the panel shows " +
  "the chain oldest first. `parent` is a permanent belonging, not a wait: it is independent of `blocked_by`. " +
  "An evidence entry that is exactly a job id or a proposal id is stored as a {kind,id} reference. " +
  "`blocked_by` is what the item is waiting on: focus (another item id), job (a job id), proposal (a " +
  "proposal id), user (a note, never clears by itself), signal (a name plus an `until` timestamp), or " +
  "condition (a check plus a target: signal, file, http or command). " +
  "An item in state blocked needs a non-empty blocked_by. Clear it with `clear_blocked_by` plus the " +
  "`evidence` that unblocked you. " +
  "Reopening an item with state open drops the job waits that already exited and the note waits that never named an open " +
  "question, so one call puts the item back in the dispatcher's queue; a wait that is still real stays, and the reply says " +
  "so on its last line. " +
  "`kind` marks a goal container: the scheduler never dispatches a goal that still has unsettled children, " +
  "and the goal converges by itself once every child is done or dropped. " +
  "`schedule` makes the item repeat: a standard 5-field cron (分 时 日 月 周, in UTC), a @hourly/@daily/@weekly " +
  "alias, or `every 30m`. A done item with a schedule re-arms as blocked until the next run. " +
  "The scheduler hands `text` to the worker that picks this item up, so open it with a declaration of how the " +
  "work lands: 「只读」 when the item must not change code, 「手工合并」 when a human lands the change by hand. " +
  "An item that declares neither is a code change: it is dispatched through self_edit, and its change lands as " +
  "a proposal a human applies. " +
  "`plan`, `stage` and `checkpoint` say how far the work got: the stages it goes through, the one you are on " +
  "now, and where to pick up next. When the work will run past this turn, open it with `plan` (its stages) and " +
  "`stage` (the one you are on) — one of those plan ids written verbatim, `s2` and never `2` — and write " +
  "`checkpoint` before you stop or hand it off: what is done and what " +
  "comes next. A one-turn item needs none of them. " +
  "It answers with the item it wrote, including its id, and says whether it opened a new item, reused the row " +
  "your key named, or reused the row that already carries those words." 

const FOCUS_SET_PARAMETERS = schema(
  {
    text: { type: "string", description: "The item's text: what the work is, and the body the panel shows under the title. Required when creating a new item." },
    title: {
      type: "string",
      description:
        "One short line naming the item, drawn above `text` in the panel. Required when creating a new item; " +
        "on an update leave it out and the item keeps the title it has.",
    },
    id: { type: "string", description: "Id of an existing item to update. Updating is all it does: to open a new item call focus_set without an id and name it with a `key`." },
    key: {
      type: "string",
      description:
        "A stable short name for this piece of work: the same key means the same item, so a repeat call lands on " +
        "the item that already exists instead of opening a second one. One live key per parent.",
    },
    state: {
      type: "string",
      enum: [...AGENT_FOCUS_STATES],
      description:
        "open | blocked | review | done | dropped. Defaults to open when creating, and a new item starts as open or " +
        "blocked. doing is the scheduler's alone: it claims an item when a worker actually starts.",
    },
    evidence: {
      type: "array",
      description:
        "Concrete proof the item is really done or under way (commands, files, results). A bare job id or " +
        "proposal id is stored as a {kind:'job'|'proposal',id} reference.",
      items: {
        anyOf: [
          { type: "string" },
          {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["job", "proposal"] },
              id: { type: "string" },
            },
            required: ["kind", "id"],
            additionalProperties: false,
          },
        ],
      },
    },
    parent: {
      type: "string",
      description:
        "Id of the focus this item follows up on. The parent must already exist and must not lead back here.",
    },
    accept: {
      description:
        "How you will know the item is finished. A string is the prose version. An array is a list of machine-checkable " +
        "checks ({kind:'command',run,timeoutMs?} | {kind:'file',path,expect?} | {kind:'url',url,expect?,timeoutMs?} | " +
        "{kind:'git',sha,path?,timeoutMs?} | {kind:'deploy',sha?,url?,path?,expect?,timeoutMs?}). A done landing on a " +
        "checked item needs a deploy check that passed. A long command (a full test suite) needs its own timeoutMs.",
      anyOf: [
        { type: "string" },
        {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["command", "file", "url", "git", "deploy"] },
              label: { type: "string", description: "A short name used in why/evidence lines." },
              run: { type: "string", description: "The command line to run (kind command)." },
              cwd: { type: "string", description: "Working directory for a command." },
              path: { type: "string", description: "A file path (kind file) or the repo/dist directory (kind deploy/git)." },
              url: { type: "string", description: "The URL a GET must answer (kind url/deploy)." },
              expect: { type: "string", description: "A regex/substring the output or body must match, or status:200." },
              sha: { type: "string", description: "The commit that must be on the checked ref (kind git/deploy)." },
              timeoutMs: {
                type: "number",
                description: "How long this check may run, 1000 to 600000 ms: raise it for a full test suite.",
              },
            },
            required: ["kind"],
            additionalProperties: false,
          },
        },
      ],
    },
    checks: {
      type: "array",
      description: "The structured form of accept: the checks a verifier runs before the item may land done.",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["command", "file", "url", "git", "deploy"] },
          label: { type: "string" },
          run: { type: "string" },
          cwd: { type: "string" },
          path: { type: "string" },
          url: { type: "string" },
          expect: { type: "string" },
          sha: { type: "string" },
          timeoutMs: { type: "number" },
        },
        required: ["kind"],
        additionalProperties: false,
      },
    },
    why: { type: "string", description: "What is blocking the item." },
    reason: { type: "string", description: "Why the item was abandoned." },
    blocked_by: {
      type: "array",
      description:
        "What the item is waiting on. Each entry is {kind:'focus',id}, {kind:'job',id}, " +
        "{kind:'proposal',id}, {kind:'user',note}, {kind:'signal',name,until}, or " +
        "{kind:'condition',check,target,expect}.",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...BLOCKED_REF_KINDS] },
          id: { type: "string", description: "focus, job or proposal id." },
          note: { type: "string", description: "What you are waiting for from the user (kind user)." },
          name: { type: "string", description: "Signal name (kind signal)." },
          until: { type: "string", description: "ISO timestamp the signal is due at (kind signal)." },
          check: {
            type: "string",
            enum: ["signal", "file", "http", "command"],
            description:
              "How a condition is settled (kind condition): a pushed signal, an existing file, an HTTP GET, " +
              "or a whitelisted command that exits 0.",
          },
          target: {
            type: "string",
            description: "Signal name, file path, URL, or command line (kind condition).",
          },
          expect: {
            type: "string",
            description:
              "Optional expectation: a file content regex, an HTTP status/JSON field/regex, or nothing (kind condition).",
          },
        },
        required: ["kind"],
        additionalProperties: false,
      },
    },
    clear_blocked_by: {
      type: "boolean",
      description:
        "Set true to drop every blocked_by entry. Needs non-empty evidence: what unblocked the item.",
    },
    dispatch_kind: {
      type: "string",
      enum: [...FOCUS_DISPATCH_KINDS],
      description:
        "How the scheduler should dispatch this item: worker for a read-only or manual-merge item, " +
        "self-edit for a code change. Defaults to what the text declares.",
    },
    kind: {
      type: "string",
      enum: [...FOCUS_KINDS],
      description:
        "goal marks a parent container that converges on its children and is never dispatched while one of " +
        "them is unsettled. task marks an ordinary unit of work.",
    },
    schedule: {
      type: "string",
      description:
        "Repeat this item: a 5-field cron in UTC ('0 9 * * 1'), @hourly/@daily/@weekly, or 'every 30m'.",
    },
    clear_schedule: {
      type: "boolean",
      description: "Set true to drop the schedule so a done item stays done.",
    },
    repo: {
      type: "string",
      description: "The repository this item belongs to. Stored as-is and shown with the item.",
    },
    plan: {
      type: "array",
      description: "The stages this work goes through, in order: at most 8 entries of {id,title}. Ids are [a-z0-9-]{1,24}.",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string", description: "What happens in this stage, at most 40 characters." },
        },
        required: ["id", "title"],
        additionalProperties: false,
      },
    },
    stage: {
      type: "string",
      description:
        "The plan stage you are on now: one of the plan ids, written exactly as the plan declares it (s2, not 2 or its title).",
    },
    checkpoint: { type: "string", description: "Where to pick up next, at most 200 characters." },
    clear_plan: { type: "boolean", description: "Set true to drop the plan, its stage and its checkpoint." },
  },
)

function focusOriginInput(ctx: { originSeqs?: readonly number[] }): { originSeqs?: number[] } {
  const seqs = ctx.originSeqs
  return seqs === undefined || seqs.length === 0 ? {} : { originSeqs: [...seqs] }
}

export function createFocusSetTool(opts: FocusToolOptions): ToolSpec {
  return {
    name: MEMORY_TOOL.focusSet,
    description: FOCUS_SET_DESCRIPTION,
    parameters: FOCUS_SET_PARAMETERS,
    async execute(args, ctx): Promise<ToolResult> {
      const db = opts.db
      if (db === undefined) return { ok: true, output: "focus_set is unavailable: the memory database is not open" }
      try {
        const plan = planFocusSetWrite({
          db,
          args,
          ...(opts.agentHome === undefined ? {} : { agentHome: opts.agentHome }),
          ...focusOriginInput(ctx),
        })
        if (!plan.ok) return { ok: true, output: plan.refusal }
        const written = writeFocus(db, {
          ...plan.asked,
          requireCheckpointOnHandoff: true,
          ...(plan.opening ? { system: true, systemKind: "create-init", systemReason: FOCUS_SET_SYSTEM_REASON } : {}),
        })
        const item = written.item
        try {
          opts.onFocusChange?.(item.id)
        } catch (error) {
          process.stderr.write(`ctrl: focus_set change hook failed: ${errorMessage(error)}\n`)
        }
        return { ok: true, output: focusSetWithWarning(item, written, db, opts.agentHome) }
      } catch (error) {
        return { ok: true, output: `focus_set failed: ${errorMessage(error)}` }
      }
    },
  }
}

function focusSetWithWarning(
  item: FocusItem,
  written: FocusWriteResult,
  db: MemoryDb,
  agentHome: string | undefined,
): string {
  const reply = focusSetReply(item, written.outcome, written.changed)
  if (item.state !== "open") return reply
  const warning = unmetBlockerWarning(db, agentHome, item.blockedBy ?? [], Date.now())
  return warning === "" ? reply : `${reply}\n${warning}`
}

export const FOCUS_LIST_DEFAULT_LIMIT = 20

const FOCUS_LIST_DETAIL_MAX = 40

interface FocusListToolOptions {
  db: MemoryDb | undefined
  agentHome?: string
  now?: () => Date
  dispatchability?: FocusDispatchabilityLookup
}

export function createFocusListTool(opts: FocusListToolOptions): ToolSpec {
  return {
    name: MEMORY_TOOL.focusList,
    parallel: true,
    description:
      "Read the focus list you already hold: every item with its id, title, key, state, text, age, why, accept and what it " +
      "waits on. Reach for it when you are not sure this work is already open: a focus_set that repeats its key " +
      "answers the same question without the round trip. " +
      "One line per item: id title= key= state= text age=<days>d why= accept= blocked_by=[kind:id met=<true|false> detail]; " +
      "title= rides along only when the item carries one. Every item the scheduler would not pick up right now also says why, " +
      "as 未派发=<reason>(detail): not-ready names the blocked_by entry that is still unmet, attempts-exhausted names how many " +
      "dispatches today already went into it. " +
      "`state` keeps one state (default: every item that is not done or dropped), `key` keeps one key, and `limit` " +
      "caps the rows. `unread=true` lists only deliveries the user has not acknowledged yet, newest delivery first, " +
      "each with its `[未读]` mark and delivery summary; a plain listing still names how many deliveries are unread.",
    parameters: schema({
      state: {
        type: "string",
        enum: [...FOCUS_STATES],
        description: "Keep only the items in this state. Defaults to every item that is not done or dropped.",
      },
      key: {
        type: "string",
        description: "Keep only the items whose key is this one.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_FOCUS_LIMIT,
        description: `How many items to return. Default ${FOCUS_LIST_DEFAULT_LIMIT}, at most ${MAX_FOCUS_LIMIT}.`,
      },
      unread: {
        type: "boolean",
        description: "List only the delivered items the user has not acknowledged yet, newest delivery first.",
      },
    }),
    async execute(args): Promise<ToolResult> {
      const db = opts.db
      if (db === undefined) {
        return { ok: true, output: "focus_list is unavailable: the memory database is not open" }
      }
      const rawState = typeof args.state === "string" ? args.state.trim() : ""
      if (rawState !== "" && !isFocusState(rawState)) {
        return { ok: true, output: `focus_list failed: unknown state "${rawState}": use one of ${FOCUS_STATES.join(", ")}` }
      }
      const requested = integerArg(args.limit)
      const limit = Math.max(1, Math.min(requested ?? FOCUS_LIST_DEFAULT_LIMIT, MAX_FOCUS_LIMIT))
      const key = typeof args.key === "string" ? focusKeySlug(args.key) : ""
      const now = opts.now?.() ?? new Date()
      const unreadOnly = args.unread === true
      const rows = unreadOnly
        ? listUnreadFocus(db).filter((item) => rawState === "" || item.state === rawState)
        : listFocus(db, { limit: "all", ...(rawState === "" ? {} : { states: [rawState] }) })
      const matched = key === "" ? rows : rows.filter((item) => item.key === key)
      const items = matched.slice(0, limit)
      if (items.length === 0) {
        return {
          ok: true,
          output:
            key === ""
              ? `focus_list: ${unreadOnly ? "no unread delivery" : "nothing on the list"}${rawState === "" ? "" : ` in state ${rawState}`}`
              : `focus_list: no item has key ${key}`,
        }
      }
      const source: RefSource = opts.agentHome === undefined ? db : { db, agentHome: opts.agentHome }
      const dispatch = opts.dispatchability?.() ?? new Map<string, FocusDispatchabilityNote>()
      const lines = items.map((item) => focusListLine(item, source, now, dispatch))
      const hidden = matched.length - items.length
      if (hidden > 0) lines.push(`…(${hidden} more focus items held back: narrow with state or key, or raise limit)`)
      const unread = unreadFocusCount(db)
      if (unreadOnly) {
        if (unread > items.length) lines.push(`…(${unread} unread deliveries in all; focus_list unread=true with a higher limit lists the rest)`)
      } else if (unread > 0) {
        lines.push(`[未读] ${unread} delivery/deliveries the user has not acknowledged yet: focus_list unread=true lists them`)
      }
      return { ok: true, output: lines.join("\n") }
    },
  }
}

function focusListLine(
  item: FocusItem,
  source: RefSource,
  now: Date,
  dispatch?: ReadonlyMap<string, FocusDispatchabilityNote>,
): string {
  const parts = [item.id]
  const title = item.title === undefined ? "" : oneLine(item.title)
  if (title !== "") parts.push(`title=${title}`)
  if (item.key !== undefined) parts.push(`key=${item.key}`)
  if (isFocusUnread(item)) parts.push("[未读]")
  parts.push(`state=${item.state}`, oneLine(item.text), `age=${focusAgeDays(item.updatedAt, now)}d`)
  if (isFocusUnread(item) && item.noticeSummary !== undefined) {
    parts.push(`交付=${clipChars(oneLine(item.noticeSummary), FOCUS_LIST_DETAIL_MAX)}`)
  }
  if (item.why !== undefined) parts.push(`why=${oneLine(item.why)}`)
  if (item.accept !== undefined) parts.push(`accept=${oneLine(item.accept)}`)
  if (item.checks !== undefined && item.checks.length > 0) parts.push(`checks=${focusChecksSummary(item.checks)}`)
  const note = focusDispatchNote(item, dispatch?.get(item.id), source, now.getTime())
  if (note !== "") parts.push(note)
  const refs = (item.blockedBy ?? []).map((ref) => focusRefLine(source, ref, now))
  return `${parts.join(" ")}${refs.length === 0 ? "" : ` blocked_by=${refs.join("；")}`}`
}

function focusRefLine(source: RefSource, ref: BlockedRef, now: Date): string {
  const resolved = resolveRef(source, ref, now.getTime())
  const detail = clipChars(oneLine(resolved.detail), FOCUS_LIST_DETAIL_MAX)
  return `${resolved.kind}:${resolved.id} met=${resolved.met} ${detail}`
}
