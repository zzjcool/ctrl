import { el } from "./web-utils.js"
import { buildDeck, buildBottomBar, buildRibbon, buildTalk, buildTopbar, decorateEvidenceLimit, decorateSection, watchDeckLayout } from "./focus-deck.js"
import { paintBlocked, paintChecks, paintChildren, paintDeliverable, paintDelivery, paintEvidence, paintGoal, paintJobs, paintMeta, paintProgress, paintRevisions, paintWorkers, detailTextFold, syncProgressSection } from "./focus-detail-info.js"

const SECTION_TABS = {
  deliverable: "deliver",
  fold: "deliver",
  progress: "deliver evidence talk run",
  goal: "deliver",
  checks: "deliver evidence",
  evidence: "deliver evidence",
  meta: "run",
  delivery: "run",
  revisions: "run",
  blocked: "run",
  children: "run",
  jobs: "run",
}

function tagSection(node, key) {
  if (node === null || node === undefined || !node.dataset) return node
  node.dataset.section = key
  node.dataset.tabs = SECTION_TABS[key] || "run"
  return node
}

function sameGoalText(data) {
  const goal = typeof data.goal === "string" ? data.goal.trim() : ""
  const text = typeof data.text === "string" ? data.text.trim() : ""
  return goal === "" || goal === text
}

export function buildSectionsFor(data, pool, fold, fx) {
  const list = el("div", "focus-detail-sections")
  const progress = paintProgress(data, { prev: fx.prevStage, rolling: fx.rolling })
  const goalNode = sameGoalText(data) ? null : paintGoal(data)
  const ordered = [
    tagSection(paintDeliverable(data), "deliverable"),
    tagSection(fold, "fold"),
    tagSection(progress, "progress"),
    tagSection(goalNode, "goal"),
    tagSection(paintChecks(data), "checks"),
    tagSection(paintMeta(data), "meta"),
    tagSection(paintDelivery(data), "delivery"),
    tagSection(paintEvidence(data), "evidence"),
    tagSection(paintRevisions(data), "revisions"),
    tagSection(paintBlocked(data), "blocked"),
    tagSection(paintChildren(data, pool), "children"),
    tagSection(paintJobs(data), "jobs"),
  ].filter((node) => node !== null && node !== undefined)
  for (const section of ordered) {
    if (section.dataset.section === "deliverable" || section.dataset.section === "goal" || section.dataset.section === "evidence") decorateSection(section, data)
    if (section.dataset.section === "evidence") decorateEvidenceLimit(section)
    list.append(section)
  }
  return list
}

function sectionChild(box, key) {
  if (!box || typeof box.querySelectorAll !== "function") return null
  for (const child of Array.from(box.children ?? [])) {
    if (child && child.dataset && child.dataset.section === key) return child
  }
  return null
}

function mergeSections(oldBox, fresh, data, fx) {
  const oldProgress = sectionChild(oldBox, "progress")
  const freshProgress = sectionChild(fresh, "progress")
  let keptProgress = freshProgress
  if (oldProgress !== null) {
    const synced = syncProgressSection(oldProgress, data, { prev: fx.prevStage, rolling: fx.rolling })
    keptProgress = synced === null ? null : synced
  }
  const desired = []
  for (const child of Array.from(fresh.children ?? [])) {
    if (child && child.dataset && child.dataset.section === "progress") {
      if (keptProgress !== null) desired.push(keptProgress)
      continue
    }
    desired.push(child)
  }
  oldBox.replaceChildren(...desired)
  return oldBox
}

function tabCounts(data) {
  const evidence = Array.isArray(data.evidence) ? data.evidence.length : 0
  const messages = Array.isArray(data.messages) ? data.messages.length : 0
  const jobs = Array.isArray(data.jobs) ? data.jobs.length : 0
  return {
    deliver: "",
    evidence: evidence > 0 ? String(evidence) : "",
    talk: messages > 0 ? String(messages) : "",
    run: jobs > 0 ? String(jobs) : "",
  }
}

export function buildDeckView(input) {
  const source = input !== null && typeof input === "object" ? input : {}
  const data = source.data ?? {}
  const opts = source.options ?? {}
  const fold = source.fold === undefined ? detailTextFold(data) : source.fold
  const fx = source.fx ?? { prevStage: undefined, rolling: false }
  let sections = buildSectionsFor(data, source.pool, fold, fx)
  if (source.reuseSections) sections = mergeSections(source.reuseSections, sections, data, fx)
  const workers = paintWorkers(data)
  const primary = opts.primary ?? null
  const topbar = buildTopbar(data, {
    onBack: opts.onBack,
    onFields: opts.onFields,
    primary,
  })
  const ribbon = buildRibbon(data)
  const deck = buildDeck(data, {
    workers,
    sections,
    questions: source.questions ?? null,
    openQuestions: opts.hasOpenQuestion === true,
    controls: source.controls ?? null,
    talk: buildTalk(data),
    counts: tabCounts(data),
    receipt: { onJumpSeq: opts.onJumpSeq, onAck: opts.onAck },
  })
  const bottom = buildBottomBar(data, { onFields: opts.onFields, primary })
  const root = source.root ?? null
  if (root !== null) {
    watchDeckLayout(root)
    if (root.dataset) root.dataset.tab = deck.dataset.tab
  }
  return { topbar, ribbon, deck, bottom, sections }
}
