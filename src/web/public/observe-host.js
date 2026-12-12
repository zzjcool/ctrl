import { els } from "./store.js"
import { fill } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { request } from "./api.js"
import { DASH, countText, bytesText, stampText } from "./format.js"
import { statCard } from "./ui.js"
import { objectOf } from "./observe-read.js"

const HOST_API = "/api/v1/host"
const HOST_POLL_MS = 1_000
const hostView = { sample: null, loaded: false, error: false }

function hostField(source, name) {
  const value = source === null || source === undefined ? null : source[name]
  return numberOf(value)
}

function hostText(source, name) {
  const value = source === null || source === undefined ? null : source[name]
  return typeof value === "string" && value !== "" ? value : null
}

function percentValue(value) {
  const amount = numberOf(value)
  return amount === null ? DASH : `${amount.toFixed(1)}%`
}

function rateValue(value) {
  const amount = numberOf(value)
  return amount === null ? DASH : `${bytesText(amount)}/s`
}

function readHost(payload) {
  const root = objectOf(payload)
  if (root === null) return null
  const sample = objectOf(root.sample)
  const today = objectOf(root.today)
  const cpu = objectOf(sample === null ? null : sample.cpu)
  const memory = objectOf(sample === null ? null : sample.memory)
  const network = objectOf(sample === null ? null : sample.network)
  const focus = objectOf(today === null ? null : today.focus)
  const workers = objectOf(today === null ? null : today.workers)
  return {
    at: hostText(sample, "at"),
    cpuPercent: hostField(cpu, "percent"),
    cores: hostField(cpu, "cores"),
    memoryPercent: hostField(memory, "percent"),
    memoryUsed: hostField(memory, "usedBytes"),
    memoryTotal: hostField(memory, "totalBytes"),
    rx: hostField(network, "rxBytesPerSec"),
    tx: hostField(network, "txBytesPerSec"),
    focusDone: hostField(focus, "done"),
    focusDropped: hostField(focus, "dropped"),
    focusActive: hostField(focus, "active"),
    workerTotal: hostField(workers, "total"),
    workerRunning: hostField(workers, "running"),
    workerSucceeded: hostField(workers, "succeeded"),
    workerFailed: hostField(workers, "failed"),
    workerTimeout: hostField(workers, "timeout"),
    workerKilled: hostField(workers, "killed"),
  }
}

function renderHost(view) {
  if (els.observeHostMachine === null || els.observeHostMachine === undefined) return
  if (els.observeHostStamp !== null && els.observeHostStamp !== undefined) {
    els.observeHostStamp.textContent = view === null || view.at === null ? DASH : `每秒 · ${stampText(view.at)}`
  }
  const cores = view === null ? null : view.cores
  const memoryUsed = view === null ? null : view.memoryUsed
  const memoryTotal = view === null ? null : view.memoryTotal
  const memoryNote = memoryUsed === null || memoryTotal === null ? DASH : `${bytesText(memoryUsed)} / ${bytesText(memoryTotal)}`
  fill(els.observeHostMachine, [
    statCard({
      label: "CPU",
      value: percentValue(view === null ? null : view.cpuPercent),
      note: cores === null ? DASH : `${countText(cores)} 核`,
    }),
    statCard({
      label: "内存",
      value: percentValue(view === null ? null : view.memoryPercent),
      note: memoryNote,
    }),
    statCard({
      label: "网络 下载",
      value: rateValue(view === null ? null : view.rx),
      note: `上传 ${rateValue(view === null ? null : view.tx)}`,
    }),
  ])
  if (els.observeHostToday === null || els.observeHostToday === undefined) return
  const dropped = view === null ? null : view.focusDropped
  const active = view === null ? null : view.focusActive
  const focusNote = dropped === null || active === null ? DASH : `dropped ${countText(dropped)} · 进行中 ${countText(active)}`
  const running = view === null ? null : view.workerRunning
  const succeeded = view === null ? null : view.workerSucceeded
  const failed = view === null ? null : view.workerFailed
  const timeout = view === null ? null : view.workerTimeout
  const killed = view === null ? null : view.workerKilled
  const parts = []
  if (succeeded !== null) parts.push(`成功 ${countText(succeeded)}`)
  if (failed !== null) parts.push(`失败 ${countText(failed)}`)
  if (timeout !== null) parts.push(`超时 ${countText(timeout)}`)
  if (killed !== null && killed > 0) parts.push(`其他结束 ${countText(killed)}`)
  if (running !== null) parts.push(`在跑 ${countText(running)}`)
  fill(els.observeHostToday, [
    statCard({
      label: "今日 Focus 解决",
      value: countText(view === null ? null : view.focusDone),
      note: focusNote,
      emphasis: true,
    }),
    statCard({
      label: "今日 Worker 派单",
      value: countText(view === null ? null : view.workerTotal),
      note: parts.length === 0 ? DASH : parts.join(" · "),
      emphasis: true,
    }),
  ])
}

let hostBusy = false
let hostTimer = 0

async function refreshHost() {
  if (hostBusy) return false
  hostBusy = true
  try {
    const payload = await request(HOST_API)
    const view = readHost(payload)
    if (view === null) throw new Error("host payload is not an object")
    hostView.sample = view
    hostView.loaded = true
    hostView.error = false
    renderHost(view)
    return true
  } catch {
    hostView.error = true
    renderHost(null)
    return false
  } finally {
    hostBusy = false
  }
}

function startHostLive() {
  stopHostLive()
  if (typeof window !== "undefined" && typeof window.setInterval === "function") {
    hostTimer = window.setInterval(() => void refreshHost(), HOST_POLL_MS)
  }
  renderHost(null)
  void refreshHost()
}

function stopHostLive() {
  if (hostTimer !== 0 && typeof window !== "undefined" && typeof window.clearInterval === "function") {
    window.clearInterval(hostTimer)
  }
  hostTimer = 0
}

export {
  HOST_API,
  HOST_POLL_MS,
  hostView,
  readHost,
  renderHost,
  refreshHost,
  startHostLive,
  stopHostLive,
}
