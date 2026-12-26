import { t } from "./i18n.js"
import { DEV_MODE_API } from "./constants.js"
import { messageOf, request, toast } from "./api.js"
import { state } from "./store.js"

export function applyDevMode(data) {
  if (!data || typeof data.devMode !== "boolean") return
  state.devMode = data.devMode
}

export async function refreshDevMode() {
  try {
    applyDevMode(await request(DEV_MODE_API))
  } catch {
  }
}

export async function toggleDevMode(onChanged) {
  const next = !state.devMode
  try {
    applyDevMode(await request(DEV_MODE_API, { method: "POST", body: { devMode: next } }))
  } catch (error) {
    toast(t("dev-mode.failed-to-switch-dev-mode-0", [messageOf(error)]))
    return
  }
  onChanged()
  toast(
    state.devMode
      ? t("dev-mode.dev-mode-on-showing-proposals-and-self-edit")
      : t("dev-mode.developer-mode-is-off-proposals-and-self-edi"),
  )
}
