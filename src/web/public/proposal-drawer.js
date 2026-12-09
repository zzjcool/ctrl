import { request, toast, messageOf, LONG_REQUEST_MS } from "./api.js"
import { chipToneOf } from "./chip.js"
import { API, PROPOSALS_API, PROPOSAL_DIFF_MAX_LINES } from "./constants.js"
import { createDisclosure } from "./disclosure.js"
import { createOverlay } from "./overlay.js"
import { createProposalTimeline } from "./proposal-timeline.js"
import { skeletonBox, skeletonLine } from "./skeleton.js"
import { state, els } from "./store.js"
import { absoluteTime, numberOf } from "./time-format.js"
import { el, oneLine, retryButton } from "./web-utils.js"

let currentProposal = () => null
let proposalCanApply = () => false
let proposalApplyTitle = () => ""
let proposalMetaRow = () => null
let proposalTestEl = () => null
let proposalReasonText = () => ""
let readProposal = () => null
let proposalTestState = () => "unknown"
let proposalStateText = () => ""
let refreshProposals = () => false
let closeDrawer = () => false
let proposalTestKeys = []
let proposalManualNext = ""
let proposalTimeline = null

export function wireProposalDrawer(deps) {
  ({
    currentProposal,
    proposalCanApply,
    proposalApplyTitle,
    proposalMetaRow,
    proposalTestEl,
    proposalReasonText,
    readProposal,
    proposalTestState,
    proposalStateText,
    refreshProposals,
    closeDrawer,
    proposalTestKeys,
    proposalManualNext,
  } = deps)
  proposalTimeline = createProposalTimeline({
    proposalTestKeys,
    proposalTestState,
    proposalStateText,
    syncProposalFoot,
    refreshProposals,
    loadProposalDetail,
    restartWait: () => readRestartWait(),
    idleRestartWait: () => IDLE_RESTART_WAIT,
  })
}

const PROPOSAL_SKELETON_TASK_LINES = 2

const PROPOSAL_SKELETON_META_ROWS = 5

const PROPOSAL_SKELETON_DIFF_LINES = 6

const PROPOSAL_LOADING_LABEL = "正在读提案"

function proposalTestsSkeleton() {
  const box = el("section", "proposal-tests")
  box.appendChild(el("h3", "proposal-sub", "tests"))
  for (const key of proposalTestKeys) {
    const row = el("div", "proposal-test")
    row.appendChild(skeletonBox(1))
    box.appendChild(row)
  }
  return box
}

function proposalDiffSkeleton() {
  const box = el("section", "proposal-diff-wrap")
  box.appendChild(el("h3", "proposal-sub", "diff"))
  const pre = el("pre", "proposal-diff")
  pre.appendChild(skeletonBox(PROPOSAL_SKELETON_DIFF_LINES))
  box.appendChild(pre)
  return box
}

function proposalDetailSkeleton() {
  const taskBox = el("p", "proposal-task-full")
  for (let index = 0; index < PROPOSAL_SKELETON_TASK_LINES; index += 1) taskBox.appendChild(skeletonLine())
  const metaBox = el("div", "proposal-meta")
  metaBox.appendChild(skeletonBox(PROPOSAL_SKELETON_META_ROWS))
  return [taskBox, metaBox, proposalTestsSkeleton(), proposalDiffSkeleton(), el("span", "skeleton-label", PROPOSAL_LOADING_LABEL)]
}

function proposalLongText(className, text, emptyText) {
  const body = String(text ?? "")
  const lines = body.split("\n")
  if (body.trim() === "") return [el("pre", className, emptyText)]
  if (lines.length <= PROPOSAL_DIFF_MAX_LINES) return [el("pre", className, body)]
  const shown = lines.slice(0, PROPOSAL_DIFF_MAX_LINES).join("\n")
  const rest = lines.slice(PROPOSAL_DIFF_MAX_LINES)
  const fold = createDisclosure({
    mode: "native",
    className: "proposal-out",
    headClassName: "proposal-cut",
    label: `还有 ${rest.length} 行`,
    bodyClassName: "proposal-pre",
    contents: [document.createTextNode(rest.join("\n"))],
  })
  return [el("pre", className, shown), fold.root]
}

const CLAMP_HINT_TEXT = "内容较长，可上下滚动"

const CLAMP_HINT_CLASS = "proposal-cut clamp-hint"

function addClampHint(node) {
  if (!node || node.scrollHeight <= node.clientHeight + 1) return 0
  if (!node.parentElement) return 0
  node.parentElement.appendChild(el("p", CLAMP_HINT_CLASS, CLAMP_HINT_TEXT))
  return 1
}

function markClampHints(root) {
  if (!root || typeof root.querySelectorAll !== "function") return 0
  for (const node of root.querySelectorAll(".clamp-hint")) node.remove()
  let added = 0
  for (const node of root.querySelectorAll(".proposal-pre")) added += addClampHint(node)
  for (const node of root.querySelectorAll(".proposal-diff")) added += addClampHint(node)
  return added
}

function renderProposalBody(proposal) {
  els.proposalBody.replaceChildren()
  if (!proposal) {
    const note = state.proposalDetailError ? `拉不到提案：${state.proposalDetailError}` : ""
    const line = el("p", "proposal-hint", note)
    if (state.proposalDetailError) line.setAttribute("role", "alert")
    if (note === "") {
      els.proposalBody.append(...proposalDetailSkeleton())
      return
    }
    line.appendChild(retryButton(() => void loadProposalDetail(state.proposalDetailId)))
    els.proposalBody.appendChild(line)
    return
  }

  els.proposalBody.appendChild(el("p", "proposal-task-full", proposal.task || "（没写任务）"))

  const meta = el("div", "proposal-meta")
  meta.appendChild(proposalMetaRow("branch", proposal.branch || "—"))
  meta.appendChild(proposalMetaRow("base", proposal.base || "—"))
  meta.appendChild(proposalMetaRow("created", proposal.createdAt ? absoluteTime(proposal.createdAt) : "—"))
  if (proposal.reason) meta.appendChild(proposalMetaRow("reason", proposalReasonText(proposal.reason) || proposal.reason))
  if (proposal.reason === "manual") meta.appendChild(proposalMetaRow("next", proposalManualNext))
  if (proposal.endedAt) meta.appendChild(proposalMetaRow("ended", absoluteTime(proposal.endedAt)))
  if (proposal.summary) meta.appendChild(proposalMetaRow("summary", proposal.summary))
  els.proposalBody.appendChild(meta)

  const tests = el("section", "proposal-tests")
  tests.appendChild(el("h3", "proposal-sub", "tests"))
  for (const key of proposalTestKeys) tests.appendChild(proposalTestEl(key, proposal.tests[key]))
  els.proposalBody.appendChild(tests)

  const diffBox = el("section", "proposal-diff-wrap")
  diffBox.appendChild(el("h3", "proposal-sub", "diff"))
  diffBox.append(...proposalLongText("proposal-diff", state.proposalDiff, "（没有 diff）"))
  els.proposalBody.appendChild(diffBox)
  markClampHints(els.proposalBody)
}

function syncProposalFoot() {
  const proposal = currentProposal()
  const restarting = state.proposalApplyState === "restarting"
  const applied = state.proposalApplyState === "applied"
  const busy = state.proposalBusy
  const canApply = proposalCanApply(proposal)

  els.proposalApply.disabled = !canApply || busy || restarting || applied
  els.proposalApply.textContent = restarting ? "重启中…" : applied ? "已应用" : busy ? "应用中…" : "应用"
  els.proposalApply.title = proposalApplyTitle(proposal)

  const canDiscard = Boolean(proposal) && proposal.status === "open" && !busy && !restarting
  const discardArmed = Boolean(proposal) && state.proposalDiscardArmed === proposal.id
  const preview = proposal ? oneLine(proposal.task).slice(0, 80) || proposal.id : ""
  els.proposalDiscard.disabled = !canDiscard
  els.proposalDiscard.textContent = discardArmed ? "确认丢弃" : "丢弃"
  els.proposalDiscard.dataset.armed = discardArmed ? "true" : "false"
  els.proposalDiscard.title = !canDiscard
    ? "只有 open 的提案能丢弃"
    : discardArmed
      ? `再点一次，丢弃「${preview}」，分支会删掉`
      : "删掉这条提案的分支，代码不合进来"

  els.proposalNote.textContent = state.proposalNote
  els.proposalBadge.textContent = proposal ? proposal.status || "…" : "…"
  els.proposalBadge.dataset.chip = chipToneOf(proposal && proposal.status ? proposal.status : "unknown")
}

function renderProposalDrawer() {
  const proposal = currentProposal()
  const timeline = state.proposalView === "timeline"
  els.proposalTitle.textContent = timeline ? "进化时间线" : proposal ? `提案 ${proposal.id}` : "提案"
  if (timeline) {
    proposalTimeline.renderTimeline()
    return
  }
  renderProposalBody(proposal)
  syncProposalFoot()
}

async function loadProposalDetail(id) {
  try {
    const data = await request(`${PROPOSALS_API}/${encodeURIComponent(id)}`)
    if (state.proposalDetailId !== id) return false
    const detail = data && data.proposal ? readProposal(data.proposal) : null
    state.proposalDetail = detail
    state.proposalDiff = data && typeof data.diff === "string" ? data.diff : ""
    state.proposalDetailError = ""
  } catch (error) {
    if (state.proposalDetailId !== id) return false
    state.proposalDetailError = messageOf(error)
  }
  renderProposalDrawer()
  return true
}

let proposalDrawerOverlay = null

function resetProposalDrawerState() {
  state.proposalDrawerOpen = false
  state.proposalDetailId = ""
  state.proposalDetail = null
  state.proposalDiff = ""
  state.proposalDetailError = ""
  state.proposalApplyState = ""
  state.proposalNote = ""
  state.proposalView = "detail"
  state.rollbackArmed = ""
  state.proposalDiscardArmed = ""
  proposalViewSelected("detail")
  proposalTimeline.stopHealthWatch()
}

function proposalDrawer() {
  if (proposalDrawerOverlay !== null) return proposalDrawerOverlay
  proposalDrawerOverlay = createOverlay({
    surface: () => els.proposalDrawer,
    onClose: () => resetProposalDrawerState(),
  })
  return proposalDrawerOverlay
}

function openProposalDrawer(id) {
  if (!id) return
  if (state.drawerOpen) closeDrawer()
  state.proposalDrawerOpen = true
  state.proposalDetailId = id
  state.proposalDetail = null
  state.proposalDiff = ""
  state.proposalDetailError = ""
  state.proposalApplyState = ""
  state.proposalNote = ""
  state.proposalView = "detail"
  state.proposalDiscardArmed = ""
  proposalViewSelected("detail")
  proposalTimeline.stopHealthWatch()
  proposalDrawer().open()
  renderProposalDrawer()
  void loadProposalDetail(id)
}

function openTimelineDrawer() {
  if (state.drawerOpen) closeDrawer()
  state.proposalDrawerOpen = true
  state.proposalDetailId = ""
  state.proposalDetail = null
  state.proposalDiff = ""
  state.proposalDetailError = ""
  state.proposalApplyState = ""
  state.proposalNote = ""
  state.proposalView = "timeline"
  state.rollbackArmed = ""
  state.proposalDiscardArmed = ""
  proposalViewSelected("timeline")
  proposalTimeline.stopHealthWatch()
  proposalDrawer().open()
  renderProposalDrawer()
  void proposalTimeline.loadTimeline()
}

function proposalViewSelected(view) {
  const timeline = view === "timeline"
  state.proposalView = timeline ? "timeline" : "detail"
  if (els.proposalDrawer) els.proposalDrawer.classList.toggle("is-timeline", timeline)
  if (els.proposalViewDetail) els.proposalViewDetail.setAttribute("aria-selected", timeline ? "false" : "true")
  if (els.proposalViewTimeline) els.proposalViewTimeline.setAttribute("aria-selected", timeline ? "true" : "false")
  if (els.proposalViewDetail) els.proposalViewDetail.tabIndex = timeline ? -1 : 0
  if (els.proposalViewTimeline) els.proposalViewTimeline.tabIndex = timeline ? 0 : -1
  if (els.proposalTimeline) els.proposalTimeline.hidden = !timeline
  if (els.proposalBody) els.proposalBody.hidden = timeline
}

function setProposalView(view) {
  proposalViewSelected(view)
  if (view === "timeline") {
    renderProposalDrawer()
    void proposalTimeline.loadTimeline()
    return
  }
  renderProposalDrawer()
  if (state.proposalDetailId) void loadProposalDetail(state.proposalDetailId)
}

function closeProposalDrawer() {
  if (!proposalDrawer().close()) resetProposalDrawerState()
}

const IDLE_RESTART_WAIT = { pending: false, note: "" }

async function readRestartWait() {
  try {
    return restartWaitOf(await request(API))
  } catch {
    return IDLE_RESTART_WAIT
  }
}

function restartWaitOf(data) {
  if (!data || data.restartPending !== true) return IDLE_RESTART_WAIT
  const deferred = data.restartDeferred
  const count = numberOf(deferred && deferred.count)
  const max = numberOf(deferred && deferred.max)
  if (count === null || max === null) return { pending: true, note: "" }
  return { pending: true, note: `重启推迟 ${count}/${max} · 等正在跑的任务结束` }
}

async function applyProposal(id) {
  if (!id || state.proposalBusy) return
  const proposal = currentProposal()
  if (!proposalCanApply(proposal)) return
  state.proposalBusy = true
  state.proposalNote = "正在应用…"
  syncProposalFoot()
  try {
    const data = await request(`${PROPOSALS_API}/${encodeURIComponent(id)}/apply`, { method: "POST", body: {}, timeoutMs: LONG_REQUEST_MS })
    if (data && data.applied === false) throw new Error("后端没有应用成功")
    state.proposalNote = "服务正在重启"
    if (data && data.restarting === false) {
      state.proposalApplyState = "applied"
      state.proposalNote = "已应用"
      void refreshProposals()
    } else {
      state.proposalApplyState = "restarting"
      proposalTimeline.scheduleHealthWatch(1)
    }
  } catch (error) {
    state.proposalApplyState = ""
    state.proposalNote = ""
    toast(`应用失败：${messageOf(error)}`)
  } finally {
    state.proposalBusy = false
    syncProposalFoot()
  }
}

async function discardProposal(id) {
  if (!id || state.proposalBusy) return
  const proposal = currentProposal()
  if (!proposal || proposal.status !== "open") return
  if (state.proposalDiscardArmed !== id) {
    state.proposalDiscardArmed = id
    syncProposalFoot()
    return
  }
  state.proposalDiscardArmed = ""
  state.proposalBusy = true
  syncProposalFoot()
  try {
    const data = await request(`${PROPOSALS_API}/${encodeURIComponent(id)}/discard`, { method: "POST", body: {} })
    const updated = data && data.proposal ? readProposal(data.proposal) : null
    if (updated && state.proposalDetailId === id) state.proposalDetail = updated
    state.proposalNote = "已丢弃"
    state.proposalApplyState = ""
  } catch (error) {
    toast(`丢弃失败：${messageOf(error)}`)
  } finally {
    state.proposalDiscardArmed = ""
    state.proposalBusy = false
    void refreshProposals()
    if (state.proposalDetailId === id && state.proposalDrawerOpen) void loadProposalDetail(id)
    syncProposalFoot()
  }
}

export {
  proposalLongText,
  markClampHints,
  syncProposalFoot,
  openProposalDrawer,
  openTimelineDrawer,
  setProposalView,
  closeProposalDrawer,
  applyProposal,
  discardProposal,
}
