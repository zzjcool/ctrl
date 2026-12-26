import { syncedNow } from "./time-sync.js"

function numberOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

const pad2 = (n) => String(n).padStart(2, "0")

function toDate(value) {
  const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""))
  if (!Number.isFinite(ms)) return null
  return new Date(ms)
}

function dayKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function dayLabel(date) {
  const now = new Date(typeof syncedNow === "function" ? syncedNow() : Date.now())
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const gap = Math.round((today.getTime() - day.getTime()) / 86_400_000)
  if (gap === 0) return "今天"
  if (gap === 1) return "昨天"
  if (date.getFullYear() === today.getFullYear()) return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  return dayKey(date)
}

function timeLabel(date) {
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  return dayKey(date) === dayKey(new Date(typeof syncedNow === "function" ? syncedNow() : Date.now()))
    ? hm
    : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`
}

function timeAgo(value) {
  const date = toDate(value)
  if (!date) return ""
  const diff = (typeof syncedNow === "function" ? syncedNow() : Date.now()) - date.getTime()
  if (diff < 0) return timeLabel(date)
  if (diff < 45_000) return "刚刚"
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

function absoluteTime(value) {
  const date = toDate(value)
  if (!date) return ""
  return `${dayKey(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ""
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const total = Math.round(ms / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h${pad2(minutes)}m`
  return `${minutes}m${pad2(seconds)}s`
}

function formatQueueWait(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ""
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${Math.max(1, seconds)} 秒`
  return `${Math.round(ms / 60_000)} 分钟`
}

function queueWaitLabel(job) {
  if (String(job.state || "") === "queued") return "排队中"
  if (typeof job.queuedMs !== "number" || !Number.isFinite(job.queuedMs)) return "—"
  const label = formatQueueWait(job.queuedMs)
  return label === "" ? "—" : `排队 ${label}`
}

export { numberOf, pad2, toDate, dayKey, dayLabel, timeLabel, timeAgo, absoluteTime, formatDuration, formatQueueWait, queueWaitLabel }
