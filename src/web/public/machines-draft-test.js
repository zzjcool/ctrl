import { t } from "./i18n.js"
import { request } from "./api.js"
import { MACHINES_API } from "./constants.js"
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

function draftSummaryText(result) {
  if (result.ok) return t("machines.test-passed")
  const code = typeof result.errorCode === "string" ? result.errorCode : ""
  if (result.needsTrust || code === "HOST_KEY_UNKNOWN") return t("machines.host-key-pending-confirmation")
  if (result.state === "host_key_changed" || code === "HOST_KEY_CHANGED") return t("machines.host-key-changed-connection-blocked")
  if (code === "AUTH_AGENT_UNAVAILABLE") return t("machines.draft-test-auth-agent-unavailable")
  if (code === "AUTH_KEY_INVALID") return t("machines.draft-test-auth-key-invalid")
  if (code === "AUTH_LOCAL_UNAVAILABLE") return t("machines.draft-test-auth-local-unavailable")
  if (code === "AUTH_FAILED") return t("machines.draft-test-auth-failed")
  if (code === "PROXY_FAILED") return t("machines.draft-test-proxy-failed")
  if (code === "MACHINE_OFFLINE") return t("machines.draft-test-offline")
  if (code === "TIMEOUT") return t("machines.draft-test-timeout")
  if (code === "CANCELLED") return t("machines.draft-test-cancelled")
  return t("machines.connection-test-failed")
}

function machineErrorDetail(result) {
  if (!result || typeof result !== "object") return ""
  const code = typeof result.errorCode === "string" ? result.errorCode : ""
  const localHome = typeof result.localHome === "string" && result.localHome !== "" ? result.localHome : ""
  if (code === "AUTH_AGENT_UNAVAILABLE") return t("machines.error-detail-auth-agent-unavailable")
  if (code === "AUTH_KEY_INVALID") return localHome !== "" ? t("machines.error-detail-auth-key-invalid-local", [localHome]) : t("machines.error-detail-auth-key-invalid")
  if (code === "AUTH_LOCAL_UNAVAILABLE") return t("machines.error-detail-auth-local-unavailable", [localHome !== "" ? localHome : "~"])
  if (code === "AUTH_FAILED") return localHome !== "" ? t("machines.error-detail-auth-failed-local", [localHome]) : t("machines.error-detail-auth-failed")
  if (code === "PROXY_FAILED") return t("machines.error-detail-proxy-failed")
  return typeof result.error === "string" ? result.error : code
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
  for (const [key, label, word, tone] of specs) {
    const row = el("div", "machine-step")
    row.dataset.step = key
    row.dataset.tone = tone
    row.append(el("span", "machine-step-label", label), el("span", "machine-step-state", word))
    wrap.append(row)
  }
  return wrap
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

export { machineErrorDetail }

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
  const detail = machineErrorDetail(result)
  if (detail !== "" && detail !== summary) {
    wrap.append(el("p", "machine-wizard-note machine-draft-detail", detail))
  }
  const blocked = result.state === "host_key_changed" || result.errorCode === "HOST_KEY_CHANGED"
  if (result.needsTrust === true && !blocked) {
    const trust = draftTrustBox(result, options.onConfirm, busy)
    if (trust) wrap.append(trust)
  }
  return wrap
}
