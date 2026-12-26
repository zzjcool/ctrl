import { t } from "./i18n.js"
import { el, oneLine } from "./web-utils.js"
import { createChip } from "./chip.js"
import { createDisclosure } from "./disclosure.js"

function readStages(value) {
  if (!Array.isArray(value)) return []
  const stages = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    const title = typeof entry.title === "string" ? entry.title.trim() : ""
    if (!id || !title) continue
    stages.push({ id, title })
  }
  return stages
}

function readStageNames(value) {
  if (!Array.isArray(value)) return []
  const names = []
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const name = entry.trim()
    if (name === "") continue
    names.push(name)
  }
  return names
}

function focusStageInfo(item) {
  const source = item === null || typeof item !== "object" ? null : item
  const names = readStageNames(source === null ? null : source.stages)
  if (names.length === 0) return null
  const rawCurrent = source === null || typeof source.stageCurrent !== "string" ? "" : source.stageCurrent.trim()
  let at = rawCurrent === "" ? 0 : names.indexOf(rawCurrent)
  if (at < 0) at = 0
  const finished = source.state === "done" || source.state === "dropped" || source.state === "failed"
  const percent = finished ? 100 : Math.round((at / names.length) * 100)
  return {
    names,
    at,
    finished,
    percent,
    name: finished ? names[names.length - 1] : names[at],
    key: `${names.join("/")}#${at}#${finished ? "done" : "now"}`,
  }
}

function focusStageSegState(info, index) {
  if (info.finished) return "done"
  if (index < info.at) return "done"
  if (index === info.at) return "now"
  return "future"
}

const FOCUS_STAGE_PEEK_MS = 1100
const stageEnterTimers = new WeakMap()
const STAGE_AUTO_TIP_DEFAULT_MS = 3200
const STAGE_AUTO_TIP_FADE_MS = 220
let stageTipWired = false
let openStageTip = null
let stageAutoVirtual = null
const stageAuto = {
  durationMs: STAGE_AUTO_TIP_DEFAULT_MS,
  fadeMs: STAGE_AUTO_TIP_FADE_MS,
  seen: new Map(),
  pending: new Map(),
  queue: [],
  active: null,
  pumpScheduled: false,
}

function stageAutoSetTimer(fn, ms) {
  if (stageAutoVirtual !== null) {
    const task = { id: stageAutoVirtual.seq, at: stageAutoVirtual.now + Math.max(0, ms), fn, cancelled: false }
    stageAutoVirtual.seq += 1
    stageAutoVirtual.tasks.push(task)
    return { virtualId: task.id }
  }
  if (typeof window !== "undefined" && window && typeof window.setTimeout === "function") {
    return { realId: window.setTimeout(fn, ms) }
  }
  return null
}

function stageAutoClearTimer(token) {
  if (token === null || token === undefined) return
  if (token.virtualId !== undefined) {
    if (stageAutoVirtual !== null) {
      const task = stageAutoVirtual.tasks.find((entry) => entry.id === token.virtualId)
      if (task) task.cancelled = true
    }
    return
  }
  if (token.realId !== undefined) {
    if (typeof window !== "undefined" && window && typeof window.clearTimeout === "function") window.clearTimeout(token.realId)
    else if (typeof clearTimeout === "function") clearTimeout(token.realId)
  }
}

function stageAutoState() {
  const active = stageAuto.active
  return {
    durationMs: stageAuto.durationMs,
    fadeMs: stageAuto.fadeMs,
    active: active === null ? null : { key: active.key, focusId: active.focusId, stage: active.stage, phase: active.phase },
    queue: [...stageAuto.queue],
    pending: [...stageAuto.pending.keys()],
    seen: Object.fromEntries(stageAuto.seen),
    virtual: stageAutoVirtual !== null,
  }
}

function configureStageAutoTip(options) {
  if (options !== null && typeof options === "object") {
    if (Number.isFinite(options.durationMs) && options.durationMs > 0) stageAuto.durationMs = options.durationMs
    if (Number.isFinite(options.fadeMs) && options.fadeMs >= 0) stageAuto.fadeMs = options.fadeMs
  }
  return stageAutoState()
}

function installStageAutoTipFakeClock(startAt = 0) {
  const active = stageAuto.active
  if (active !== null) {
    stageAutoClearTimer(active.timer)
    stageAutoClearTimer(active.fadeTimer)
    active.timer = null
    active.fadeTimer = null
  }
  stageAutoVirtual = { now: Number.isFinite(startAt) ? startAt : 0, seq: 1, tasks: [] }
  if (active !== null) {
    if (active.phase === "fade") active.fadeTimer = stageAutoSetTimer(() => finishStageAutoTip(), stageAuto.fadeMs)
    else active.timer = stageAutoSetTimer(() => beginStageAutoFade(), stageAuto.durationMs)
  }
  return stageAutoState()
}

function advanceStageAutoTipClock(ms) {
  if (stageAutoVirtual === null) return stageAutoState()
  const delta = Number(ms)
  const target = stageAutoVirtual.now + (Number.isFinite(delta) && delta > 0 ? delta : 0)
  let guard = 0
  while (guard < 1000) {
    guard += 1
    let next = null
    for (const task of stageAutoVirtual.tasks) {
      if (task.cancelled || task.at > target) continue
      if (next === null || task.at < next.at || (task.at === next.at && task.id < next.id)) next = task
    }
    if (next === null) break
    stageAutoVirtual.tasks = stageAutoVirtual.tasks.filter((task) => task !== next && !task.cancelled)
    stageAutoVirtual.now = next.at
    next.fn()
  }
  stageAutoVirtual.now = target
  stageAutoVirtual.tasks = stageAutoVirtual.tasks.filter((task) => !task.cancelled)
  return stageAutoState()
}

function resetStageAutoTips() {
  closeStageTips()
  clearStageAutoQueue()
  stageAuto.seen.clear()
  if (stageAutoVirtual !== null) {
    stageAutoVirtual.tasks = []
    stageAutoVirtual.now = 0
  }
  return stageAutoState()
}

function flushStageAutoTips() {
  stageAuto.pumpScheduled = false
  pumpStageAutoQueue()
  return stageAutoState()
}

function installStageAutoTipWindowApi() {
  if (typeof window === "undefined" || !window || typeof window !== "object") return
  window.__ctrlStageAutoTip = {
    configure: configureStageAutoTip,
    installFakeClock: installStageAutoTipFakeClock,
    advance: advanceStageAutoTipClock,
    flush: flushStageAutoTips,
    reset: resetStageAutoTips,
    state: stageAutoState,
  }
}

function prefersReducedMotion() {
  if (typeof window === "undefined" || !window || typeof window.matchMedia !== "function") return false
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches === true
  } catch {
    return false
  }
}

function clearStageAutoQueue() {
  stageAuto.queue.length = 0
  stageAuto.pending.clear()
}

function cancelStageAutoActive(addOff = true) {
  const active = stageAuto.active
  if (active === null) return null
  stageAutoClearTimer(active.timer)
  stageAutoClearTimer(active.fadeTimer)
  active.timer = null
  active.fadeTimer = null
  const seg = active.seg
  if (seg && seg.classList) {
    seg.classList.remove("is-auto-out")
    seg.classList.remove("is-tip")
    if (addOff === true) seg.classList.add("is-tip-off")
  }
  stageAuto.pending.delete(active.key)
  stageAuto.active = null
  return active
}

function forgetStageAutoFocus(focusId) {
  stageAuto.seen.delete(focusId)
  if (stageAuto.active !== null && stageAuto.active.focusId === focusId) cancelStageAutoActive(true)
  for (let index = stageAuto.queue.length - 1; index >= 0; index -= 1) {
    const key = stageAuto.queue[index]
    const entry = stageAuto.pending.get(key)
    if (entry && entry.focusId === focusId) {
      stageAuto.queue.splice(index, 1)
      stageAuto.pending.delete(key)
    }
  }
}

function scheduleStageAutoPump() {
  if (stageAuto.pumpScheduled) return
  stageAuto.pumpScheduled = true
  const run = () => {
    stageAuto.pumpScheduled = false
    pumpStageAutoQueue()
  }
  if (typeof queueMicrotask === "function") queueMicrotask(run)
  else Promise.resolve().then(run)
}

function scheduleStageAutoCandidate(entry) {
  const run = () => considerStageAutoCandidate(entry)
  if (typeof queueMicrotask === "function") queueMicrotask(run)
  else Promise.resolve().then(run)
}

function considerStageAutoCandidate(entry) {
  if (entry === null || typeof entry !== "object" || !entry.seg) return
  if (typeof entry.seg.isConnected === "boolean" && entry.seg.isConnected === false) return
  const existing = stageAuto.pending.get(entry.key)
  if (stageAuto.seen.get(entry.focusId) === entry.key) {
    if (existing !== undefined) {
      const connected = typeof existing.seg.isConnected === "boolean" ? existing.seg.isConnected : true
      if (!connected || existing.seg !== entry.seg) {
        existing.seg = entry.seg
        existing.stage = entry.stage
        existing.word = entry.word
      }
    }
    return
  }
  stageAuto.seen.set(entry.focusId, entry.key)
  stageAuto.pending.set(entry.key, entry)
  stageAuto.queue.push(entry.key)
  scheduleStageAutoPump()
}

function stageInteractionBusy() {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return false
  try {
    return document.querySelector(".focus-stage-seg:hover") !== null || document.querySelector(".focus-stage-seg:focus") !== null
  } catch {
    return false
  }
}

function pumpStageAutoQueue() {
  if (stageAuto.active !== null || openStageTip !== null) return
  if (stageInteractionBusy()) return
  let found = -1
  for (let index = 0; index < stageAuto.queue.length; index += 1) {
    const key = stageAuto.queue[index]
    const entry = stageAuto.pending.get(key)
    if (entry === undefined) {
      stageAuto.queue.splice(index, 1)
      index -= 1
      continue
    }
    const seg = entry.seg
    if (typeof seg.isConnected === "boolean" && seg.isConnected === false) {
      stageAuto.queue.splice(index, 1)
      stageAuto.pending.delete(key)
      index -= 1
      continue
    }
    const rect = typeof seg.getBoundingClientRect === "function" ? seg.getBoundingClientRect() : null
    if (rect !== null && rect.width > 0 && rect.height > 0) {
      found = index
      break
    }
  }
  if (found < 0) return
  const key = stageAuto.queue.splice(found, 1)[0]
  const entry = stageAuto.pending.get(key)
  stageAuto.pending.delete(key)
  if (entry !== undefined) startStageAutoTip(entry)
}

function startStageAutoTip(entry) {
  const seg = entry.seg
  if (!seg || !seg.classList || openStageTip !== null || stageAuto.active !== null) return
  seg.classList.remove("is-tip-off")
  seg.classList.remove("is-auto-out")
  seg.classList.add("is-tip")
  const active = { key: entry.key, focusId: entry.focusId, stage: entry.stage, seg, phase: "show", timer: null, fadeTimer: null }
  stageAuto.active = active
  wireStageTips()
  positionStageTip(seg)
  scheduleStagePosition(seg)
  active.timer = stageAutoSetTimer(() => beginStageAutoFade(), stageAuto.durationMs)
}

function beginStageAutoFade() {
  const active = stageAuto.active
  if (active === null || active.phase !== "show") return
  active.timer = null
  if (prefersReducedMotion()) {
    finishStageAutoTip()
    return
  }
  active.phase = "fade"
  if (active.seg && active.seg.classList) active.seg.classList.add("is-auto-out")
  active.fadeTimer = stageAutoSetTimer(() => finishStageAutoTip(), stageAuto.fadeMs)
}

function finishStageAutoTip() {
  const active = stageAuto.active
  if (active === null) return
  stageAutoClearTimer(active.timer)
  stageAutoClearTimer(active.fadeTimer)
  active.timer = null
  active.fadeTimer = null
  const seg = active.seg
  if (seg && seg.classList) {
    seg.classList.remove("is-auto-out")
    seg.classList.remove("is-tip")
    seg.classList.add("is-tip-off")
  }
  stageAuto.active = null
  stageAuto.pending.delete(active.key)
  scheduleStageAutoPump()
}

function promoteStageAutoTip(seg) {
  const active = stageAuto.active
  if (active === null || active.seg !== seg) return false
  stageAutoClearTimer(active.timer)
  stageAutoClearTimer(active.fadeTimer)
  active.timer = null
  active.fadeTimer = null
  if (seg.classList) seg.classList.remove("is-auto-out")
  stageAuto.active = null
  stageAuto.pending.delete(active.key)
  clearStageAutoQueue()
  openStageTip = seg
  wireStageTips()
  return true
}

function closeStageTips() {
  cancelStageAutoActive(true)
  const tracked = openStageTip
  openStageTip = null
  const nodes = []
  if (tracked !== null) nodes.push(tracked)
  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    for (const node of document.querySelectorAll(".focus-stage-seg.is-tip")) if (!nodes.includes(node)) nodes.push(node)
    for (const node of document.querySelectorAll(".focus-stage-seg.is-auto-out")) if (!nodes.includes(node)) nodes.push(node)
    const active = document.activeElement
    if (active && typeof active.closest === "function" && active.closest(".focus-stage-seg") && !nodes.includes(active)) nodes.push(active)
  }
  for (const node of nodes) {
    if (node.classList) {
      node.classList.remove("is-tip")
      node.classList.remove("is-auto-out")
      node.classList.add("is-tip-off")
    }
    if (typeof node.blur === "function") node.blur()
  }
}

function closeStageTipsForInteraction() {
  clearStageAutoQueue()
  closeStageTips()
}

function closeStageTipsOnScroll(event) {
  const tipSeg = openStageTip !== null ? openStageTip : stageAuto.active !== null ? stageAuto.active.seg : null
  if (tipSeg === null) return
  const target = event && event.target
  if (target === window || target === document || target === document.documentElement || target === document.body) {
    closeStageTipsForInteraction()
    return
  }
  if (target && typeof target.contains === "function" && target.contains(tipSeg)) closeStageTipsForInteraction()
}

function wireStageTips() {
  if (stageTipWired || typeof document === "undefined" || typeof document.addEventListener !== "function") return
  stageTipWired = true
  document.addEventListener("click", (event) => {
    const target = event && event.target
    if (target && typeof target.closest === "function" && target.closest(".focus-stage-seg")) return
    closeStageTipsForInteraction()
  }, true)
  document.addEventListener("scroll", closeStageTipsOnScroll, true)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden === true) closeStageTipsForInteraction()
  })
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("scroll", closeStageTipsOnScroll, true)
    window.addEventListener("resize", () => closeStageTipsForInteraction(), true)
    window.addEventListener("popstate", () => closeStageTipsForInteraction())
    window.addEventListener("hashchange", () => closeStageTipsForInteraction())
  }
}

function placeStageTip(seg, tip) {
  if (typeof window === "undefined" || seg === null || typeof seg !== "object" || typeof seg.getBoundingClientRect !== "function") return
  if (tip === null || tip === undefined || typeof tip.getBoundingClientRect !== "function") return
  const segRect = seg.getBoundingClientRect()
  const tipRect = tip.getBoundingClientRect()
  const tipWidth = typeof tip.offsetWidth === "number" && tip.offsetWidth > 0 ? tip.offsetWidth : tipRect.width
  if (tipWidth <= 0 || tipRect.height <= 0) return
  const stage = typeof seg.closest === "function" ? seg.closest(".focus-stage") : null
  const bounds = stage !== null && typeof stage.getBoundingClientRect === "function" ? stage.getBoundingClientRect() : null
  const minCenter = bounds === null ? tipWidth / 2 : bounds.left + 4 + tipWidth / 2
  const maxCenter = bounds === null ? (window.innerWidth || 0) - tipWidth / 2 : bounds.right - 4 - tipWidth / 2
  const center = Math.max(minCenter, Math.min(segRect.left + segRect.width / 2, maxCenter))
  tip.style.left = `${Math.round(center - segRect.left)}px`
  tip.style.right = "auto"
}

function positionStageTip(seg) {
  if (seg === null || typeof seg !== "object" || typeof seg.querySelector !== "function") return
  placeStageTip(seg, seg.querySelector(".focus-seg-tip"))
}

function scheduleStagePosition(seg) {
  if (typeof window === "undefined" || seg === null || typeof seg !== "object") return
  const run = () => positionStageTip(seg)
  if (typeof queueMicrotask === "function") queueMicrotask(run)
  else Promise.resolve().then(run)
}

let stageResizeObserver = null

function observeStageSeg(seg) {
  if (typeof ResizeObserver !== "function" || seg === null || typeof seg !== "object") return
  if (stageResizeObserver === null) {
    stageResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const target = entry && entry.target
        if (!target || typeof target.closest !== "function") continue
        const owner = target.closest(".focus-stage-seg")
        if (owner !== null) positionStageTip(owner)
      }
      scheduleStageAutoPump()
    })
  }
  stageResizeObserver.observe(seg)
  const tip = typeof seg.querySelector === "function" ? seg.querySelector(".focus-seg-tip") : null
  if (tip !== null && tip !== seg) stageResizeObserver.observe(tip)
}

function stageSegHandlers(seg) {
  return {
    keydown(event) {
      if (!event || event.key !== "Escape") return
      if (typeof event.stopPropagation === "function") event.stopPropagation()
      if (typeof event.preventDefault === "function") event.preventDefault()
      closeStageTipsForInteraction()
    },
    click(event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation()
      const autoActive = stageAuto.active !== null && stageAuto.active.seg === seg
      if (autoActive) {
        promoteStageAutoTip(seg)
        if (typeof seg.focus === "function") seg.focus()
        positionStageTip(seg)
        scheduleStagePosition(seg)
        return
      }
      const wasTip = seg.classList && typeof seg.classList.contains === "function" ? seg.classList.contains("is-tip") : false
      closeStageTipsForInteraction()
      if (wasTip) {
        if (seg.classList) seg.classList.add("is-tip-off")
        return
      }
      if (seg.classList) {
        seg.classList.remove("is-tip-off")
        seg.classList.remove("is-auto-out")
        seg.classList.add("is-tip")
      }
      openStageTip = seg
      wireStageTips()
      if (typeof seg.focus === "function") seg.focus()
      positionStageTip(seg)
      scheduleStagePosition(seg)
    },
    pointerover(event) {
      const touchPointer = event && event.pointerType === "touch"
      if (!touchPointer && stageAuto.active !== null) {
        if (stageAuto.active.seg === seg) cancelStageAutoActive(false)
        else cancelStageAutoActive(true)
        clearStageAutoQueue()
      }
      if (seg.classList) seg.classList.remove("is-tip-off")
      if (!seg.classList || !seg.classList.contains("is-tip")) closeStageTips()
      positionStageTip(seg)
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => positionStageTip(seg))
      }
    },
    pointerout() {
      if (seg.classList) seg.classList.remove("is-tip-off")
      scheduleStageAutoPump()
    },
    blur() {
      scheduleStageAutoPump()
    },
    focus() {
      if (stageAuto.active !== null) {
        if (stageAuto.active.seg === seg) cancelStageAutoActive(false)
        else cancelStageAutoActive(true)
        clearStageAutoQueue()
      }
      positionStageTip(seg)
    },
  }
}

const stageSegListeners = new WeakMap()
const stageDelegatedEvents = [
  ["keydown", "keydown"],
  ["click", "click"],
  ["pointerover", "pointerover"],
  ["pointerout", "pointerout"],
  ["focusin", "focus"],
  ["focusout", "blur"],
]
let stageDelegationWired = false

function stageSegTarget(event) {
  const target = event && event.target
  if (!target || typeof target.closest !== "function") return null
  return target.closest(".focus-stage-seg")
}

function wireStageDelegation() {
  if (stageDelegationWired || typeof document === "undefined" || typeof document.addEventListener !== "function") return
  stageDelegationWired = true
  for (const [domType, handlerName] of stageDelegatedEvents) {
    document.addEventListener(domType, (event) => {
      const seg = stageSegTarget(event)
      if (seg === null) return
      if (domType === "pointerout" || domType === "focusout") {
        const related = event && event.relatedTarget
        if (related && typeof seg.contains === "function" && seg.contains(related)) return
      }
      const handlers = stageSegListeners.get(seg)
      if (!handlers) return
      handlers[handlerName](event)
    }, true)
  }
}

function wireStageSeg(seg) {
  wireStageDelegation()
  const handlers = stageSegHandlers(seg)
  stageSegListeners.set(seg, handlers)
  if (typeof seg.isConnected !== "boolean") {
    seg.addEventListener("keydown", handlers.keydown)
    seg.addEventListener("click", handlers.click)
    seg.addEventListener("pointerenter", handlers.pointerover)
    seg.addEventListener("pointerleave", handlers.pointerout)
    seg.addEventListener("blur", handlers.blur)
    seg.addEventListener("focus", handlers.focus)
  }
  observeStageSeg(seg)
}

function clearStageEnterTimer(wrap) {
  const token = stageEnterTimers.get(wrap)
  if (token === undefined || token === null) return
  if (typeof window !== "undefined" && window && typeof window.clearTimeout === "function") window.clearTimeout(token)
  else if (typeof clearTimeout === "function") clearTimeout(token)
  stageEnterTimers.delete(wrap)
}

function armStageEnter(wrap) {
  clearStageEnterTimer(wrap)
  const run = () => {
    stageEnterTimers.delete(wrap)
    if (!wrap.dataset || wrap.dataset.enter !== "1") return
    delete wrap.dataset.enter
    if (typeof wrap.removeAttribute === "function") wrap.removeAttribute("data-enter")
  }
  if (typeof window !== "undefined" && window && typeof window.setTimeout === "function") {
    stageEnterTimers.set(wrap, window.setTimeout(run, FOCUS_STAGE_PEEK_MS))
  } else if (typeof setTimeout === "function") {
    stageEnterTimers.set(wrap, setTimeout(run, FOCUS_STAGE_PEEK_MS))
  }
}

function focusStageBarsEl(source, info, wrap, prev, options) {
  const total = info.names.length
  const stageKey = info.key
  const labels = options !== null && typeof options === "object" && options.labels === true
  const enter = prev === undefined || prev === null || prev.stage !== stageKey
  const stageId = source !== null && source !== undefined && typeof source.id === "string" ? source.id : "item"
  wrap.dataset.percent = `${info.percent}%`
  wrap.dataset.stage = stageKey
  if (enter) {
    wrap.dataset.enter = "1"
    armStageEnter(wrap)
  }
  const bars = el("div", "focus-stages")
  const segs = []
  info.names.forEach((name, index) => {
    const state = focusStageSegState(info, index)
    const word = state === "done" ? t("tools.done") : state === "now" ? t("focus.in-progress") : t("focus.not-started")
    const seg = el("button", `focus-stage-seg is-${state}`)
    seg.type = "button"
    seg.dataset.state = state
    seg.dataset.stage = name
    seg.setAttribute("aria-label", `${name} · ${word}`)
    const tip = el("span", "focus-seg-tip", `${name} · ${word}`)
    tip.id = `focus-stage-tip-${stageId}-${index}`
    tip.setAttribute("role", "tooltip")
    seg.setAttribute("aria-describedby", tip.id)
    const track = el("span", "focus-seg-track")
    const fill = el("span", "focus-seg-fill")
    if (state === "now") fill.append(el("span", "focus-seg-sweep"))
    track.append(fill)
    seg.append(track, tip)
    if (labels) seg.append(el("span", "focus-seg-label", name))
    wireStageSeg(seg)
    segs.push(seg)
    bars.append(seg)
  })
  if (labels) wrap.classList.add("has-labels")
  wrap.append(bars)
  const target = segs[info.finished ? total - 1 : info.at]
  if (enter && target && target.classList) {
    target.classList.add("is-peek")
    if (typeof window !== "undefined" && window && typeof window.setTimeout === "function") {
      window.setTimeout(() => {
        if (target.classList) target.classList.remove("is-peek")
      }, FOCUS_STAGE_PEEK_MS)
    }
  }
  if (!labels && source !== null && source.state === "doing" && target) {
    scheduleStageAutoCandidate({
      key: `${stageId}#${info.at}#${info.name}`,
      focusId: stageId,
      seg: target,
      stage: info.name,
      word: t("focus.in-progress"),
    })
  } else if (!labels && source !== null) {
    forgetStageAutoFocus(stageId)
  }
  installStageAutoTipWindowApi()
  return wrap
}

function focusStageEl(item, prev, options) {
  const wrap = el("div", "focus-stage")
  const source = item === null || typeof item !== "object" ? null : item
  const info = focusStageInfo(source)
  if (info !== null) return focusStageBarsEl(source, info, wrap, prev, options)
  const stages = readStages(source === null ? null : source.plan)
  if (stages.length === 0) return wrap
  const at = stages.findIndex((stage) => stage.id === (source === null ? "" : source.stage))
  const line = el("div", "focus-stage-line")
  if (at >= 0) {
    const stage = stages[at]
    const flat = oneLine(stage.title)
    const short = flat.length > 24 ? `${flat.slice(0, 23)}…` : flat
    const doc = typeof document === "undefined" ? null : document
    const walked = source.state === "done" || (Number(source.relayCount) || 0) > 0
    const chip = createChip({
      label: walked ? `${at + 1}/${stages.length} ${short}` : short,
      state: "busy",
      className: "focus-stage-chip",
      doc,
    })
    line.append(chip)
    if (walked) {
      const track = el("span", "focus-stage-track")
      const fill = el("span", "focus-stage-fill")
      fill.style.width = `${Math.round(((at + 1) / stages.length) * 100)}%`
      track.append(fill)
      line.append(track)
    } else {
      line.append(el("span", "focus-stage-count", t("focus.planned-0-steps", [stages.length])))
    }
  } else {
    line.append(el("span", "focus-stage-count", t("focus.planned-0-steps", [stages.length])))
  }
  const toggle = el("button", "focus-stage-toggle", t("focus.plan"))
  toggle.type = "button"
  const list = el("ol", "focus-stage-list")
  stages.forEach((stage, index) => {
    const row = el("li", index === at ? "focus-stage-row is-now" : "focus-stage-row", stage.title)
    row.dataset.stage = stage.id
    list.appendChild(row)
  })
  wrap.append(line, toggle, list)
  createDisclosure({ mode: "hidden", nodes: { root: wrap, head: toggle, content: list }, open: false, stopPropagation: true })
  return wrap
}

installStageAutoTipWindowApi()

export { focusStageEl, focusStageBarsEl, focusStageInfo, focusStageSegState, closeStageTips, readStages, readStageNames, configureStageAutoTip, installStageAutoTipFakeClock, advanceStageAutoTipClock, flushStageAutoTips, resetStageAutoTips, stageAutoState as stageAutoTipState }
