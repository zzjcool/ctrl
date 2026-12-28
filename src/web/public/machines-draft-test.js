import { t } from "./i18n.js"
import { request } from "./api.js"
import { MACHINES_API } from "./constants.js"
import { validRemotePath } from "./machine-common.js"
import { el } from "./web-utils.js"
import { stepTone, stepWord } from "./machines-format.js"

const DRAFT_TEST_TIMEOUT_MS = 60_000

export function emptyDraftTest() {
  return { result: null, error: "", seq: 0, confirmed: null }
}

export function draftPayload(body) {
  const { name, kind, tags, ...rest } = body
  return rest
}

export function requestDraftTest(payload, signal) {
  return request(`${MACHINES_API}/test`, {
    method: "POST",
    body: payload,
    timeoutMs: DRAFT_TEST_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  })
}

export function matchesConfirmed(confirmed, payload) {
  if (!confirmed || typeof confirmed !== "object") return false
  if (typeof confirmed.fingerprint !== "string" || confirmed.fingerprint === "") return false
  return confirmed.host === payload.host && Number(confirmed.port) === Number(payload.port)
}

export function draftRootsPayload(roots) {
  const out = []
  for (const root of roots || []) {
    const raw = String(root.path || "").trim()
    const label = String(root.label || "").trim()
    if (raw === "" && label === "") continue
    out.push({ path: raw.replace(/\/+$/u, "") || "/", access: root.access === "ro" ? "ro" : "rw", ...(label === "" ? {} : { label }) })
  }
  return out
}

export function draftDefaultRootInside(defaultRoot, roots) {
  const def = String(defaultRoot || "").trim().replace(/\/+$/u, "") || "/"
  return (roots || []).some((root) => {
    const raw = String(root.path || "").trim()
    if (raw === "") return false
    const pathValue = raw.replace(/\/+$/u, "") || "/"
    return def === pathValue || (pathValue === "/" ? def.startsWith("/") : def.startsWith(`${pathValue}/`))
  })
}

export function draftRootsProblem(roots, defaultRoot) {
  for (const root of roots || []) {
    const raw = String(root.path || "").trim()
    if (raw === "" && String(root.label || "").trim() === "") continue
    const problem = validRemotePath(raw)
    if (problem !== "") return t("machines.directory-0", [problem])
  }
  const def = String(defaultRoot || "").trim()
  if (def === "") return ""
  const problem = validRemotePath(def)
  if (problem !== "") return t("machines.default-directory-0", [problem])
  return draftDefaultRootInside(def, roots) ? "" : t("machines.default-directory-outside-roots")
}

function draftSummaryText(result) {
  if (result.ok) return t("machines.test-passed")
  const code = typeof result.errorCode === "string" ? result.errorCode : ""
  if (result.needsTrust || code === "HOST_KEY_UNKNOWN") return t("machines.host-key-pending-confirmation")
  if (result.state === "host_key_changed" || code === "HOST_KEY_CHANGED") return t("machines.host-key-changed-connection-blocked")
  const roots = result.steps && typeof result.steps === "object" ? result.steps.roots : null
  if (roots && !roots.ok && (code === "ROOT_NOT_FOUND" || code === "PATH_DENIED")) return t("machines.draft-test-roots-failed")
  if (code === "AUTH_FAILED") return t("machines.draft-test-auth-failed")
  if (code === "MACHINE_OFFLINE") return t("machines.draft-test-offline")
  if (code === "TIMEOUT") return t("machines.draft-test-timeout")
  if (code === "CANCELLED") return t("machines.draft-test-cancelled")
  return t("machines.connection-test-failed")
}

function rootCodeText(code) {
  const key = `machines.draft-root-${String(code || "bad")}`
  const text = t(key)
  return text === key ? String(code || "") : text
}

function draftStepsNode(result) {
  const steps = result.steps && typeof result.steps === "object" ? result.steps : {}
  const wrap = el("div", "machine-test-steps")
  const specs = [
    ["reach", t("machines.reachable"), steps.reach && typeof steps.reach.latencyMs === "number" ? `${stepWord(steps.reach)} · ${steps.reach.latencyMs}ms` : stepWord(steps.reach), stepTone(steps.reach)],
    ["hostKey", t("machines.host-key"), stepWord(steps.hostKey) + (steps.hostKey && steps.hostKey.state ? ` · ${steps.hostKey.state}` : ""), stepTone(steps.hostKey)],
    ["auth", t("machines.sign-in"), stepWord(steps.auth), stepTone(steps.auth)],
    ["probe", t("machines.probe"), stepWord(steps.probe), stepTone(steps.probe)],
  ]
  if (steps.roots) specs.push(["roots", t("machines.directories-permissions"), stepWord(steps.roots), stepTone(steps.roots)])
  for (const [key, label, word, tone] of specs) {
    const row = el("div", "machine-step")
    row.dataset.step = key
    row.dataset.tone = tone
    row.append(el("span", "machine-step-label", label), el("span", "machine-step-state", word))
    wrap.append(row)
  }
  return wrap
}

function draftRootFailures(result) {
  const roots = result.steps && typeof result.steps === "object" ? result.steps.roots : null
  if (!roots || roots.ok) return []
  const lines = []
  if (Array.isArray(roots.items)) {
    for (const item of roots.items) {
      if (item && item.ok === false) lines.push(`${item.path}: ${rootCodeText(item.code)}`)
    }
  }
  if (roots.defaultRoot && roots.defaultRoot.ok === false) {
    lines.push(`${roots.defaultRoot.path}: ${rootCodeText(roots.defaultRoot.code)}`)
  }
  return lines
}

function draftTrustBox(result, onConfirm, busy) {
  const fingerprint = typeof result.fingerprint === "string"
    ? result.fingerprint
    : (result.steps && result.steps.hostKey && result.steps.hostKey.fingerprint) || ""
  if (fingerprint === "") return null
  const box = el("div", "machine-trust-box")
  box.append(el("p", "machine-trust-text", t("machines.draft-test-confirm-host-key")))
  box.append(el("code", "machine-fingerprint", fingerprint))
  box.append(el("p", "machine-wizard-hint", t("machines.draft-test-trust-not-saved")))
  if (typeof onConfirm === "function") {
    const button = el("button", "machine-btn machine-btn-primary machine-draft-confirm", t("machines.draft-test-confirm-fingerprint"))
    button.type = "button"
    button.disabled = Boolean(busy)
    button.addEventListener("click", () => onConfirm(fingerprint))
    box.append(button)
  }
  return box
}

export function draftTestPanel(input) {
  const options = input && typeof input === "object" ? input : {}
  const result = options.result || null
  const error = typeof options.error === "string" ? options.error : ""
  const busy = options.busy === true
  if (!busy && error === "" && result === null) return null
  const wrap = el("div", "machine-draft-result")
  wrap.setAttribute("aria-live", "polite")
  if (busy) {
    const note = el("p", "machine-wizard-note machine-draft-testing", t("machines.testing-connection"))
    note.setAttribute("role", "status")
    wrap.append(note)
    return wrap
  }
  if (error !== "") {
    wrap.dataset.draftResult = "fail"
    const fail = el("p", "panel-note is-fail machine-draft-error", error)
    fail.setAttribute("role", "alert")
    wrap.append(fail)
    return wrap
  }
  if (!result || typeof result !== "object") return null
  wrap.dataset.draftResult = result.ok ? "ok" : "fail"
  const summary = draftSummaryText(result)
  const head = el("p", result.ok ? "machine-draft-summary" : "panel-note is-fail machine-draft-summary", summary)
  head.setAttribute("role", result.ok ? "status" : "alert")
  wrap.append(head)
  wrap.append(draftStepsNode(result))
  for (const line of draftRootFailures(result)) {
    const item = el("p", "panel-note is-fail machine-draft-root-fail", line)
    wrap.append(item)
  }
  if (typeof result.error === "string" && result.error !== "" && result.error !== summary) {
    wrap.append(el("p", "machine-wizard-note machine-draft-detail", result.error))
  }
  const blocked = result.state === "host_key_changed" || result.errorCode === "HOST_KEY_CHANGED"
  if (result.needsTrust === true && !blocked) {
    const trust = draftTrustBox(result, options.onConfirm, busy)
    if (trust) wrap.append(trust)
  }
  return wrap
}
