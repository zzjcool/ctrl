import { t } from "./i18n.js"
import { clearLoading, markLoading } from "./skeleton.js"
import { fitFocusSkeleton, focusSkeletonCardEl } from "./focus-skeleton.js"
import { fillObserveSkeleton } from "./observe-skeleton.js"
import { fillSettingsSkeleton } from "./settings-skeleton.js"
import { fillRolesSkeleton, paintRoleDetailSkeleton } from "./roles-skeleton.js"
import { fillCapabilitiesSkeleton, paintCapabilityDetailSkeleton } from "./capabilities-skeleton.js"
import { fillTriggersSkeleton, paintTriggerDetailSkeleton } from "./triggers-skeleton.js"
import { fillMachinesSkeleton, paintMachineDetailSkeleton } from "./machines-skeleton.js"
import { fillMemorySkeleton } from "./memory-skeleton.js"
import { paintFocusAgentSkeleton, paintFocusDetailSkeleton, paintJobDetailSkeleton } from "./detail-skeleton.js"

const PAGE_HOSTS = {
  focus: "focus-panel",
  memory: "memory-panel",
  observe: "observe-panel",
  roles: "roles-panel",
  machines: "machines-panel",
  capabilities: "capabilities-panel",
  triggers: "triggers-panel",
  settings: "settings-body",
}

const DETAIL_HOSTS = {
  "focus-detail": "focus-detail",
  "focus-agent": "focus-agent",
  job: "job-detail",
  "roles-detail": "roles-detail",
  "machines-detail": "machines-detail",
  "capabilities-detail": "capabilities-detail",
  "triggers-detail": "triggers-detail",
}

function byId(id) {
  return typeof document === "undefined" ? null : document.getElementById(id)
}

function fillFocusListSkeleton() {
  const panel = byId("focus-panel")
  const run = byId("focus-run")
  const review = byId("focus-review")
  if (!panel || !run || !review) return false
  run.replaceChildren(focusSkeletonCardEl(0, { workers: true }))
  review.replaceChildren(focusSkeletonCardEl(1, { workers: false }))
  run.hidden = false
  review.hidden = false
  for (const [id, text] of [["focus-run-head", t("focus.running-2")], ["focus-review-head", t("focus.needs-review-2")]]) {
    const head = byId(id)
    if (!head) continue
    head.textContent = text
    head.hidden = false
  }
  const empty = byId("focus-empty")
  if (empty) empty.hidden = true
  markLoading(panel, t("detail-skeleton.loading-focus"))
  fitFocusSkeleton(run, review, panel, true)
  return true
}

function renderPageSkeleton(view) {
  if (view === "observe") return fillObserveSkeleton()
  if (view === "settings") return fillSettingsSkeleton()
  if (view === "roles") return fillRolesSkeleton()
  if (view === "capabilities") return fillCapabilitiesSkeleton()
  if (view === "triggers") return fillTriggersSkeleton()
  if (view === "machines") return fillMachinesSkeleton()
  if (view === "memory") return fillMemorySkeleton()
  if (view === "focus") return fillFocusListSkeleton()
  return false
}

function renderDetailSkeleton(view) {
  if (view === "focus-detail") return paintFocusDetailSkeleton()
  if (view === "focus-agent") return paintFocusAgentSkeleton()
  if (view === "job") return paintJobDetailSkeleton()
  if (view === "roles-detail") return paintRoleDetailSkeleton()
  if (view === "capabilities-detail") return paintCapabilityDetailSkeleton()
  if (view === "triggers-detail") return paintTriggerDetailSkeleton()
  if (view === "machines-detail") return paintMachineDetailSkeleton()
  return false
}

function clearSkeletonLoading(view) {
  const host = byId(PAGE_HOSTS[view] || DETAIL_HOSTS[view] || view)
  clearLoading(host)
}

export { PAGE_HOSTS, DETAIL_HOSTS, renderPageSkeleton, renderDetailSkeleton, clearSkeletonLoading }
