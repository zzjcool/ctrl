const PANEL_DELIVERABLE_MAX_CHARS = 120
const PANEL_EVIDENCE_MAX_CHARS = 40
const PANEL_JOB_TASK_MAX_CHARS = 48

function clipPanelText(value, max) {
  const chars = Array.from(value)
  if (chars.length <= max) return value
  return `${chars.slice(0, max).join("")}…`
}

function mergeFullString(base, full, max) {
  if (typeof base !== "string" || typeof full !== "string") return base
  if (base === full) return base
  if (base === clipPanelText(full, max)) return full
  return base
}

function mergeEvidence(base, full) {
  if (!Array.isArray(base) || !Array.isArray(full) || base.length !== full.length) return base
  return base.map((entry, index) => (typeof entry === "string" && typeof full[index] === "string" ? mergeFullString(entry, full[index], PANEL_EVIDENCE_MAX_CHARS) : entry))
}

function mergeJobs(base, full) {
  if (!Array.isArray(base) || !Array.isArray(full)) return base
  const byId = new Map(full.filter((job) => job !== null && typeof job === "object").map((job) => [String(job.id ?? ""), job]))
  return base.map((job) => {
    if (job === null || typeof job !== "object") return job
    const source = byId.get(String(job.id ?? ""))
    if (source === undefined || typeof source.task !== "string" || typeof job.task !== "string") return job
    const task = mergeFullString(job.task, source.task, PANEL_JOB_TASK_MAX_CHARS)
    return task === job.task ? job : { ...job, task }
  })
}

export function mergeFetchedDetail(base, fetched) {
  if (base === null || typeof base !== "object" || fetched === null || typeof fetched !== "object") return base
  if (typeof fetched.deliverable === "string") {
    if (typeof base.deliverable !== "string") base.deliverable = fetched.deliverable
    else base.deliverable = mergeFullString(base.deliverable, fetched.deliverable, PANEL_DELIVERABLE_MAX_CHARS)
  }
  if (Array.isArray(fetched.evidence)) {
    if (!Array.isArray(base.evidence)) base.evidence = fetched.evidence
    else base.evidence = mergeEvidence(base.evidence, fetched.evidence)
  }
  if (Array.isArray(fetched.jobs)) {
    if (!Array.isArray(base.jobs)) base.jobs = fetched.jobs
    else base.jobs = mergeJobs(base.jobs, fetched.jobs)
  }
  return base
}
