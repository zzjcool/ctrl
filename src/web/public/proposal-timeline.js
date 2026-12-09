import { request, toast, messageOf } from "./api.js"
import { createChip } from "./chip.js"
import { HEALTH_API, PROPOSAL_HEALTH_MAX_TRIES, PROPOSAL_RESTART_MS, ROLLBACK_API, TIMELINE_API } from "./constants.js"
import { skeletonBox, skeletonLine } from "./skeleton.js"
import { state, els } from "./store.js"
import { absoluteTime } from "./time-format.js"
import { el, retryButton } from "./web-utils.js"

function timelineSummary(timeline) {
  const box = el("div", "timeline-head")
  const line = (key, value) => {
    const row = el("div")
    row.append(el("span", "timeline-key", key), el("span", "timeline-value", value))
    return row
  }
  box.append(
    line("head", String((timeline && timeline.head) || "—").slice(0, 12)),
    line("known-good", String((timeline && timeline.knownGood) || "—").slice(0, 12)),
    line("known-good-prev", String((timeline && timeline.knownGoodPrev) || "—").slice(0, 12)),
  )
  return box
}

function timelineCard(entry, deps) {
  const card = el("article", "timeline-card")
  card.dataset.known = entry.checkpoint === true ? "true" : "false"
  const reverted = Boolean(entry.audit && entry.audit.revertedAt)
  const head = el("div", "timeline-card-head")
  head.append(el("span", "timeline-sha", String(entry.sha || "").slice(0, 12)))
  head.append(el("span", "timeline-badge", reverted ? "已回退" : entry.checkpoint === true ? "known-good" : "升级"))
  card.appendChild(head)
  card.appendChild(el("p", "timeline-subject", entry.subject || "（没有说明）"))
  const meta = el("div", "timeline-meta")
  if (entry.at) meta.appendChild(el("span", "", absoluteTime(entry.at)))
  if (entry.proposalId) meta.appendChild(el("span", "", `提案 ${entry.proposalId}`))
  if (entry.branch) meta.appendChild(el("span", "", entry.branch))
  if (meta.childElementCount > 0) card.appendChild(meta)
  if (entry.diffstat) card.appendChild(el("pre", "timeline-diffstat", String(entry.diffstat).trim()))
  if (entry.tests) card.appendChild(timelineTests(entry.tests, deps))
  if (entry.reviewResult) card.appendChild(el("p", "timeline-note", `reviewer: ${entry.reviewResult}`))
  if (entry.checkpoint === true && !reverted) card.appendChild(rollbackButton(entry, deps))
  return card
}

function timelineTests(tests, deps) {
  const box = el("div", "timeline-tests")
  for (const key of deps.proposalTestKeys) {
    const stateName = deps.proposalTestState(tests[key])
    const chip = createChip({ label: `${key} ${deps.proposalStateText(stateName)}`, state: stateName, className: "timeline-test" })
    box.appendChild(chip)
  }
  return box
}

function rollbackButton(entry, deps) {
  const armed = state.rollbackArmed === entry.sha
  const button = el("button", "timeline-rollback", armed ? "确认回退" : "回退到此检查点")
  button.type = "button"
  button.dataset.armed = armed ? "true" : "false"
  button.disabled = state.rollbackBusy
  button.title = armed ? `再点一次，把服务回退到 ${String(entry.sha).slice(0, 12)} 并重启` : `把服务回退到 ${String(entry.sha).slice(0, 12)}`
  button.addEventListener("click", () => {
    void rollbackToCheckpoint(entry.sha, deps)
  })
  return button
}

const TIMELINE_SKELETON_CARDS = 4

const TIMELINE_SKELETON_BARS = 3

const TIMELINE_LOADING_LABEL = "正在读取时间线"

function timelineSkeletonHead() {
  const box = el("div", "timeline-head is-skeleton")
  box.appendChild(skeletonBox(TIMELINE_SKELETON_BARS))
  return box
}

function timelineSkeletonCard() {
  const card = el("article", "timeline-card is-skeleton")
  const subject = el("p", "timeline-subject")
  subject.appendChild(skeletonLine())
  card.append(subject, skeletonBox(TIMELINE_SKELETON_BARS))
  return card
}

function timelineSkeleton() {
  const nodes = [timelineSkeletonHead()]
  for (let index = 0; index < TIMELINE_SKELETON_CARDS; index += 1) nodes.push(timelineSkeletonCard())
  nodes.push(el("span", "skeleton-label", TIMELINE_LOADING_LABEL))
  return nodes
}

function renderTimeline(deps) {
  if (!els.proposalTimeline) return
  els.proposalTimeline.replaceChildren()
  if (state.timeline) els.proposalTimeline.appendChild(timelineSummary(state.timeline))
  if (state.rollbackNote) els.proposalTimeline.appendChild(el("p", "timeline-note", state.rollbackNote))
  if (state.timelineBusy && !state.timeline) {
    els.proposalTimeline.append(...timelineSkeleton())
    return
  }
  if (state.timelineError) {
    const line = el("p", "timeline-note is-fail", `拉不到时间线：${state.timelineError}`)
    line.setAttribute("role", "alert")
    line.appendChild(retryButton(() => void loadTimeline(deps)))
    els.proposalTimeline.appendChild(line)
    return
  }
  const timeline = state.timeline
  if (!timeline || !Array.isArray(timeline.entries)) return
  if (timeline.entries.length === 0) {
    els.proposalTimeline.appendChild(el("p", "timeline-note", "还没有已知的升级记录"))
    return
  }
  for (const entry of timeline.entries) els.proposalTimeline.appendChild(timelineCard(entry, deps))
}

async function loadTimeline(deps) {
  if (state.timelineBusy) return
  state.timelineBusy = true
  state.timelineError = ""
  renderTimeline(deps)
  try {
    state.timeline = await request(TIMELINE_API)
    state.timelineLoaded = true
  } catch (error) {
    state.timelineError = messageOf(error)
  } finally {
    state.timelineBusy = false
    renderTimeline(deps)
  }
}

async function rollbackToCheckpoint(sha, deps) {
  const target = typeof sha === "string" ? sha : ""
  if (target === "" || state.rollbackBusy) return
  if (state.rollbackArmed !== target) {
    state.rollbackArmed = target
    state.rollbackNote = `再点一次确认回退到 ${target.slice(0, 12)}；会丢掉之后的合入`
    renderTimeline(deps)
    return
  }
  state.rollbackBusy = true
  state.rollbackNote = "正在回退…"
  renderTimeline(deps)
  try {
    const result = await request(ROLLBACK_API, { method: "POST", body: { sha: target } })
    const landed = result && typeof result.sha === "string" ? result.sha : target
    state.rollbackArmed = ""
    state.rollbackNote = `已回退到 ${landed.slice(0, 12)}，服务正在重启`
    toast("已回退，服务正在重启")
  } catch (error) {
    state.rollbackNote = `回退失败：${messageOf(error)}`
  } finally {
    state.rollbackBusy = false
    state.timelineLoaded = false
    renderTimeline(deps)
  }
}

export function createProposalTimeline(deps) {
  let healthTimer = 0
  let healthStartedAt = 0

  function stopHealthWatch() {
    window.clearTimeout(healthTimer)
    healthTimer = 0
  }

  function scheduleHealthWatch(attempt, delay = PROPOSAL_RESTART_MS) {
    stopHealthWatch()
    if (attempt === 1) healthStartedAt = Date.now()
    healthTimer = window.setTimeout(() => {
      healthTimer = 0
      void checkHealth(attempt)
    }, delay)
  }

  async function checkHealth(attempt) {
    const id = state.proposalDetailId
    let reachable = false
    try {
      const data = await request(HEALTH_API)
      reachable = Boolean(data) && data.status !== "down"
    } catch {
      reachable = false
    }
    const wait = reachable ? await deps.restartWait() : deps.idleRestartWait()
    if (!id || state.proposalApplyState !== "restarting") return
    const tries = wait.pending ? 1 : attempt
    const waited = healthStartedAt > 0 ? Math.round((Date.now() - healthStartedAt) / 1000) : 0
    if (wait.note) {
      state.proposalNote = wait.note
      deps.syncProposalFoot()
    } else {
      const note = `服务正在重启（已等 ${waited} 秒）`
      if (state.proposalNote !== note) {
        state.proposalNote = note
        deps.syncProposalFoot()
      }
    }
    if (reachable && tries > 1) {
      state.proposalApplyState = "applied"
      state.proposalNote = "已应用"
      stopHealthWatch()
      healthStartedAt = 0
      deps.syncProposalFoot()
      void deps.refreshProposals()
      if (state.proposalDrawerOpen && state.proposalDetailId === id) void deps.loadProposalDetail(id)
      return
    }
    if (tries >= PROPOSAL_HEALTH_MAX_TRIES) {
      scheduleHealthWatch(tries + 1, 5_000)
      return
    }
    scheduleHealthWatch(tries + 1)
  }

  return {
    loadTimeline: () => loadTimeline(deps),
    renderTimeline: () => renderTimeline(deps),
    stopHealthWatch,
    scheduleHealthWatch,
  }
}
