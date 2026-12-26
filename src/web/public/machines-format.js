import { absoluteTime } from "./time-format.js"

const ACTION_LABELS = {
  create: "创建",
  update: "更新",
  delete: "删除",
  test: "测试连接",
  probe: "探测",
  trust: "信任主机密钥",
  retrust: "重新信任主机密钥",
  credential: "更新凭据",
}

function actionLabel(action) {
  return ACTION_LABELS[action] || action || "操作"
}

function credentialText(machine) {
  if (machine.kind === "local") return "本机无需凭据"
  if (machine.authType === "key") return machine.hasCredential ? `已保存私钥 ${machine.credentialHint}` : "密钥未保存"
  return "使用本机 ssh-agent"
}

function rootsText(machine) {
  if (machine.roots.length === 0) return "尚未配置目录"
  return machine.roots.map((root) => `${root.path}（${root.access}${root.label ? ` · ${root.label}` : ""}）`).join(" · ")
}

function healthSummary(machine) {
  const health = machine.health
  if (!health) return "尚未探测"
  const parts = [health.os, health.arch, health.home, health.shell, health.cwd].filter((item) => typeof item === "string" && item !== "")
  const latency = typeof health.latencyMs === "number" ? `${health.latencyMs}ms` : ""
  const stamp = health.checkedAt ? absoluteTime(health.checkedAt) : ""
  return [...parts, latency, stamp].filter((item) => item !== "").join(" · ") || "尚未探测"
}

function hostKeyText(machine) {
  if (machine.kind === "local") return "不适用"
  if (!machine.hostKey) return "尚未信任"
  return `${machine.hostKey.algo || "ssh"} · ${machine.hostKey.fingerprintMasked || machine.hostKey.fingerprint} · 已信任`
}

function auditDetailText(detail) {
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return ""
  const parts = []
  for (const key of ["name", "authType", "state", "errorCode", "fields", "algo", "fingerprint", "replaced"]) {
    const value = detail[key]
    if (value === undefined || value === null || value === "") continue
    if (typeof value === "string" || typeof value === "boolean") parts.push(`${key}=${String(value)}`)
    else if (Array.isArray(value)) parts.push(`${key}=${value.map(String).join(",")}`)
  }
  return parts.join(" · ")
}

function conflictReasons(error) {
  const data = error && typeof error === "object" && error.data && typeof error.data === "object" ? error.data : {}
  const parts = []
  if (Array.isArray(data.roles) && data.roles.length > 0) {
    parts.push(`仍被角色引用：${data.roles.map((role) => role && role.name ? role.name : String(role && role.id || "")).join("、")}`)
  }
  if (Array.isArray(data.focuses) && data.focuses.length > 0) {
    parts.push(`仍有运行中 Focus：${data.focuses.map((focus) => focus && focus.title ? focus.title : String(focus && focus.id || "")).join("、")}`)
  }
  return parts
}

function stepWord(step) {
  if (!step) return "未执行"
  if (step.skipped) return "已跳过"
  return step.ok ? "通过" : "失败"
}

function stepTone(step) {
  if (!step || step.skipped) return "muted"
  return step.ok ? "ok" : "fail"
}

export { actionLabel, credentialText, rootsText, healthSummary, hostKeyText, auditDetailText, conflictReasons, stepWord, stepTone }
