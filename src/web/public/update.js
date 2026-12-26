import { t } from "./i18n.js"
import { els } from "./store.js"
import { LONG_REQUEST_MS, request, toast } from "./api.js"

const UPDATE_API = "/api/v1/update"

function renderUpdateStatus(status) {
  const row = els.updateRow
  const line = els.updateLine
  const button = els.updateInstall
  if (!row || !line || !button) return
  if (!status || typeof status.current !== "string") {
    row.hidden = true
    return
  }
  row.hidden = false
  if (status.error && !status.latest) {
    line.textContent = t("update.current-0-unable-to-check-for-updates", [status.current])
    button.hidden = true
    return
  }
  if (status.updateAvailable && status.latest) {
    line.textContent = status.installed
      ? t("update.current-0-can-update-to-1", [status.current, status.latest])
      : t("update.current-0-1-released-dev-directory-does-not", [status.current, status.latest])
    button.hidden = status.installed !== true
    button.disabled = false
    button.textContent = t("update.install-update")
    return
  }
  line.textContent = t("update.current-0", [status.current])
  button.hidden = true
}

async function loadUpdateStatus() {
  try {
    renderUpdateStatus(await request(UPDATE_API))
  } catch {
    renderUpdateStatus(null)
  }
}

async function installUpdate() {
  const button = els.updateInstall
  if (!button || button.disabled) return
  button.disabled = true
  button.textContent = t("update.installing")
  try {
    const applied = await request(UPDATE_API, { method: "POST", body: { confirm: true }, timeoutMs: LONG_REQUEST_MS })
    if (els.updateLine) {
      els.updateLine.textContent =
        applied.restarted === false ? t("update.switched-to-0-but-the-service-did-not-restar", [applied.to]) : t("update.switched-to-0-restarting", [applied.to])
    }
    toast(t("update.updated-to-0", [applied.to]))
  } catch (error) {
    button.disabled = false
    button.textContent = t("update.install-update")
    toast(error instanceof Error ? error.message : t("update.installation-failed"))
  }
}

export { loadUpdateStatus, installUpdate }
