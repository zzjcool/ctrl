import { request } from "./api.js"
import { callInto, createCardFor, resultInto, setToolOutputOpen } from "./cards.js"
import { renderProse } from "./prose.js"
import { THINKING_LABEL_SETTLED, thinkingBlock } from "./thinking.js"
import { absoluteTime, timeLabel, toDate } from "./time-format.js"
import { paintMessage, userLine } from "./timeline.js"
import { el } from "./web-utils.js"

const JOB_TRANSCRIPT_API = "/api/v1/jobs/"

let transcriptState = null

function transcriptEntryOf(raw, index) {
  if (raw === null || typeof raw !== "object") return null
  const kind = String(raw.kind ?? "")
  if (kind !== "user" && kind !== "thinking" && kind !== "assistant" && kind !== "tool") return null
  const entry = { ...raw, kind }
  if (typeof entry.seq !== "number" || !Number.isFinite(entry.seq)) entry.seq = index
  if (typeof entry.role !== "string") entry.role = kind === "user" ? "user" : kind === "tool" ? "tool" : "assistant"
  return entry
}

function transcriptTurnOf(raw, index) {
  if (raw === null || typeof raw !== "object" || !Array.isArray(raw.entries)) return null
  const entries = []
  for (let at = 0; at < raw.entries.length; at += 1) {
    const entry = transcriptEntryOf(raw.entries[at], at)
    if (entry !== null) entries.push(entry)
  }
  if (entries.length === 0) return null
  const turn = {
    index: typeof raw.index === "number" && Number.isFinite(raw.index) ? raw.index : index,
    entries,
  }
  if (typeof raw.ts === "string" && raw.ts !== "") turn.ts = raw.ts
  if (raw.partial === true) turn.partial = true
  return turn
}

export function jobTranscriptOf(detail) {
  const raw = detail && typeof detail === "object" ? detail.transcript : null
  if (raw === null || typeof raw !== "object" || !Array.isArray(raw.turns)) return null
  const turns = []
  for (let at = 0; at < raw.turns.length; at += 1) {
    const turn = transcriptTurnOf(raw.turns[at], at)
    if (turn !== null) turns.push(turn)
  }
  if (turns.length === 0) return null
  return {
    turns,
    hasMore: raw.hasMore === true,
    before: typeof raw.before === "number" && Number.isFinite(raw.before) ? raw.before : null,
  }
}

function transcriptFirstSeq(turns) {
  for (const turn of turns) {
    for (const entry of turn.entries) {
      if (typeof entry.seq === "number" && Number.isFinite(entry.seq)) return entry.seq
    }
  }
  return null
}

function transcriptSignature(transcript) {
  return JSON.stringify([transcript.hasMore, transcript.before, transcript.turns])
}

function transcriptRoleText(entry) {
  if (entry.kind === "user") return "user"
  if (entry.kind === "tool") return "tool"
  if (entry.kind === "thinking") return "thinking"
  return "assistant"
}

function transcriptTimeNode(ts) {
  const time = el("time", "row-time")
  const date = toDate(ts)
  if (date === null) return time
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  if (typeof ts === "string" && ts !== "") time.title = absoluteTime(ts)
  return time
}

function transcriptMetaNode(entry) {
  const meta = el("p", "focus-agent-meta job-transcript-meta")
  meta.append(el("span", "focus-agent-sender", transcriptRoleText(entry)))
  if (entry.kind === "tool" && typeof entry.name === "string" && entry.name !== "") {
    meta.append(el("span", "focus-agent-mode", entry.name))
  }
  return meta
}

function transcriptUserBody(body, entry) {
  const text = String(entry.text ?? "")
  if (!paintMessage(body, text, userLine)) body.append(el("p", "user-text", text === "" ? "—" : text))
}

function transcriptAssistantBody(body, entry) {
  const text = String(entry.text ?? "")
  if (entry.kind === "thinking") {
    body.append(thinkingBlock(text, THINKING_LABEL_SETTLED).block)
    return
  }
  const prose = el("div", "prose")
  renderProse(prose, text)
  body.append(prose)
}

function transcriptToolBody(body, entry) {
  const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : "tool"
  const card = createCardFor(name)
  callInto(card, { name, args: entry.args === undefined ? {} : entry.args }, entry.ts)
  if (entry.output !== undefined) {
    resultInto(
      card,
      { name, output: String(entry.output ?? ""), ok: entry.isError !== true },
      entry.resultTs === undefined ? entry.ts : entry.resultTs,
    )
  }
  body.append(card.root)
}

function transcriptEntryNode(entry) {
  const role = transcriptRoleText(entry)
  const rowClass =
    entry.kind === "user"
      ? "row row-user job-transcript-row job-detail-entry"
      : entry.kind === "tool"
        ? "row row-tool job-transcript-row job-detail-entry"
        : "row row-agent job-transcript-row job-detail-entry"
  const row = el("div", rowClass)
  row.dataset.kind = entry.kind
  row.dataset.role = role
  if (typeof entry.seq === "number") row.dataset.seq = String(entry.seq)
  const body = el("div", "row-body")
  body.append(transcriptMetaNode(entry))
  if (entry.kind === "user") transcriptUserBody(body, entry)
  else if (entry.kind === "tool") transcriptToolBody(body, entry)
  else transcriptAssistantBody(body, entry)
  row.append(body, transcriptTimeNode(entry.ts))
  return row
}

function transcriptTurnNode(turn) {
  const section = el("section", "job-turn job-transcript-turn")
  section.dataset.turn = String(turn.index)
  if (turn.partial === true) section.dataset.partial = "true"
  for (const entry of turn.entries) section.append(transcriptEntryNode(entry))
  return section
}

function transcriptOpenTools(root) {
  const open = new Set()
  if (!root || typeof root.querySelectorAll !== "function") return open
  const cards = root.querySelectorAll(".tool")
  for (let index = 0; index < cards.length; index += 1) {
    const details = cards[index].querySelector(".tool-out")
    if (details !== null && details !== undefined && details.getAttribute("data-disclosure-open") === "true") open.add(index)
  }
  return open
}

function transcriptRestoreTools(root, open) {
  if (!open || open.size === 0) return
  const cards = root.querySelectorAll(".tool")
  for (let index = 0; index < cards.length; index += 1) {
    if (open.has(index)) setToolOutputOpen(cards[index], true)
  }
}

function renderTranscriptTurns(els, turns, keepOpen) {
  const open = keepOpen === true ? transcriptOpenTools(els.log) : null
  const nodes = turns.map(transcriptTurnNode)
  if (nodes.length === 0) els.log.replaceChildren(el("p", "job-detail-line is-empty", "(还没有输出)"))
  else els.log.replaceChildren(...nodes)
  if (open !== null) transcriptRestoreTools(els.log, open)
}

export function hasJobTranscript() {
  return transcriptState !== null
}

export function clearJobTranscript() {
  transcriptState = null
}

export function paintJobTranscript(els, jobId, transcript, stick) {
  const key = transcriptSignature(transcript)
  if (transcriptState === null || transcriptState.jobId !== jobId) {
    transcriptState = {
      jobId,
      tailKey: key,
      turns: transcript.turns,
      oldestSeq: transcriptFirstSeq(transcript.turns),
      hasMore: transcript.hasMore,
      older: false,
    }
    renderTranscriptTurns(els, transcript.turns, true)
    return "rendered"
  }
  const state = transcriptState
  const changed = key !== state.tailKey
  if (!changed) {
    if (stick === true && state.older === false) els.log.scrollTop = els.log.scrollHeight
    return "skip"
  }
  const stale = state.older
  state.tailKey = key
  state.turns = transcript.turns
  state.oldestSeq = transcriptFirstSeq(transcript.turns)
  state.hasMore = transcript.hasMore
  state.older = false
  renderTranscriptTurns(els, transcript.turns, true)
  return stale ? "stale" : "rendered"
}

function mergeTranscriptTurns(older, current) {
  const merged = older.map((turn) => ({ ...turn, entries: [...turn.entries] }))
  for (const turn of current) {
    const last = merged[merged.length - 1]
    if (last !== undefined && last.index === turn.index) {
      last.entries.push(...turn.entries)
      if (last.ts === undefined && turn.ts !== undefined) last.ts = turn.ts
      if (turn.partial !== true) delete last.partial
      continue
    }
    merged.push({ ...turn, entries: [...turn.entries] })
  }
  return merged
}

export async function loadEarlierJobTranscript(els, jobId, paintHint) {
  const state = transcriptState
  if (state === null || state.jobId !== jobId || !state.hasMore || state.oldestSeq === null) return false
  const before = state.oldestSeq
  const detail = await request(JOB_TRANSCRIPT_API + encodeURIComponent(jobId) + "?transcriptBefore=" + before, {})
  if (transcriptState !== state || state.jobId !== jobId) return false
  const page = jobTranscriptOf(detail)
  if (page === null) return false
  const height = Number(els.log.scrollHeight) || 0
  const top = Number(els.log.scrollTop) || 0
  state.turns = mergeTranscriptTurns(page.turns, state.turns)
  state.oldestSeq = transcriptFirstSeq(page.turns) ?? state.oldestSeq
  state.hasMore = page.hasMore === true
  state.older = true
  renderTranscriptTurns(els, state.turns, false)
  paintHint(state.hasMore, state.hasMore ? "只显示最近的对话" : "")
  els.log.scrollTop = Math.max(0, (Number(els.log.scrollHeight) || 0) - height + top)
  return true
}
