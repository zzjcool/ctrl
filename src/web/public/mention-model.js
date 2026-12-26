import { t } from "./i18n.js"
import { FOCUS_STATE_LABEL } from "./focus-status.js"
import {
  makeFocusQuoteRef,
  makeMessageQuoteRef,
  quotableMessageInfo,
  quoteClip,
  quoteFocusLabel,
  quoteLineText,
  quoteMessageLabel,
} from "./quote-model.js"

const MENTION_LIMIT = 8

const MENTION_GROUP_CAP = 4

const MENTION_PREVIEW_CHARS = 36

const MENTION_ROW_LIMIT = 200

const FOCUS_FINISHED = new Set(["done", "dropped", "failed"])

const ASCII_WORD = /[A-Za-z0-9._%+\-]/u

const WORD_BOUNDARY = /[\s\-_/.,:;，。；：！？、()（）[\]【】「」『』]/u

export function mentionFocusIdFromHash(hash) {
  const match = /^#\/focus\/([^/?#]+)/u.exec(String(hash ?? ""))
  if (!match) return ""
  try {
    return decodeURIComponent(match[1] ?? "")
  } catch {
    return match[1] ?? ""
  }
}

export function mentionContextAt(value, caret, tokens) {
  const text = String(value ?? "")
  const rawCaret = Number(caret)
  const pos = Number.isFinite(rawCaret) ? Math.max(0, Math.min(text.length, Math.trunc(rawCaret))) : text.length
  if (pos <= 0) return null
  const at = text.lastIndexOf("@", pos - 1)
  if (at < 0) return null
  if (at > 0 && (text[at - 1] === "@" || ASCII_WORD.test(text[at - 1]))) return null
  const raw = text.slice(at + 1, pos)
  if (raw.includes("\n") || raw.includes("\r") || raw.includes("@")) return null
  const list = Array.isArray(tokens) ? tokens : []
  for (const token of list) {
    if (!token || typeof token !== "object") continue
    const start = Number(token.start)
    const end = Number(token.end)
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    if (at < end && pos > start) return null
  }
  if (raw !== "" && /\s/u.test(raw)) {
    const match = /^(focus|message)(?:[ \t]+(.*))?$/iu.exec(raw)
    if (match === null) return null
    const mode = match[1].toLowerCase()
    const query = quoteLineText(match[2] ?? "")
    return { start: at, end: pos, raw, query, mode }
  }
  const lower = raw.toLowerCase()
  if (lower === "focus") return { start: at, end: pos, raw, query: "", mode: "focus" }
  if (lower === "message") return { start: at, end: pos, raw, query: "", mode: "message" }
  return { start: at, end: pos, raw, query: raw, mode: "all" }
}

export function mentionMatchScore(text, query) {
  const needle = quoteLineText(query).toLowerCase()
  if (needle === "") return 0
  const hay = quoteLineText(text).toLowerCase()
  if (hay === "") return null
  const at = hay.indexOf(needle)
  if (at < 0) return null
  if (at === 0) return 0
  return WORD_BOUNDARY.test(hay[at - 1]) ? 1 : 2
}

function bestScore(values, query) {
  let best = null
  for (const value of values) {
    const score = mentionMatchScore(value, query)
    if (score === null) continue
    if (best === null || score < best) best = score
  }
  return best
}

function focusTitleOf(item, id) {
  const title = quoteLineText(item.title ?? "")
  if (title !== "") return title
  const lines = String(item.text ?? "").split("\n").map((part) => part.trim())
  const heading = lines.find((part) => part !== "") ?? ""
  return heading !== "" ? heading : id
}

export function mentionFocusCandidates(state, currentFocusId) {
  const pools = []
  if (state && Array.isArray(state.focus)) pools.push(state.focus)
  if (state && Array.isArray(state.focusDoneItems)) pools.push(state.focusDoneItems)
  if (state && state.focusFetched instanceof Map) pools.push([...state.focusFetched.values()])
  const current = String(currentFocusId ?? "").trim()
  const seen = new Set()
  const out = []
  for (const pool of pools) {
    for (const item of pool) {
      if (!item || typeof item !== "object") continue
      const id = String(item.id ?? "").trim()
      if (id === "" || seen.has(id)) continue
      seen.add(id)
      const title = focusTitleOf(item, id)
      const stateKey = typeof item.state === "string" && item.state.trim() !== "" ? item.state.trim() : "open"
      const updatedAt = Date.parse(String(item.updatedAt ?? ""))
      out.push({
        kind: "focus",
        id,
        title,
        label: quoteFocusLabel(title),
        state: stateKey,
        stateLabel: FOCUS_STATE_LABEL[stateKey] || stateKey,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
        finished: FOCUS_FINISHED.has(stateKey),
        current: current !== "" && id === current,
        ref: makeFocusQuoteRef(id, title),
      })
    }
  }
  return out
}

function messageRowText(row, role) {
  const info = quotableMessageInfo(row)
  if (info && typeof info.text === "string") return info.text
  if (!row || typeof row.querySelector !== "function") return ""
  if (role === "user") {
    const line = row.querySelector(".user-text")
    const raw = line && typeof line.textContent === "string" ? line.textContent : ""
    return raw.startsWith("›") ? raw.slice(1).trimStart() : raw.trim()
  }
  const body = row.querySelector(".row-body")
  return body && typeof body.textContent === "string" ? body.textContent.trim() : ""
}

function messageRowTime(row) {
  if (!row || typeof row.querySelector !== "function") return ""
  const node = row.querySelector(".row-time")
  const text = node && typeof node.textContent === "string" ? node.textContent.trim() : ""
  if (text !== "") return text
  const title = node && typeof node.title === "string" ? node.title.trim() : ""
  return title
}

function messageCandidate(row) {
  if (!row || !row.dataset) return null
  const rawSeq = row.dataset.seq
  const seqValue = Number(rawSeq)
  if (!rawSeq || !Number.isFinite(seqValue)) return null
  if (row.classList && typeof row.classList.contains === "function" && row.classList.contains("row-optimistic")) return null
  const seq = Math.trunc(seqValue)
  const role = row.dataset.type === "assistant_message" ? "assistant" : "user"
  const info = quotableMessageInfo(row)
  const text = info && info.seq !== null && Number(info.seq) === seq ? info.text : messageRowText(row, role)
  if (quoteLineText(text) === "") return null
  return {
    kind: "message",
    seq,
    role,
    roleLabel: role === "assistant" ? t("mention-model.assistant") : t("mention-model.me"),
    text,
    label: quoteMessageLabel(text),
    preview: quoteClip(quoteLineText(text), MENTION_PREVIEW_CHARS),
    time: messageRowTime(row),
    ref: makeMessageQuoteRef(seq, role, text),
  }
}

export function mentionMessageCandidates(doc) {
  const host = doc && typeof doc.querySelectorAll === "function" ? doc : typeof document !== "undefined" ? document : null
  if (!host) return []
  const rows = Array.from(host.querySelectorAll("#rows .row[data-type='user_message'], #rows .row[data-type='assistant_message']") ?? [])
  const recent = rows.slice(Math.max(0, rows.length - MENTION_ROW_LIMIT))
  const seen = new Set()
  const out = []
  for (const row of recent) {
    const candidate = messageCandidate(row)
    if (candidate === null || seen.has(candidate.seq)) continue
    seen.add(candidate.seq)
    out.push(candidate)
  }
  return out
}

function focusScore(candidate, query) {
  return bestScore([candidate.title, candidate.id, candidate.stateLabel, candidate.state], query)
}

function messageScore(candidate, query) {
  return bestScore([candidate.text, candidate.label, candidate.roleLabel, candidate.role], query)
}

function compareMentionFocus(left, right, hasQuery) {
  if (hasQuery && left.score !== right.score) return left.score - right.score
  if (left.candidate.current !== right.candidate.current) return left.candidate.current ? -1 : 1
  if (left.candidate.finished !== right.candidate.finished) return left.candidate.finished ? 1 : -1
  if (left.candidate.updatedAt !== right.candidate.updatedAt) return right.candidate.updatedAt - left.candidate.updatedAt
  return left.candidate.id.localeCompare(right.candidate.id)
}

function compareMessage(left, right, hasQuery) {
  if (hasQuery && left.score !== right.score) return left.score - right.score
  if (left.candidate.seq !== right.candidate.seq) return right.candidate.seq - left.candidate.seq
  return left.candidate.text.localeCompare(right.candidate.text)
}

function scoredFocusList(focuses, needle, mode) {
  if (mode === "message") return []
  const out = []
  for (const candidate of focuses) {
    const score = needle === "" ? 0 : focusScore(candidate, needle)
    if (score === null) continue
    out.push({ candidate, score })
  }
  return out.sort((left, right) => compareMentionFocus(left, right, needle !== ""))
}

function scoredMessageList(messages, needle, mode) {
  if (mode === "focus") return []
  const out = []
  for (const candidate of messages) {
    const score = needle === "" ? 0 : messageScore(candidate, needle)
    if (score === null) continue
    out.push({ candidate, score })
  }
  return out.sort((left, right) => compareMessage(left, right, needle !== ""))
}

function fillCounts(focusCount, messageCount, limit) {
  const half = Math.floor(limit / 2)
  let focus = Math.min(focusCount, half)
  let message = Math.min(messageCount, half)
  let remaining = limit - focus - message
  let turn = 0
  while (remaining > 0 && (focus < focusCount || message < messageCount)) {
    if (turn % 2 === 0 && focus < focusCount) {
      focus += 1
      remaining -= 1
    } else if (message < messageCount) {
      message += 1
      remaining -= 1
    } else if (focus < focusCount) {
      focus += 1
      remaining -= 1
    }
    turn += 1
  }
  return { focus, message }
}

export function mentionCandidates(options) {
  const opts = options && typeof options === "object" ? options : {}
  const mode = opts.mode === "focus" || opts.mode === "message" ? opts.mode : "all"
  const needle = quoteLineText(opts.query ?? "").toLowerCase()
  const focusScored = scoredFocusList(Array.isArray(opts.focuses) ? opts.focuses : [], needle, mode)
  const messageScored = scoredMessageList(Array.isArray(opts.messages) ? opts.messages : [], needle, mode)
  let focusItems = focusScored
  let messageItems = messageScored
  if (mode === "focus") {
    focusItems = focusScored.slice(0, MENTION_LIMIT)
    messageItems = []
  } else if (mode === "message") {
    focusItems = []
    messageItems = messageScored.slice(0, MENTION_LIMIT)
  } else {
    const counts = fillCounts(focusScored.length, messageScored.length, MENTION_LIMIT)
    focusItems = focusScored.slice(0, counts.focus)
    messageItems = messageScored.slice(0, counts.message)
  }
  const groups = []
  if (focusItems.length > 0) groups.push({ key: "focus", label: "Focus", items: focusItems.map((entry) => entry.candidate) })
  if (messageItems.length > 0) groups.push({ key: "message", label: t("mention-model.messages"), items: messageItems.map((entry) => entry.candidate) })
  const total = focusScored.length + messageScored.length
  const shown = focusItems.length + messageItems.length
  return { groups, total, shown, hidden: Math.max(0, total - shown), query: needle, mode }
}

export function collectMentionCandidates(state, doc, context, currentFocusId) {
  const focuses = mentionFocusCandidates(state, currentFocusId)
  const messages = mentionMessageCandidates(doc)
  const query = context && typeof context.query === "string" ? context.query : ""
  const mode = context && typeof context.mode === "string" ? context.mode : "all"
  return mentionCandidates({ focuses, messages, query, mode })
}
