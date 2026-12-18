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
    toast(`切换开发模式失败：${messageOf(error)}`)
    return
  }
  onChanged()
  toast(
    state.devMode
      ? "开发模式已开：显示提案与 self_edit 面板"
      : "开发模式已关：隐藏提案与 self_edit 面板",
  )
}
