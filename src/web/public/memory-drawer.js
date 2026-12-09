import { MEMORIES_API, MEMORY_LIMIT, MEMORY_OPS_API, MEMORY_PROPOSALS_API } from "./constants.js"
import { messageOf, request, toast } from "./api.js"
import { state, els } from "./store.js"
import { absoluteTime, timeAgo } from "./time-format.js"
import { el, oneLine, retryButton } from "./web-utils.js"
import { skeletonLine } from "./skeleton.js"

const MEMORY_ACTIVE_STATES = new Set(["raw", "live"])

const MEMORY_STATE_TEXT = {
  raw: "未整理",
  live: "已整理",
  merged: "已合并",
  superseded: "已被取代",
  retired: "已退休",
  deleted: "已删除",
}

const opsFor = new Map()

const opsExpanded = new Set()

const opsError = new Map()

const proposalView = { list: [], error: "", pending: 0 }

const pasteNote = { section: "", text: "" }

let wiring = null

let armedDelete = ""

export const ARMED_DELETE_MS = 5000

let armedDeleteTimer = 0

function timerHost() {
  return typeof window !== "undefined" ? window : globalThis
}

export function clearArmedDelete() {
  armedDelete = ""
  if (armedDeleteTimer !== 0) timerHost().clearTimeout(armedDeleteTimer)
  armedDeleteTimer = 0
}

function armDelete(id) {
  clearArmedDelete()
  armedDelete = id
  armedDeleteTimer = timerHost().setTimeout(() => {
    armedDeleteTimer = 0
    armedDelete = ""
    renderMemories()
  }, ARMED_DELETE_MS)
}

const refreshers = { refreshMemories: () => false, refreshPanel: () => false }

export function memoryStateText(stateName) {
  if (typeof stateName !== "string" || stateName === "") return ""
  return MEMORY_STATE_TEXT[stateName] ?? stateName
}

function memoryStateChip(memory) {
  const label = memoryStateText(memory.state)
  if (label === "") return null
  const chip = el("span", "memory-flag", label)
  chip.title = `state: ${String(memory.state)}`
  return chip
}

function memoryPinButton(memory) {
  const pinned = memory.pinned === true
  const pin = el("button", "memory-pin", pinned ? "已标记" : "标记")
  pin.type = "button"
  pin.setAttribute("aria-pressed", pinned ? "true" : "false")
  pin.title = pinned ? "取消标记：不再把它标为重要" : "标记为重要，供压缩时参考"
  pin.addEventListener("click", () => void toggleMemoryPin(memory))
  return pin
}

function reasonText(reason) {
  if (!reason || typeof reason !== "object") return ""
  const op = typeof reason.op === "string" ? reason.op : ""
  const note = typeof reason.note === "string" ? reason.note : ""
  const evidence = Array.isArray(reason.evidence) ? reason.evidence.filter((id) => typeof id === "string") : []
  const head = [op, note].filter((part) => part !== "").join(" · ")
  const tail = evidence.length === 0 ? "" : `（证据 ${evidence.join(", ")}）`
  return `${head}${tail}`
}

function memoryNoteEl(memory) {
  const parts = []
  if (typeof memory.intoId === "string" && memory.intoId !== "") parts.push(`→ ${memory.intoId}`)
  const reason = reasonText(memory.reason)
  if (reason !== "") parts.push(reason)
  if (parts.length === 0) return null
  return el("p", "memory-note", parts.join(" · "))
}

function memoryOpsEl(memory) {
  if (!opsExpanded.has(memory.id)) return null
  const list = el("ul", "memory-ops")
  const failure = opsError.get(memory.id)
  if (failure !== undefined) {
    list.appendChild(el("li", "memory-op", `读不到操作历史：${failure}`))
    return list
  }
  const ops = opsFor.get(memory.id)
  if (ops === undefined) {
    list.appendChild(el("li", "memory-op", "正在读操作历史…"))
    return list
  }
  if (ops.length === 0) {
    list.appendChild(el("li", "memory-op", "还没有操作碰过这条记忆"))
    return list
  }
  for (const op of ops) list.appendChild(memoryOpEl(op))
  return list
}

function memoryOpEl(op) {
  const item = el("li", "memory-op")
  item.dataset.accepted = op.accepted === true ? "true" : "false"
  item.dataset.opId = op.id
  const head = el("div", "memory-op-head")
  head.appendChild(el("span", "memory-kind", op.op))
  head.appendChild(el("span", "memory-time", `${op.actor} · ${timeAgo(op.at)}`))
  if (op.rolledBackAt !== null && op.rolledBackAt !== undefined) head.appendChild(el("span", "memory-flag", "已回滚"))
  else if (op.accepted !== true) head.appendChild(el("span", "memory-flag", "被拒"))
  if (op.rollbackable === true) {
    const undo = el("button", "memory-op-rollback", "回滚")
    undo.type = "button"
    undo.dataset.opId = op.id
    undo.title = "把这一步留下的改动按 before 快照还原（人工操作，审计记 human）"
    head.appendChild(undo)
  }
  item.appendChild(head)
  const reason = typeof op.rejectReason === "string" ? op.rejectReason : ""
  if (reason !== "") item.appendChild(el("p", "memory-note", reason))
  return item
}

export function memoryItemEl(memory) {
  const row = el("li", "memory-item")
  row.dataset.id = memory.id
  row.dataset.state = String(memory.state ?? "")
  row.dataset.active = MEMORY_ACTIVE_STATES.has(memory.state) ? "true" : "false"
  row.dataset.pinned = memory.pinned === true ? "true" : "false"

  const head = el("div", "memory-head")
  head.appendChild(el("span", "memory-kind", memory.kind))
  const chip = memoryStateChip(memory)
  if (chip !== null) head.appendChild(chip)
  const when = memory.createdAt
  const time = el("span", "memory-time", when ? timeAgo(when) : "")
  if (when) time.title = absoluteTime(when)
  head.appendChild(time)
  if (memory.importance !== null) head.appendChild(el("span", "memory-imp", memory.importance.toFixed(2)))
  head.appendChild(memoryPinButton(memory))

  const history = el("button", "memory-history", opsExpanded.has(memory.id) ? "收起" : "历史")
  history.type = "button"
  history.dataset.id = memory.id
  history.setAttribute("aria-label", `看这条记忆的操作历史：${oneLine(memory.text).slice(0, 40)}`)
  head.appendChild(history)

  const del = el("button", "memory-del", armedDelete === memory.id ? "确认删除" : "删除")
  del.type = "button"
  del.setAttribute("aria-label", `删除这条记忆：${oneLine(memory.text).slice(0, 40)}`)
  head.appendChild(del)

  row.append(head, el("p", "memory-text", memory.text))
  const note = memoryNoteEl(memory)
  if (note !== null) row.appendChild(note)
  const ops = memoryOpsEl(memory)
  if (ops !== null) row.appendChild(ops)
  return row
}

export function applyPinnedMemory(memory, data, pinned) {
  const row = data && typeof data.memory === "object" && data.memory ? data.memory : null
  memory.pinned = row !== null && typeof row.pinned === "boolean" ? row.pinned : pinned
  if (row !== null && typeof row.state === "string" && row.state.trim() !== "") memory.state = row.state.trim()
}

export async function toggleMemoryPin(memory) {
  const pinned = memory.pinned !== true
  try {
    const data = await request(`${MEMORIES_API}/${encodeURIComponent(memory.id)}`, { method: "PATCH", body: { pinned } })
    applyPinnedMemory(memory, data, pinned)
  } catch (error) {
    state.memoriesError = `钉不住这条记忆：${messageOf(error)}`
  }
  renderMemories()
}

const MEMORY_SKELETON_ROWS = [
  { pinned: true, lines: 2 },
  { pinned: false, lines: 1 },
  { pinned: false, lines: 2 },
  { pinned: false, lines: 1 },
]

function memorySkeletonRow(spec) {
  const row = el("li", "memory-item memory-skeleton")
  row.dataset.pinned = spec.pinned ? "true" : "false"
  const head = el("div", "memory-head")
  const kind = el("span", "memory-kind")
  kind.appendChild(skeletonLine())
  const time = el("span", "memory-time")
  time.appendChild(skeletonLine())
  head.append(kind, time)
  row.appendChild(head)
  for (let index = 0; index < spec.lines; index += 1) {
    const line = el("p", "memory-text")
    line.appendChild(skeletonLine())
    row.appendChild(line)
  }
  return row
}

function memorySkeleton() {
  const rows = MEMORY_SKELETON_ROWS.map(memorySkeletonRow)
  rows[0].appendChild(el("span", "skeleton-label", "正在读记忆"))
  return rows
}

function retryMemories() {
  state.memoriesError = ""
  renderMemories()
  void refreshers.refreshMemories()
}

function memoryRetryButton() {
  const retry = el("button", "ui-retry", "重试")
  retry.type = "button"
  retry.title = "再读一次记忆列表"
  retry.addEventListener("click", retryMemories)
  return retry
}

export function renderMemories() {
  const list = state.memories
  els.memoryList.replaceChildren()
  const loading = !state.memoriesLoaded && state.memoriesError === ""
  if (loading) els.memoryList.append(...memorySkeleton())
  else for (const memory of list) els.memoryList.appendChild(memoryItemEl(memory))

  const active = list.filter((memory) => MEMORY_ACTIVE_STATES.has(memory.state)).length
  const parts = []
  if (state.memoriesLoaded) {
    parts.push(active === list.length ? `${active} 条` : `${active} 条 · ${list.length - active} 条非活跃`)
    if (list.length >= MEMORY_LIMIT) parts.push(`一次最多 ${MEMORY_LIMIT} 条，搜一下能找更多`)
  }
  els.drawerSum.textContent = parts.join(" · ")
  els.memoryEmpty.hidden = !(state.memoriesLoaded && !state.memoriesError && list.length === 0)
  els.memoryError.hidden = !state.memoriesError
  if (state.memoriesError) els.memoryError.replaceChildren(el("span", null, state.memoriesError), memoryRetryButton())
}

async function deleteMemory(id) {
  const memory = state.memories.find((entry) => entry.id === id)
  const preview = oneLine(memory ? memory.text : "").slice(0, 80) || id
  if (armedDelete !== id) {
    armDelete(id)
    renderMemories()
    toast(`再点一次删除「${preview}」：永久删除，不能恢复`)
    return
  }
  clearArmedDelete()
  try {
    await request(`${MEMORIES_API}/${encodeURIComponent(id)}`, { method: "DELETE" })
    state.memories = state.memories.filter((entry) => entry.id !== id)
    renderMemories()
    void refreshers.refreshMemories()
    refreshers.refreshPanel(true)
  } catch (error) {
    toast(`删除失败：${messageOf(error)}`)
  }
}

async function loadOps(id) {
  try {
    const data = await request(`${MEMORIES_API}/${encodeURIComponent(id)}/ops`)
    opsFor.set(id, Array.isArray(data && data.ops) ? data.ops : [])
    opsError.delete(id)
  } catch (error) {
    opsError.set(id, messageOf(error))
  }
  renderMemories()
}

export async function toggleMemoryOps(id) {
  if (opsExpanded.has(id)) {
    opsExpanded.delete(id)
    renderMemories()
    return
  }
  opsExpanded.add(id)
  opsError.delete(id)
  renderMemories()
  await loadOps(id)
}

function rollbackToast(rollback) {
  const replayed = rollback === null ? 0 : Number(rollback.replayed ?? 0)
  if (rollback !== null && rollback.ok === false) {
    const reason = typeof rollback.reason === "string" && rollback.reason !== "" ? rollback.reason : "服务端没有给出原因"
    return `回滚只做了一半：${reason}`
  }
  return `回滚完成：重放 ${replayed} 个操作`
}

export async function rollbackMemoryOp(memoryId, opId) {
  try {
    const data = await request(`${MEMORY_OPS_API}/${encodeURIComponent(opId)}/rollback`, { method: "POST", body: {} })
    const rollback = data && typeof data.rollback === "object" && data.rollback ? data.rollback : null
    toast(rollbackToast(rollback))
  } catch (error) {
    toast(`回滚失败：${messageOf(error)}`)
  }
  opsFor.delete(memoryId)
  opsError.delete(memoryId)
  opsExpanded.add(memoryId)
  await loadOps(memoryId)
  void refreshers.refreshMemories()
}

function proposalHead(proposal) {
  const head = el("div", "memory-head")
  head.appendChild(el("span", "memory-kind", proposal.op))
  head.appendChild(el("span", "memory-time", `${proposal.actor} · ${timeAgo(proposal.at)}`))
  head.appendChild(el("span", "memory-flag", "待批"))
  return head
}

function pasteBlock(lead, paste) {
  const wrap = el("div", "memory-paste")
  if (typeof lead === "string" && lead !== "") wrap.appendChild(el("p", "memory-note", lead))
  if (typeof paste.section === "string" && paste.section !== "") wrap.appendChild(el("p", "memory-note", `section: ${paste.section}`))
  wrap.appendChild(el("pre", "memory-paste-text is-mono", paste.text))
  return wrap
}

function proposalPasteEl(paste) {
  const wrap = pasteBlock("", paste)
  wrap.appendChild(el("p", "memory-note", "AGENTS.md 属于人：这段要手工粘进 AGENTS.md，agent 不会替你写"))
  return wrap
}

function proposalEl(proposal) {
  const item = el("li", "memory-proposal")
  item.dataset.id = proposal.id
  item.appendChild(proposalHead(proposal))
  const targets = Array.isArray(proposal.targets) ? proposal.targets : []
  const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
  if (targets.length > 0) item.appendChild(el("p", "memory-note", `目标：${targets.join(", ")}`))
  if (evidence.length > 0) item.appendChild(el("p", "memory-note", `证据：${evidence.join(", ")}`))
  if (proposal.paste !== null && proposal.paste !== undefined) item.appendChild(proposalPasteEl(proposal.paste))
  const actions = el("div", "memory-proposal-actions")
  const approve = el("button", "memory-approve", "批准")
  approve.type = "button"
  approve.dataset.id = proposal.id
  const reject = el("button", "memory-reject", "拒绝")
  reject.type = "button"
  reject.dataset.id = proposal.id
  actions.append(approve, reject)
  item.appendChild(actions)
  return item
}

export function renderMemoryProposals() {
  const host = els.memoryProposals
  if (!host) return
  host.replaceChildren()
  const blocks = []
  if (pasteNote.text !== "") {
    blocks.push(pasteBlock("已批准，把下面的内容手工粘进 AGENTS.md：", pasteNote))
  }
  if (proposalView.error !== "") {
    const line = el("p", "memory-note", `拉不到提案：${proposalView.error}`)
    line.appendChild(retryButton(() => void refreshMemoryProposals()))
    blocks.push(line)
  }
  const list = el("ul", "memory-proposal-list")
  for (const proposal of proposalView.list) list.appendChild(proposalEl(proposal))
  blocks.push(list)
  host.append(...blocks)
  host.hidden = pasteNote.text === "" && proposalView.error === "" && proposalView.list.length === 0 && proposalView.pending === 0
}

export async function refreshMemoryProposals() {
  try {
    const data = await request(`${MEMORY_PROPOSALS_API}?status=pending`)
    proposalView.list = Array.isArray(data && data.proposals) ? data.proposals : []
    proposalView.pending = typeof data.pending === "number" && Number.isFinite(data.pending) ? data.pending : proposalView.list.length
    proposalView.error = ""
  } catch (error) {
    proposalView.error = messageOf(error)
  }
  renderMemoryProposals()
}

function proposalStatusWords(status) {
  if (status === "approved") return "已批准"
  if (status === "rejected") return "已拒绝"
  return "待批"
}

function decidedToast(data, action) {
  const status = data && typeof data.proposal === "object" && data.proposal && typeof data.proposal.status === "string" ? data.proposal.status : ""
  if (data && data.alreadyDecided === true) return `提案${proposalStatusWords(status)}，没有重复执行`
  return action === "approve" ? "提案已批准" : "提案已拒绝"
}

export async function decideProposal(id, action) {
  try {
    const data = await request(`${MEMORY_PROPOSALS_API}/${encodeURIComponent(id)}/${action}`, { method: "POST", body: {} })
    const paste = data && typeof data.paste === "object" && data.paste ? data.paste : null
    if (action === "approve" && paste !== null && typeof paste.text === "string" && paste.text !== "") {
      pasteNote.text = paste.text
      pasteNote.section = typeof paste.section === "string" ? paste.section : ""
    }
    toast(decidedToast(data, action))
    proposalView.list = proposalView.list.filter((proposal) => proposal.id !== id)
    if (data === null || data === undefined || data.alreadyDecided !== true) {
      proposalView.pending = Math.max(0, proposalView.pending - 1)
    }
    renderMemoryProposals()
  } catch (error) {
    toast(action === "approve" ? `批准失败：${messageOf(error)}` : `拒绝失败：${messageOf(error)}`)
    void refreshMemoryProposals()
  }
  void refreshers.refreshMemories()
}

function memoryRowClick(target) {
  if (!(target instanceof Element)) return false
  const del = target.closest("button.memory-del")
  const row = del === null ? null : target.closest("li.memory-item")
  if (del !== null) {
    if (row && row.dataset.id) void deleteMemory(row.dataset.id)
    return true
  }
  const history = target.closest("button.memory-history")
  if (history !== null) {
    const owner = target.closest("li.memory-item")
    if (owner && owner.dataset.id) void toggleMemoryOps(owner.dataset.id)
    return true
  }
  const undo = target.closest("button.memory-op-rollback")
  if (undo === null) return false
  const owner = target.closest("li.memory-item")
  const opId = undo.dataset.opId
  if (owner && owner.dataset.id && opId) void rollbackMemoryOp(owner.dataset.id, opId)
  return true
}

function proposalClick(target) {
  if (!(target instanceof Element)) return false
  const approve = target.closest("button.memory-approve")
  const reject = approve === null ? target.closest("button.memory-reject") : null
  if (approve === null && reject === null) return false
  const pressed = approve ?? reject
  const id = pressed === null ? undefined : pressed.dataset.id
  if (id) void decideProposal(id, approve === null ? "reject" : "approve")
  return true
}

export function wireMemoryDrawer(host) {
  if (wiring !== null) return false
  if (host && typeof host.refreshMemories === "function") refreshers.refreshMemories = host.refreshMemories
  if (host && typeof host.refreshPanel === "function") refreshers.refreshPanel = host.refreshPanel
  const rows = (event) => {
    memoryRowClick(event.target)
  }
  const proposals = (event) => {
    proposalClick(event.target)
  }
  els.memoryList.addEventListener("click", rows)
  if (els.memoryProposals) els.memoryProposals.addEventListener("click", proposals)
  wiring = { rows, proposals }
  return true
}

export function __resetMemoryDrawerForTests() {
  opsFor.clear()
  opsExpanded.clear()
  opsError.clear()
  proposalView.list = []
  proposalView.error = ""
  proposalView.pending = 0
  pasteNote.text = ""
  pasteNote.section = ""
  clearArmedDelete()
  if (wiring !== null) {
    els.memoryList.removeEventListener("click", wiring.rows)
    if (els.memoryProposals) els.memoryProposals.removeEventListener("click", wiring.proposals)
    wiring = null
  }
  refreshers.refreshMemories = () => false
  refreshers.refreshPanel = () => false
}
