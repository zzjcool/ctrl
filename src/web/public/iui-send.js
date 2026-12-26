import { t } from "./i18n.js"
import { api, request } from "./api.js"
import { dropOptimisticUser, insertOptimisticUser, refreshInbox } from "./composer-queue.js"
import { setIuiMainSender } from "./iui.js"
import { pollOnce } from "./polling.js"

async function iuiSend(payload) {
  const text = String(payload && payload.text ? payload.text : "")
  if (text.trim() === "") throw new Error(t("focus.message-is-empty"))
  const key = typeof payload.idempotencyKey === "string" && payload.idempotencyKey !== "" ? payload.idempotencyKey : `iui-${Date.now()}`
  const focusId = String(payload && payload.focusId ? payload.focusId : "")
  if (focusId !== "") {
    return await request(`/api/v1/focus/${encodeURIComponent(focusId)}/messages`, { method: "POST", body: { text, mode: "normal" } })
  }
  const optimistic = insertOptimisticUser(text)
  try {
    await api("/messages", { method: "POST", body: { text, idempotencyKey: key } })
  } catch (error) {
    dropOptimisticUser(optimistic)
    throw error
  }
  void refreshInbox()
  void pollOnce()
  return { ok: true }
}

setIuiMainSender(iuiSend)
