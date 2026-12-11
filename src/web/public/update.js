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
    line.textContent = `当前 ${status.current}，更新查不到`
    button.hidden = true
    return
  }
  if (status.updateAvailable && status.latest) {
    line.textContent = status.installed
      ? `当前 ${status.current}，可更新到 ${status.latest}`
      : `当前 ${status.current}，${status.latest} 已发布（开发目录不在这里安装）`
    button.hidden = status.installed !== true
    button.disabled = false
    button.textContent = "安装更新"
    return
  }
  line.textContent = `当前 ${status.current}`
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
  button.textContent = "正在安装…"
  try {
    const applied = await request(UPDATE_API, { method: "POST", body: { confirm: true }, timeoutMs: LONG_REQUEST_MS })
    if (els.updateLine) {
      els.updateLine.textContent =
        applied.restarted === false ? `已切到 ${applied.to}，但服务没重启，请手动重启一次` : `已切到 ${applied.to}，正在重启`
    }
    toast(`已更新到 ${applied.to}`)
  } catch (error) {
    button.disabled = false
    button.textContent = "安装更新"
    toast(error instanceof Error ? error.message : "安装失败")
  }
}

export { UPDATE_API, renderUpdateStatus, loadUpdateStatus, installUpdate }
