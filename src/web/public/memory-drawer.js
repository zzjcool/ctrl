import { t, onLocaleChange } from "./i18n.js"
import { MEMORIES_API, MEMORY_LIMIT, MEMORY_OPS_API } from "./constants.js"
import { messageOf, request, toast } from "./api.js"
import { state, els } from "./store.js"
import { absoluteTime, timeAgo } from "./time-format.js"
import { el, oneLine, retryButton, setBusy } from "./web-utils.js"
import { clearLoading, fitSkeletonList, markLoading } from "./skeleton.js"
import { memorySkeletonRowAt, memorySkeletonRows, memoryWriteSkeletonNodes } from "./memory-skeleton.js"

const MEMORY_ACTIVE_STATES = new Set(["raw", "live"])

let MEMORY_STATE_TEXT = {
  raw: t("memory.raw"),
  live: t("memory.consolidated"),
  merged: t("memory.merged"),
  superseded: t("memory.superseded"),
  retired: t("memory.retired"),
  deleted: t("memory.deleted"),
  pointer: t("memory.pointer"),
}
onLocaleChange(() => { MEMORY_STATE_TEXT = {
  raw: t("memory.raw"),
  live: t("memory.consolidated"),
  merged: t("memory.merged"),
  superseded: t("memory.superseded"),
  retired: t("memory.retired"),
  deleted: t("memory.deleted"),
  pointer: t("memory.pointer"),
} })

const opsFor = new Map()

const opsExpanded = new Set()

const opsError = new Map()

const writesView = { list: [], error: "", loading: false }

const writesDiff = new Set()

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
  const pin = el("button", "memory-pin", pinned ? t("memory.pinned") : t("memory.pin"))
  pin.type = "button"
  pin.setAttribute("aria-pressed", pinned ? "true" : "false")
  pin.title = pinned ? t("memory.unpin-no-longer-mark-as-important") : t("memory.mark-as-important")
  pin.addEventListener("click", () => {
    setBusy(pin, true)
    void toggleMemoryPin(memory).finally(() => setBusy(pin, false))
  })
  return pin
}

function memoryDeleteButton(memory) {
  const purged = memory.state === "deleted"
  const armed = armedDelete === memory.id
  const label = purged ? (armed ? t("memory.confirm-permanent-delete") : t("memory.delete-permanently")) : armed ? t("capabilities.delete") : t("capabilities.delete-2")
  const del = el("button", "memory-del", label)
  del.type = "button"
  del.title = purged ? t("memory.permanently-delete-this-tombstone-from-the-s") : t("memory.move-to-tombstone-original-text-is-kept-and")
  del.setAttribute("aria-label", t("format.colon", [label, oneLine(memory.text).slice(0, 40)]))
  return del
}

function reasonText(reason) {
  if (!reason || typeof reason !== "object") return ""
  const op = typeof reason.op === "string" ? reason.op : ""
  const note = typeof reason.note === "string" ? reason.note : ""
  const evidence = Array.isArray(reason.evidence) ? reason.evidence.filter((id) => typeof id === "string") : []
  const head = [op, note].filter((part) => part !== "").join(" · ")
  const tail = evidence.length === 0 ? "" : t("memory.evidence-0", [evidence.join(", ")])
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
    list.appendChild(el("li", "memory-op", t("memory.failed-to-load-operation-history-0", [failure])))
    return list
  }
  const ops = opsFor.get(memory.id)
  if (ops === undefined) {
    list.appendChild(el("li", "memory-op", t("memory.loading-operation-history")))
    return list
  }
  if (ops.length === 0) {
    list.appendChild(el("li", "memory-op", t("memory.no-operations-have-touched-this-memory-yet")))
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
  if (op.rolledBackAt !== null && op.rolledBackAt !== undefined) head.appendChild(el("span", "memory-flag", t("memory.rolled-back")))
  else if (op.accepted !== true) head.appendChild(el("span", "memory-flag", t("memory.rejected")))
  if (op.rollbackable === true) {
    const undo = el("button", "memory-op-rollback", t("memory.roll-back"))
    undo.type = "button"
    undo.dataset.opId = op.id
    undo.title = t("memory.restore-this-step-s-changes-from-the-before")
    head.appendChild(undo)
  }
  item.appendChild(head)
  const reason = typeof op.rejectReason === "string" ? op.rejectReason : ""
  if (reason !== "") item.appendChild(el("p", "memory-note", reason))
  return item
}

function memoryPointerItemEl(memory) {
  const row = el("li", "memory-item")
  const state = typeof memory.state === "string" && memory.state !== "" ? memory.state : "live"
  row.dataset.id = memory.id
  row.dataset.state = state
  row.dataset.active = "true"
  row.dataset.pinned = memory.pinned === true ? "true" : "false"
  row.dataset.pointer = "true"
  const head = el("div", "memory-head")
  head.appendChild(el("span", "memory-kind", "pointer"))
  const when = memory.createdAt
  const time = el("span", "memory-time", when ? timeAgo(when) : "")
  if (when) time.title = absoluteTime(when)
  head.appendChild(time)
  head.appendChild(memoryPinButton(memory))
  head.appendChild(memoryDeleteButton(memory))
  const note = typeof memory.note === "string" ? memory.note : typeof memory.text === "string" ? memory.text : ""
  const refs = Array.isArray(memory.refs) ? memory.refs.filter((ref) => typeof ref === "number") : []
  const tags = Array.isArray(memory.tags) ? memory.tags.filter((tag) => typeof tag === "string") : []
  row.append(head, el("p", "memory-text", note))
  row.appendChild(el("p", "memory-note memory-refs", `refs: ${refs.length === 0 ? "-" : refs.join(", ")}`))
  if (tags.length > 0) row.appendChild(el("p", "memory-note memory-tags", `tags: ${tags.join(", ")}`))
  return row
}

export function memoryItemEl(memory) {
  if (memory.kind === "pointer" || memory.pointer === true) return memoryPointerItemEl(memory)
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

  const history = el("button", "memory-history", opsExpanded.has(memory.id) ? t("focus.collapse") : t("memory.history"))
  history.type = "button"
  history.dataset.id = memory.id
  history.setAttribute("aria-label", t("memory.view-operation-history-for-this-memory-0", [oneLine(memory.text).slice(0, 40)]))
  head.appendChild(history)

  head.appendChild(memoryDeleteButton(memory))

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
    state.memoriesError = t("memory.failed-to-pin-this-memory-0", [messageOf(error)])
  }
  renderMemories()
}

function memoryPanel() {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return null
  return document.getElementById("memory-panel")
}

function retryMemories() {
  state.memoriesError = ""
  renderMemories()
  void refreshers.refreshMemories()
}

function memoryRetryButton() {
  const retry = el("button", "ui-retry", t("boot.retry"))
  retry.type = "button"
  retry.title = t("memory.reload-memory-list")
  retry.addEventListener("click", retryMemories)
  return retry
}

export function renderMemories() {
  const list = state.memories
  const panel = memoryPanel()
  els.memoryList.replaceChildren()
  clearLoading(panel)
  const loading = !state.memoriesLoaded && state.memoriesError === ""
  const searching = state.memoriesLoading === true && state.memoriesLoaded && state.memoriesError === ""
  if (loading) {
    els.memoryList.append(...memorySkeletonRows())
    fitSkeletonList(els.memoryList, () => memorySkeletonRowAt(els.memoryList.childElementCount), { min: 4, max: 24 })
    markLoading(panel, t("memory.loading-memory"))
  } else {
    for (const memory of list) els.memoryList.appendChild(memoryItemEl(memory))
    if (searching) {
      const rows = memorySkeletonRows()
      els.memoryList.append(...(list.length === 0 ? rows.slice(0, 3) : rows.slice(0, 1)))
      markLoading(panel, oneLine(state.drawerQuery) === "" ? t("memory.loading-memory") : t("memory.searching-memory"))
    }
  }

  const active = list.filter((memory) => MEMORY_ACTIVE_STATES.has(memory.state)).length
  const parts = []
  if (state.memoriesLoaded) {
    parts.push(active === list.length ? t("focus.0-items-2", [active]) : t("memory.0-items-1-inactive", [active, list.length - active]))
    if (list.length >= MEMORY_LIMIT) parts.push(t("memory.showing-up-to-0-search-to-find-more", [MEMORY_LIMIT]))
  }
  if (searching) parts.push(oneLine(state.drawerQuery) === "" ? t("memory.loading-memory-2") : t("memory.searching-memory-2"))
  els.drawerSum.textContent = parts.join(" · ")
  els.memoryEmpty.hidden = !(state.memoriesLoaded && !state.memoriesError && state.memoriesLoading !== true && list.length === 0)
  els.memoryError.hidden = !state.memoriesError
  if (state.memoriesError) els.memoryError.replaceChildren(el("span", null, state.memoriesError), memoryRetryButton())
}

async function deleteMemory(id) {
  const memory = state.memories.find((entry) => entry.id === id)
  const preview = oneLine(memory ? memory.text : "").slice(0, 80) || id
  const purged = memory !== undefined && memory.state === "deleted"
  const pointer = memory !== undefined && (memory.kind === "pointer" || memory.pointer === true)
  if (armedDelete !== id) {
    armDelete(id)
    renderMemories()
    toast(
      pointer
        ? t("memory.click-again-to-delete-pointer-0", [preview])
        : purged
          ? t("memory.click-again-to-permanently-delete-0-physical", [preview])
          : t("memory.click-again-to-delete-0-moves-it-to-tombston", [preview]),
    )
    return
  }
  clearArmedDelete()
  try {
    await request(`${MEMORIES_API}/${encodeURIComponent(id)}${purged ? "/purge" : ""}`, { method: "DELETE" })
    if (purged || pointer) state.memories = state.memories.filter((entry) => entry.id !== id)
    renderMemories()
    toast(pointer ? t("memory.deleted-pointer-0", [preview]) : purged ? t("memory.permanently-deleted-0", [preview]) : t("memory.moved-to-tombstones-can-be-undone"))
    void refreshers.refreshMemories()
    void refreshMemoryWrites()
    refreshers.refreshPanel(true)
  } catch (error) {
    toast(t("memory.0-failed-1", [purged ? t("memory.delete-permanently") : t("capabilities.delete-2"), messageOf(error)]))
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

function rollbackToast(rollback, verb = t("memory.roll-back")) {
  const replayed = rollback === null ? 0 : Number(rollback.replayed ?? 0)
  if (rollback !== null && rollback.ok === false) {
    const reason = typeof rollback.reason === "string" && rollback.reason !== "" ? rollback.reason : t("memory.no-reason-provided-by-the-server")
    return t("memory.0-partially-completed-1", [verb, reason])
  }
  return t("memory.0-complete-replayed-1-operations", [verb, replayed])
}

export async function rollbackMemoryOp(memoryId, opId) {
  try {
    const data = await request(`${MEMORY_OPS_API}/${encodeURIComponent(opId)}/rollback`, { method: "POST", body: {} })
    const rollback = data && typeof data.rollback === "object" && data.rollback ? data.rollback : null
    toast(rollbackToast(rollback))
  } catch (error) {
    toast(t("memory.rollback-failed-0", [messageOf(error)]))
  }
  opsFor.delete(memoryId)
  opsError.delete(memoryId)
  opsExpanded.add(memoryId)
  await loadOps(memoryId)
  void refreshers.refreshMemories()
  void refreshMemoryWrites()
}

function writeTarget(write) {
  if (typeof write.file === "string" && write.file !== "") {
    const parts = write.file.split("/")
    return parts[parts.length - 1] || write.file
  }
  const targets = Array.isArray(write.targets) ? write.targets.filter((id) => typeof id === "string") : []
  if (targets.length > 0) return targets.join(", ")
  return typeof write.createdId === "string" && write.createdId !== "" ? write.createdId : "—"
}

function writeStates(write) {
  const moves = Array.isArray(write.states) ? write.states : []
  const parts = []
  for (const move of moves) {
    if (!move || typeof move.id !== "string") continue
    parts.push(`${move.id}: ${String(move.from)} → ${String(move.to)}`)
  }
  return parts
}

function writeSummary(write) {
  const parts = []
  const diff = write.diff
  if (diff !== null && diff !== undefined) {
    const added = Array.isArray(diff.added) ? diff.added.length : 0
    const removed = Array.isArray(diff.removed) ? diff.removed.length : 0
    parts.push(`+${added} −${removed}`)
  }
  parts.push(...writeStates(write))
  if (write.isRollback === true) parts.push(t("memory.undo"))
  else if (typeof write.rolledBackAt === "string" && write.rolledBackAt !== "") parts.push(t("focus.withdrawn"))
  return parts.join(" · ")
}

function writeDiffEl(write) {
  const pre = el("pre", "memory-diff is-mono")
  pre.dataset.opId = write.id
  const diff = write.diff === null || write.diff === undefined ? {} : write.diff
  const added = Array.isArray(diff.added) ? diff.added : []
  const removed = Array.isArray(diff.removed) ? diff.removed : []
  for (const line of added) pre.appendChild(el("span", "memory-diff-add", `+${String(line)}`))
  for (const line of removed) pre.appendChild(el("span", "memory-diff-del", `−${String(line)}`))
  return pre
}

function writeHead(write) {
  const head = el("div", "memory-head")
  head.appendChild(el("span", "memory-kind", write.op))
  const time = el("span", "memory-time", typeof write.at === "string" && write.at !== "" ? timeAgo(write.at) : "")
  if (typeof write.at === "string" && write.at !== "") time.title = absoluteTime(write.at)
  head.appendChild(time)
  head.appendChild(el("span", "memory-write-target", writeTarget(write)))
  const hasDiff = write.diff !== null && write.diff !== undefined
  if (hasDiff) {
    const toggle = el("button", "memory-write-toggle", writesDiff.has(write.id) ? t("memory.hide-diff") : t("memory.view-diff"))
    toggle.type = "button"
    toggle.dataset.opId = write.id
    head.appendChild(toggle)
  }
  if (write.rollbackable === true && write.isRollback !== true) {
    const undo = el("button", "memory-write-rollback", t("memory.undo"))
    undo.type = "button"
    undo.dataset.opId = write.id
    undo.title = t("memory.undo-this-write-using-its-before-snapshot-ma")
    head.appendChild(undo)
  }
  return head
}

function memoryWriteEl(write) {
  const item = el("li", "memory-write")
  item.dataset.opId = write.id
  item.appendChild(writeHead(write))
  const summary = writeSummary(write)
  if (summary !== "") item.appendChild(el("p", "memory-note", summary))
  if (write.diff !== null && write.diff !== undefined && writesDiff.has(write.id)) item.appendChild(writeDiffEl(write))
  return item
}

export function renderMemoryWrites() {
  const host = els.memoryWrites
  if (!host) return
  host.replaceChildren()
  const loading = writesView.loading === true && writesView.error === ""
  if (loading && writesView.list.length === 0) {
    host.append(...memoryWriteSkeletonNodes())
    host.hidden = false
    markLoading(host, t("memory.reading-recent-writes"))
    return
  }
  const blocks = []
  if (writesView.error !== "") {
    const line = el("p", "memory-note", t("memory.failed-to-load-recent-writes-0", [writesView.error]))
    line.appendChild(retryButton(() => void refreshMemoryWrites()))
    blocks.push(line)
  }
  if (writesView.list.length > 0) {
    blocks.push(el("p", "memory-writes-title", t("memory.recent-writes")))
    const list = el("ul", "memory-write-list")
    for (const write of writesView.list) list.appendChild(memoryWriteEl(write))
    blocks.push(list)
  }
  host.append(...blocks)
  host.hidden = writesView.error === "" && writesView.list.length === 0
  if (loading) markLoading(host, t("memory.reading-recent-writes"))
  else clearLoading(host)
}

export async function refreshMemoryWrites() {
  writesView.loading = true
  writesView.error = ""
  renderMemoryWrites()
  try {
    const data = await request(`${MEMORY_OPS_API}?limit=20`)
    writesView.list = Array.isArray(data && data.ops) ? data.ops : []
    writesView.error = ""
  } catch (error) {
    writesView.error = messageOf(error)
  }
  writesView.loading = false
  renderMemoryWrites()
}

function toggleWriteDiff(opId) {
  if (writesDiff.has(opId)) writesDiff.delete(opId)
  else writesDiff.add(opId)
  renderMemoryWrites()
}

async function rollbackMemoryWrite(opId) {
  writesDiff.delete(opId)
  try {
    const data = await request(`${MEMORY_OPS_API}/${encodeURIComponent(opId)}/rollback`, { method: "POST", body: {} })
    const rollback = data && typeof data.rollback === "object" && data.rollback ? data.rollback : null
    toast(rollbackToast(rollback, t("memory.undo")))
  } catch (error) {
    toast(t("memory.undo-failed-0", [messageOf(error)]))
  }
  await refreshMemoryWrites()
  void refreshers.refreshMemories()
}

function memoryWritesClick(target) {
  if (!(target instanceof Element)) return false
  const toggle = target.closest("button.memory-write-toggle")
  if (toggle !== null) {
    const opId = toggle.dataset.opId
    if (opId) toggleWriteDiff(opId)
    return true
  }
  const undo = target.closest("button.memory-write-rollback")
  if (undo === null) return false
  const opId = undo.dataset.opId
  if (opId) void rollbackMemoryWrite(opId)
  return true
}

function memoryRowClick(target) {
  if (!(target instanceof Element)) return false
  const del = target.closest("button.memory-del")
  const row = del === null ? null : target.closest("li.memory-item")
  if (del !== null) {
    if (row && row.dataset.id) {
      setBusy(del, true)
      void deleteMemory(row.dataset.id).finally(() => setBusy(del, false))
    }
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

export function wireMemoryDrawer(host) {
  if (wiring !== null) return false
  if (host && typeof host.refreshMemories === "function") refreshers.refreshMemories = host.refreshMemories
  if (host && typeof host.refreshPanel === "function") refreshers.refreshPanel = host.refreshPanel
  const rows = (event) => {
    memoryRowClick(event.target)
  }
  const writes = (event) => {
    memoryWritesClick(event.target)
  }
  const filter = () => {
    state.memoryState = els.memoryStateFilter ? els.memoryStateFilter.value : ""
    void refreshers.refreshMemories()
  }
  els.memoryList.addEventListener("click", rows)
  if (els.memoryWrites) els.memoryWrites.addEventListener("click", writes)
  if (els.memoryStateFilter) els.memoryStateFilter.addEventListener("change", filter)
  wiring = { rows, writes, filter }
  return true
}

export function __resetMemoryDrawerForTests() {
  opsFor.clear()
  opsExpanded.clear()
  opsError.clear()
  writesView.list = []
  writesView.error = ""
  writesView.loading = false
  state.memoriesLoading = false
  writesDiff.clear()
  clearArmedDelete()
  if (wiring !== null) {
    els.memoryList.removeEventListener("click", wiring.rows)
    if (els.memoryWrites) els.memoryWrites.removeEventListener("click", wiring.writes)
    if (els.memoryStateFilter) els.memoryStateFilter.removeEventListener("change", wiring.filter)
    wiring = null
  }
  refreshers.refreshMemories = () => false
  refreshers.refreshPanel = () => false
}
