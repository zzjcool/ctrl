import { t } from "./i18n.js"
import { request } from "./api.js"
import { callInto, createCardFor, resultInto, setToolOutputOpen } from "./cards.js"
import { renderProse } from "./prose.js"
import { THINKING_LABEL_SETTLED, thinkingBlock } from "./thinking.js"
import { absoluteTime, timeLabel, toDate } from "./time-format.js"
import { paintMessage, userLine } from "./timeline.js"
import { el } from "./web-utils.js"

const JOB_TRANSCRIPT_API = "/api/v1/jobs/"

let transcriptState = null

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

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

function transcriptMaxSeq(turns) {
  let max = null
  for (const turn of turns) {
    for (const entry of turn.entries) {
      if (typeof entry.seq === "number" && Number.isFinite(entry.seq) && (max === null || entry.seq > max)) max = entry.seq
    }
  }
  return max
}

function transcriptRevisionOf(raw) {
  if (typeof raw.revision === "string" && raw.revision !== "") return raw.revision
  const numeric = finiteNumber(raw.revision)
  return numeric === null ? null : String(numeric)
}

export function jobTranscriptOf(detail) {
  const raw = detail && typeof detail === "object" ? detail.transcript : null
  if (raw === null || typeof raw !== "object" || !Array.isArray(raw.turns)) return null
  const turns = []
  for (let at = 0; at < raw.turns.length; at += 1) {
    const turn = transcriptTurnOf(raw.turns[at], at)
    if (turn !== null) turns.push(turn)
  }
  const delta = raw.delta === true
  if (turns.length === 0 && !delta) return null
  const latestSeq = finiteNumber(raw.latestSeq) ?? transcriptMaxSeq(turns)
  return {
    turns,
    hasMore: raw.hasMore === true,
    before: finiteNumber(raw.before),
    totalEntries: finiteNumber(raw.totalEntries),
    totalTurns: finiteNumber(raw.totalTurns),
    latestSeq,
    revision: transcriptRevisionOf(raw),
    delta,
    since: finiteNumber(raw.since),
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
  const turns = Array.isArray(transcript.turns) ? transcript.turns : []
  let entries = 0
  let mark = 0
  let last = null
  for (const turn of turns) {
    mark = (Math.imul(mark, 31) + (finiteNumber(turn.index) ?? 0)) >>> 0
    for (const entry of turn.entries) {
      entries += 1
      last = entry
      const textLength = String(entry.text ?? "").length
      const outputLength = String(entry.output ?? "").length
      const nameLength = typeof entry.name === "string" ? entry.name.length : 0
      mark = (Math.imul(mark, 33) + (finiteNumber(entry.seq) ?? 0) + entry.kind.length * 7 + textLength * 13 + outputLength * 17 + nameLength * 19) >>> 0
    }
  }
  const lastPart = last === null ? "" : `${last.seq}:${last.kind}:${String(last.text ?? "").length}:${String(last.output ?? "").length}`
  return [
    transcript.revision ?? "",
    transcript.latestSeq ?? "",
    transcript.totalEntries ?? "",
    transcript.totalTurns ?? "",
    transcript.hasMore === true ? 1 : 0,
    transcript.before ?? "",
    turns.length,
    entries,
    lastPart,
    mark,
  ].join("|")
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

function transcriptAssistantBody(body, entry, openState) {
  const text = String(entry.text ?? "")
  if (entry.kind === "thinking") {
    const node = thinkingBlock(text, THINKING_LABEL_SETTLED)
    if (openState !== null && openState !== undefined && openState.thinking === true && node.disclosure) node.disclosure.setOpen(true)
    body.append(node.block)
    return
  }
  const prose = el("div", "prose")
  renderProse(prose, text)
  body.append(prose)
}

function transcriptToolBody(body, entry, openState) {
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
  if (openState !== null && openState !== undefined && openState.tool === true) setToolOutputOpen(card.root, true)
  body.append(card.root)
}

function transcriptEntryNode(entry, openState) {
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
  else if (entry.kind === "tool") transcriptToolBody(body, entry, openState)
  else transcriptAssistantBody(body, entry, openState)
  row.append(body, transcriptTimeNode(entry.ts))
  return row
}

function entryKeyOf(turnIndex, entry) {
  return `${turnIndex}:${entry.seq}`
}

function entryStateOf(row) {
  if (row === null || row === undefined) return null
  const thinking = typeof row.querySelector === "function" ? row.querySelector(".thinking") : null
  const thinkingOpen = thinking !== null && thinking !== undefined && thinking.getAttribute("data-disclosure-open") === "true"
  let toolOpen = false
  if (typeof row.querySelectorAll === "function") {
    const cards = row.querySelectorAll(".tool")
    for (const card of cards) {
      const out = card.querySelector(".tool-out")
      if (out !== null && out !== undefined && out.getAttribute("data-disclosure-open") === "true") {
        toolOpen = true
        break
      }
    }
  }
  return { thinking: thinkingOpen, tool: toolOpen }
}

function sameArgs(left, right) {
  if (left === right) return true
  if (left === null || left === undefined || right === null || right === undefined) return false
  if (typeof left !== typeof right) return false
  if (typeof left !== "object") return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  if (Array.isArray(left)) {
    if (left.length !== right.length) return false
    for (let at = 0; at < left.length; at += 1) if (!sameArgs(left[at], right[at])) return false
    return true
  }
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false
    if (!sameArgs(left[key], right[key])) return false
  }
  return true
}

function sameEntry(left, right) {
  if (left === right) return true
  if (left === null || left === undefined || right === null || right === undefined) return false
  return (
    left.seq === right.seq &&
    left.kind === right.kind &&
    left.role === right.role &&
    left.ts === right.ts &&
    left.resultTs === right.resultTs &&
    left.callId === right.callId &&
    left.name === right.name &&
    left.isError === right.isError &&
    left.durationMs === right.durationMs &&
    String(left.text ?? "") === String(right.text ?? "") &&
    String(left.output ?? "") === String(right.output ?? "") &&
    sameArgs(left.args, right.args)
  )
}

function copyTurn(turn) {
  const copy = { index: turn.index, entries: turn.entries.map((entry) => ({ ...entry })) }
  if (turn.ts !== undefined) copy.ts = turn.ts
  if (turn.partial === true) copy.partial = true
  return copy
}

function bindEntry(state, turn, entry, row) {
  const key = entryKeyOf(turn.index, entry)
  state.entryNodes.set(key, row)
  state.entryData.set(key, entry)
}

function unbindEntry(state, turnIndex, entry) {
  const key = entryKeyOf(turnIndex, entry)
  state.entryNodes.delete(key)
  state.entryData.delete(key)
}

function createTurnSection(state, turn, openStates) {
  const section = el("section", "job-turn job-transcript-turn")
  section.dataset.turn = String(turn.index)
  if (turn.partial === true) section.dataset.partial = "true"
  for (const entry of turn.entries) {
    const key = entryKeyOf(turn.index, entry)
    const open = openStates === null || openStates === undefined ? null : openStates.get(key) ?? null
    const row = transcriptEntryNode(entry, open)
    bindEntry(state, turn, entry, row)
    section.append(row)
  }
  return section
}

function updateTurnSection(section, turn) {
  if (!section) return
  section.dataset.turn = String(turn.index)
  if (turn.partial === true) section.dataset.partial = "true"
  else if (section.dataset.partial !== undefined) delete section.dataset.partial
}

function captureOpenStates(state) {
  const open = new Map()
  for (const [key, row] of state.entryNodes) {
    const found = entryStateOf(row)
    if (found !== null && (found.thinking === true || found.tool === true)) open.set(key, found)
  }
  return open
}

function rebuildTranscript(els, state, openStates) {
  state.turnNodes = new Map()
  state.entryNodes = new Map()
  state.entryData = new Map()
  const sections = []
  for (const turn of state.turns) {
    const section = createTurnSection(state, turn, openStates)
    state.turnNodes.set(turn.index, section)
    sections.push(section)
  }
  if (sections.length === 0) els.log.replaceChildren(el("p", "job-detail-line is-empty", t("job.no-output-yet")))
  else els.log.replaceChildren(...sections)
}

function createState(jobId, transcript) {
  const turns = transcript.turns.map(copyTurn)
  return {
    jobId,
    tailKey: transcriptSignature(transcript),
    turns,
    oldestSeq: transcriptFirstSeq(turns),
    hasMore: transcript.hasMore === true,
    before: transcript.before ?? null,
    older: false,
    latestSeq: transcript.latestSeq ?? transcriptMaxSeq(turns),
    revision: transcript.revision ?? null,
    totalEntries: transcript.totalEntries ?? null,
    totalTurns: transcript.totalTurns ?? null,
    turnNodes: new Map(),
    entryNodes: new Map(),
    entryData: new Map(),
  }
}

function applyTranscriptMeta(state, transcript, delta) {
  if (transcript.latestSeq !== null && transcript.latestSeq !== undefined) {
    state.latestSeq = state.latestSeq === null ? transcript.latestSeq : Math.max(state.latestSeq, transcript.latestSeq)
  }
  if (transcript.revision !== null && transcript.revision !== undefined) state.revision = transcript.revision
  if (transcript.totalEntries !== null && transcript.totalEntries !== undefined) state.totalEntries = transcript.totalEntries
  if (transcript.totalTurns !== null && transcript.totalTurns !== undefined) state.totalTurns = transcript.totalTurns
  if (delta !== true) {
    state.hasMore = transcript.hasMore === true
    state.before = transcript.before ?? null
    state.oldestSeq = transcriptFirstSeq(state.turns)
  }
}

function insertNewEntryRow(state, section, turn, entry, row) {
  const key = entryKeyOf(turn.index, entry)
  const index = turn.entries.findIndex((item) => entryKeyOf(turn.index, item) === key)
  for (let at = index + 1; at < turn.entries.length; at += 1) {
    const next = state.entryNodes.get(entryKeyOf(turn.index, turn.entries[at]))
    if (next !== undefined && next !== null && next.parentElement === section) {
      section.insertBefore(row, next)
      return
    }
  }
  section.append(row)
}

function replaceEntryRow(section, oldRow, newRow) {
  section.insertBefore(newRow, oldRow)
  oldRow.remove()
}

function mountAddedTurn(els, state, turn, openStates) {
  const section = createTurnSection(state, turn, openStates)
  state.turnNodes.set(turn.index, section)
  let reference = null
  for (const child of els.log.children) {
    if (child === null || child === undefined || typeof child !== "object") continue
    const rawIndex = child.dataset === undefined ? undefined : child.dataset.turn
    if (rawIndex === undefined) continue
    if (Number(rawIndex) > Number(turn.index)) {
      reference = child
      break
    }
  }
  if (reference !== null) els.log.insertBefore(section, reference)
  else els.log.append(section)
  return section
}

function mergeDeltaModel(state, incomingTurns) {
  const turns = state.turns.map(copyTurn)
  const indexByTurn = new Map(turns.map((turn, at) => [turn.index, at]))
  const addedTurns = []
  const newEntries = []
  const updatedEntries = []
  const touchedTurns = new Set()
  let structural = false
  for (const incoming of incomingTurns) {
    const at = indexByTurn.get(incoming.index)
    if (at === undefined) {
      const last = turns[turns.length - 1]
      if (last !== undefined && incoming.index < last.index) structural = true
      const copy = copyTurn(incoming)
      turns.push(copy)
      indexByTurn.set(copy.index, turns.length - 1)
      addedTurns.push(copy)
      touchedTurns.add(copy.index)
      continue
    }
    const target = turns[at]
    let touched = false
    for (const entry of incoming.entries) {
      const existingAt = target.entries.findIndex((item) => item.seq === entry.seq)
      if (existingAt >= 0) {
        const old = target.entries[existingAt]
        if (!sameEntry(old, entry)) {
          target.entries[existingAt] = { ...entry }
          updatedEntries.push({ turn: target, oldEntry: old, entry: target.entries[existingAt] })
          touched = true
        }
        continue
      }
      let insertAt = target.entries.length
      while (insertAt > 0 && Number(target.entries[insertAt - 1].seq) > Number(entry.seq)) insertAt -= 1
      if (insertAt < target.entries.length) structural = true
      const copy = { ...entry }
      target.entries.splice(insertAt, 0, copy)
      newEntries.push({ turn: target, entry: copy })
      touched = true
    }
    if (incoming.ts !== undefined && target.ts === undefined) target.ts = incoming.ts
    if (touched) touchedTurns.add(target.index)
  }
  return { turns, addedTurns, newEntries, updatedEntries, touchedTurns, structural }
}

function patchDeltaTranscript(els, state, merge, openStates) {
  const addedIndexes = new Set(merge.addedTurns.map((turn) => turn.index))
  if (merge.structural) {
    state.turns = merge.turns
    rebuildTranscript(els, state, openStates)
    return true
  }
  for (const turn of merge.addedTurns) mountAddedTurn(els, state, turn, openStates)
  for (const item of merge.newEntries) {
    const section = state.turnNodes.get(item.turn.index)
    if (section === undefined || addedIndexes.has(item.turn.index)) continue
    const row = transcriptEntryNode(item.entry, null)
    bindEntry(state, item.turn, item.entry, row)
    insertNewEntryRow(state, section, item.turn, item.entry, row)
  }
  for (const item of merge.updatedEntries) {
    const section = state.turnNodes.get(item.turn.index)
    if (section === undefined) continue
    const key = entryKeyOf(item.turn.index, item.oldEntry)
    const oldRow = state.entryNodes.get(key)
    const open = oldRow === undefined ? null : entryStateOf(oldRow)
    const row = transcriptEntryNode(item.entry, open)
    bindEntry(state, item.turn, item.entry, row)
    if (oldRow !== undefined && oldRow.parentElement === section) replaceEntryRow(section, oldRow, row)
    else insertNewEntryRow(state, section, item.turn, item.entry, row)
  }
  for (const turnIndex of merge.touchedTurns) {
    if (addedIndexes.has(turnIndex)) continue
    const turn = merge.turns.find((item) => item.index === turnIndex)
    const section = state.turnNodes.get(turnIndex)
    if (turn !== undefined) updateTurnSection(section, turn)
  }
  state.turns = merge.turns
  return true
}

function reconcileTurnEntries(state, section, oldTurn, turn) {
  const oldByKey = new Map()
  if (oldTurn !== undefined) for (const entry of oldTurn.entries) oldByKey.set(entryKeyOf(turn.index, entry), entry)
  const targetKeys = new Set(turn.entries.map((entry) => entryKeyOf(turn.index, entry)))
  if (oldTurn !== undefined) {
    for (const oldEntry of oldTurn.entries) {
      const key = entryKeyOf(turn.index, oldEntry)
      if (targetKeys.has(key)) continue
      const row = state.entryNodes.get(key)
      if (row !== undefined && row.parentElement === section) row.remove()
      unbindEntry(state, turn.index, oldEntry)
    }
  }
  for (let at = 0; at < turn.entries.length; at += 1) {
    const entry = turn.entries[at]
    const key = entryKeyOf(turn.index, entry)
    const oldEntry = oldByKey.get(key)
    const existing = state.entryNodes.get(key)
    if (existing !== undefined && oldEntry !== undefined && sameEntry(oldEntry, entry) && existing.parentElement === section) continue
    if (existing !== undefined && existing.parentElement === section) {
      const open = entryStateOf(existing)
      const replacement = transcriptEntryNode(entry, open)
      bindEntry(state, turn, entry, replacement)
      replaceEntryRow(section, existing, replacement)
      continue
    }
    const row = transcriptEntryNode(entry, null)
    bindEntry(state, turn, entry, row)
    insertNewEntryRow(state, section, turn, entry, row)
  }
}

function reconcileFullTranscript(els, state, transcript) {
  const targetTurns = transcript.turns.map(copyTurn)
  const targetIndexes = new Map(targetTurns.map((turn, at) => [turn.index, at]))
  const oldByIndex = new Map(state.turns.map((turn) => [turn.index, turn]))
  const existingOrder = []
  for (const child of els.log.children) {
    if (child === null || child === undefined || typeof child !== "object" || child.dataset === undefined) continue
    if (child.dataset.turn === undefined) continue
    const index = Number(child.dataset.turn)
    if (state.turnNodes.has(index) && targetIndexes.has(index)) existingOrder.push(index)
  }
  const targetOrder = targetTurns.map((turn) => turn.index).filter((index) => state.turnNodes.has(index))
  if (existingOrder.length !== targetOrder.length || existingOrder.some((index, at) => index !== targetOrder[at])) {
    const openStates = captureOpenStates(state)
    state.turns = targetTurns
    rebuildTranscript(els, state, openStates)
    return
  }
  const removedTurns = [...state.turnNodes.keys()].filter((index) => !targetIndexes.has(index))
  if (removedTurns.length > 0) {
    for (const index of removedTurns) {
      const section = state.turnNodes.get(index)
      const oldTurn = oldByIndex.get(index)
      if (oldTurn !== undefined) for (const entry of oldTurn.entries) unbindEntry(state, index, entry)
      if (section !== undefined) section.remove()
      state.turnNodes.delete(index)
    }
  }
  for (let at = 0; at < targetTurns.length; at += 1) {
    const turn = targetTurns[at]
    let section = state.turnNodes.get(turn.index)
    if (section === undefined) {
      section = createTurnSection(state, turn, null)
      state.turnNodes.set(turn.index, section)
      const nextTurn = targetTurns[at + 1]
      const nextNode = nextTurn === undefined ? null : state.turnNodes.get(nextTurn.index) ?? null
      if (nextNode !== null && nextNode.parentElement === els.log) els.log.insertBefore(section, nextNode)
      else els.log.append(section)
    } else {
      reconcileTurnEntries(state, section, oldByIndex.get(turn.index), turn)
      updateTurnSection(section, turn)
    }
  }
  state.turns = targetTurns
  if (targetTurns.length === 0) {
    if (els.log.children.length !== 1 || els.log.children[0]?.className !== "job-detail-line is-empty") {
      els.log.replaceChildren(el("p", "job-detail-line is-empty", t("job.no-output-yet")))
    }
  }
}

export function hasJobTranscript() {
  return transcriptState !== null
}

export function jobTranscriptHasMore() {
  return transcriptState === null ? false : transcriptState.hasMore === true
}

export function jobTranscriptLatestSeq() {
  return transcriptState === null ? null : transcriptState.latestSeq
}

export function clearJobTranscript() {
  transcriptState = null
}

export function paintJobTranscript(els, jobId, transcript, stick) {
  if (transcriptState === null || transcriptState.jobId !== jobId) {
    if (transcript.delta === true && transcript.turns.length === 0) return "skip"
    const state = createState(jobId, transcript)
    applyTranscriptMeta(state, transcript, false)
    transcriptState = state
    rebuildTranscript(els, state, null)
    return "rendered"
  }
  const state = transcriptState
  if (transcript.delta === true) {
    applyTranscriptMeta(state, transcript, true)
    if (transcript.turns.length === 0) return "skip"
    const merge = mergeDeltaModel(state, transcript.turns)
    if (merge.addedTurns.length === 0 && merge.newEntries.length === 0 && merge.updatedEntries.length === 0 && !merge.structural) {
      state.tailKey = transcriptSignature({ ...transcript, turns: state.turns })
      return "skip"
    }
    const openStates = merge.structural ? captureOpenStates(state) : null
    patchDeltaTranscript(els, state, merge, openStates)
    state.tailKey = transcriptSignature({ ...transcript, turns: state.turns })
    return "rendered"
  }
  const key = transcriptSignature(transcript)
  if (key === state.tailKey) return "skip"
  const stale = state.older === true
  if (stale) {
    const openStates = captureOpenStates(state)
    state.turns = transcript.turns.map(copyTurn)
    state.older = false
    applyTranscriptMeta(state, transcript, false)
    state.tailKey = key
    rebuildTranscript(els, state, openStates)
    return "stale"
  }
  reconcileFullTranscript(els, state, transcript)
  state.older = false
  applyTranscriptMeta(state, transcript, false)
  state.tailKey = key
  return "rendered"
}

function prefixOlderTurn(state, existing, older, section) {
  const present = new Set(existing.entries.map((entry) => entryKeyOf(existing.index, entry)))
  const additions = []
  for (const entry of older.entries) {
    if (present.has(entryKeyOf(existing.index, entry))) continue
    additions.push({ ...entry })
  }
  if (additions.length === 0) return
  const reference = existing.entries.length === 0 ? null : state.entryNodes.get(entryKeyOf(existing.index, existing.entries[0])) ?? null
  for (const entry of additions) {
    const row = transcriptEntryNode(entry, null)
    bindEntry(state, existing, entry, row)
    if (reference !== null && reference.parentElement === section) section.insertBefore(row, reference)
    else section.append(row)
  }
  existing.entries = [...additions, ...existing.entries]
  if (older.ts !== undefined && existing.ts === undefined) existing.ts = older.ts
  if (older.partial === true) existing.partial = true
  else if (existing.partial === true) delete existing.partial
  updateTurnSection(section, existing)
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
  const existingFirst = state.turns[0] ?? null
  const rest = state.turns.slice(existingFirst === null ? 0 : 1)
  const prependTurns = []
  let mergedFirst = existingFirst === null ? null : copyTurn(existingFirst)
  let firstSection = existingFirst === null ? null : state.turnNodes.get(existingFirst.index) ?? null
  for (const older of page.turns) {
    if (mergedFirst !== null && older.index === mergedFirst.index && firstSection !== null && firstSection !== undefined) {
      prefixOlderTurn(state, mergedFirst, older, firstSection)
      continue
    }
    const copy = copyTurn(older)
    prependTurns.push(copy)
    const section = createTurnSection(state, copy, null)
    state.turnNodes.set(copy.index, section)
    const reference = firstSection ?? null
    if (reference !== null && reference.parentElement === els.log) els.log.insertBefore(section, reference)
    else els.log.append(section)
  }
  if (mergedFirst !== null) state.turns = [...prependTurns, mergedFirst, ...rest]
  else state.turns = prependTurns
  if (page.latestSeq !== null && page.latestSeq !== undefined) {
    state.latestSeq = state.latestSeq === null ? page.latestSeq : Math.max(state.latestSeq, page.latestSeq)
  }
  if (page.revision !== null && page.revision !== undefined) state.revision = page.revision
  if (page.totalEntries !== null && page.totalEntries !== undefined) state.totalEntries = page.totalEntries
  if (page.totalTurns !== null && page.totalTurns !== undefined) state.totalTurns = page.totalTurns
  state.oldestSeq = transcriptFirstSeq(page.turns) ?? state.oldestSeq
  state.hasMore = page.hasMore === true
  state.before = page.before ?? null
  state.older = true
  paintHint(state.hasMore, state.hasMore ? t("job.showing-recent-chat-only") : "")
  els.log.scrollTop = Math.max(0, (Number(els.log.scrollHeight) || 0) - height + top)
  return true
}
