import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const NOTE = "官方文档里这一行的说明会很长，超过两行以后才会出现详情按钮，否则它不该占位。再多写一点让它稳稳地超过两行。"

function row(key: string): string {
  return [
    `<div class="setting-row" data-key="${key}" data-block="turn" data-tier="basic">`,
    `<div class="setting-main"><div class="setting-head"><span class="setting-label">${key}</span>`,
    `<button class="setting-more" type="button" aria-label="说明" aria-describedby="setting-notes-${key}"></button></div>`,
    `<div class="setting-control"><input class="setting-input setting-number" type="text" value="12"></div></div>`,
    `<div class="setting-bar"><span class="setting-meta"><span class="setting-bounds">1 – 12</span>`,
    `<span class="setting-unit">个</span><span class="setting-default">默认 2</span></span>`,
    `<button class="btn-setting-save" type="button" hidden>保存</button>`,
    `<button class="btn-setting-reset" type="button">恢复默认</button></div>`,
    `<div class="setting-notes-wrap" id="setting-notes-${key}" hidden><p class="setting-notes">${NOTE}</p></div>`,
    `</div>`,
  ].join("")
}

const keys = ["turnModel", "turnEffort", "focusMaxConcurrent", "jobTimeoutMinutes", "heartbeatIdleMinutes"]
const html = [
  `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`,
  `<style>${styles}</style>`,
  `<style>.settings-host { width: 440px; margin: 0 auto; }</style></head><body>`,
  `<div class="settings-host">`,
  `<section class="settings-panel" id="settings-panel" aria-label="设置">`,
  `<div class="settings-tools"><button class="settings-advanced" type="button">高级配置</button></div>`,
  `<div class="settings-body" id="settings-body"><div class="settings-group">`,
  `<h3 class="settings-group-title"><span class="settings-group-name">并发与任务</span><button class="settings-group-fold" type="button">收起</button></h3>`,
  keys.map(row).join(""),
  `</div></div></section></div></body></html>`,
].join("")

const fixtureUrl = `data:text/html;base64,${Buffer.from(html, "utf8").toString("base64")}`

const scan = String.raw`(() => {
  const label = (el) => {
    if (el === null || el === undefined) return "null"
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean) : []
    return el.tagName.toLowerCase() + (cls.length > 0 ? "." + cls.join(".") : "")
  }
  const shown = (el) => {
    if (el === null || el === undefined) return false
    const box = el.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  }
  const band = (el) => {
    const box = el.getBoundingClientRect()
    const x = Math.floor(box.left + box.width / 2) + 0.5
    let top = null
    let bottom = null
    let stolenBy = []
    for (let y = Math.floor(box.top) - 24; y <= Math.ceil(box.bottom) + 24; y += 1) {
      const probe = y + 0.5
      const hit = document.elementFromPoint(x, probe)
      const own = hit === el || (hit !== null && el.contains(hit))
      if (own) {
        if (top === null) top = y
        bottom = y
      }
    }
    const center = document.elementFromPoint(Math.floor(box.left + box.width / 2) + 0.5, Math.floor(box.top + box.height / 2) + 0.5)
    return {
      top,
      bottom,
      height: top === null ? 0 : bottom - top + 1,
      drawnHeight: Math.round(box.height),
      centerHit: label(center),
      centerOwn: center === el || (center !== null && el.contains(center)),
      box: { top: Math.round(box.top), bottom: Math.round(box.bottom) },
      left: Math.round(box.left),
      right: Math.round(box.right),
    }
  }
  const pairs = []
  const rows = Array.from(document.querySelectorAll(".setting-row"))
  for (const row of rows) {
    const reset = row.querySelector(".btn-setting-reset")
    const more = row.querySelector(".setting-more")
    if (!shown(reset) || !shown(more)) continue
    const a = band(reset)
    const b = band(more)
    const x = Math.floor(reset.getBoundingClientRect().left + reset.getBoundingClientRect().width / 2) + 0.5
    let stolen = 0
    let stolenRange = null
    let inMore = 0
    for (let y = a.top; y <= a.bottom; y += 1) {
      const hit = document.elementFromPoint(x, y + 0.5)
      const ownReset = hit === reset || (hit !== null && reset.contains(hit))
      const ownMore = hit === more || (hit !== null && more.contains(hit))
      if (ownMore && !ownReset) {
        stolen += 1
        stolenRange = stolenRange === null ? [y, y] : [stolenRange[0], y]
      }
    }
    const overlapTop = Math.max(a.top, b.top)
    const overlapBottom = Math.min(a.bottom, b.bottom)
    const overlapLeft = Math.max(a.left, b.left)
    const overlapRight = Math.min(a.right, b.right)
    const bandHeight = overlapBottom >= overlapTop ? overlapBottom - overlapTop + 1 : 0
    const bandWidth = overlapRight >= overlapLeft ? overlapRight - overlapLeft + 1 : 0
    pairs.push({
      key: row.dataset.key,
      reset: a,
      more: b,
      stolen,
      stolenRange,
      bandOverlap: bandHeight * bandWidth,
    })
  }
  const pseudo = (selector) => {
    const el = document.querySelector(selector)
    if (el === null) return null
    const after = getComputedStyle(el, "::after")
    const own = getComputedStyle(el)
    return { inset: after.inset, top: after.top, bottom: after.bottom, content: after.content, minHeight: own.minHeight }
  }
  const lines = []
  for (const row of rows) {
    const main = row.querySelector(".setting-main")
    const head = row.querySelector(".setting-head")
    const control = row.querySelector(".setting-control")
    if (main === null || head === null || control === null) continue
    const a = head.getBoundingClientRect()
    const b = control.getBoundingClientRect()
    lines.push({
      key: row.dataset.key,
      tracks: getComputedStyle(main).gridTemplateColumns.split(" ").length,
      head: { top: Math.round(a.top), bottom: Math.round(a.bottom), left: Math.round(a.left), right: Math.round(a.right) },
      control: { top: Math.round(b.top), bottom: Math.round(b.bottom), left: Math.round(b.left), right: Math.round(b.right) },
    })
  }
  const bar = document.querySelector(".setting-bar")
  const gaps = []
  const rights = []
  for (const row of document.querySelectorAll(".setting-row")) {
    const input = row.querySelector(".setting-input")
    const meta = row.querySelector(".setting-meta")
    if (input !== null) rights.push(Math.round(input.getBoundingClientRect().right))
    const first = meta === null ? null : Array.from(meta.children).find(shown)
    if (input === null || first === null) continue
    const inputBox = input.getBoundingClientRect()
    const rowBox = row.getBoundingClientRect()
    gaps.push({
      key: row.dataset.key,
      gap: Math.round((first.getBoundingClientRect().top - inputBox.bottom) * 100) / 100,
      inset: Math.round((rowBox.right - inputBox.right) * 100) / 100,
    })
  }
  return {
    hoverNone: matchMedia("(hover: none)").matches,
    pointerCoarse: matchMedia("(pointer: coarse)").matches,
    width: window.innerWidth,
    lines,
    pairs,
    folds: Array.from(document.querySelectorAll(".settings-group-fold")).filter(shown).map(band),
    advanced: Array.from(document.querySelectorAll(".settings-advanced")).filter(shown).map(band),
    gaps,
    rights,
    resetPseudo: pseudo(".btn-setting-reset"),
    morePseudo: pseudo(".setting-more"),
    savePseudo: pseudo(".btn-setting-save"),
    barMinHeight: bar === null ? "" : getComputedStyle(bar).minHeight,
    barHeight: bar === null ? 0 : Math.round(bar.getBoundingClientRect().height),
  }
})()`

interface Band {
  top: number
  bottom: number
  height: number
  drawnHeight: number
  centerHit: string
  centerOwn: boolean
  box: { top: number; bottom: number }
  left: number
  right: number
}

interface Pair {
  key: string
  reset: Band
  more: Band
  stolen: number
  stolenRange: [number, number] | null
  bandOverlap: number
}

type Line = {
  key: string
  tracks: number
  head: { top: number; bottom: number; left: number; right: number }
  control: { top: number; bottom: number; left: number; right: number }
}

interface Scan {
  hoverNone: boolean
  pointerCoarse: boolean
  width: number
  lines: Line[]
  pairs: Pair[]
  folds: Band[]
  advanced: Band[]
  gaps: Array<{ key: string; gap: number; inset: number }>
  rights: number[]
  resetPseudo: { inset: string; top: string; bottom: string; content: string; minHeight: string }
  morePseudo: { inset: string; top: string; bottom: string; content: string; minHeight: string }
  savePseudo: { inset: string; top: string; bottom: string; content: string; minHeight: string }
  barMinHeight: string
  barHeight: number
}

type Devtools = {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  createTarget: (url: string) => Promise<{ targetId: string; sessionId: string }>
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free devtools port"))))
    })
  })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForSocket(port: number, exited: () => boolean): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    assert.equal(exited(), false, "headless chrome exited before devtools answered")
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) })
      if (response.ok) {
        const body = (await response.json()) as { webSocketDebuggerUrl?: string }
        const url = String(body.webSocketDebuggerUrl ?? "")
        if (url !== "") return url
      }
    } catch {}
    await sleep(150)
  }
  throw new Error("headless chrome devtools did not answer within 20s")
}

function connect(socketUrl: string): Devtools {
  let nextId = 0
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
  const socket = new WebSocket(socketUrl)
  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true })
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true })
  })
  socket.addEventListener("message", (event: MessageEvent) => {
    const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
    const message = JSON.parse(raw) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } }
    if (message.id === undefined) return
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) entry.reject(new Error(String(message.error.message ?? "devtools rejected")))
    else entry.resolve(message.result ?? {})
  })
  const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
    await opened
    const id = (nextId += 1)
    return await new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`devtools command ${method} timed out`))
        }
      }, 20_000).unref()
    })
  }
  return {
    send,
    createTarget: async (url) => {
      const created = await send("Target.createTarget", { url })
      const targetId = String(created.targetId ?? "")
      const attached = await send("Target.attachToTarget", { targetId, flatten: true })
      return { targetId, sessionId: String(attached.sessionId ?? "") }
    },
  }
}

async function measure(devtools: Devtools, width: number, height: number, mobile: boolean): Promise<Scan> {
  const { sessionId } = await devtools.createTarget("about:blank")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile }, sessionId)
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = mobile
    ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]
    : [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  await devtools.send("Page.navigate", { url: fixtureUrl }, sessionId)
  const deadline = Date.now() + 10_000
  let ready = false
  while (!ready && Date.now() < deadline) {
    const reply = await devtools.send("Runtime.evaluate", { expression: `document.querySelectorAll(".setting-row").length`, returnByValue: true }, sessionId)
    ready = Number(reply.result === undefined ? 0 : (reply.result as { value?: number }).value ?? 0) > 0
    if (!ready) await sleep(100)
  }
  assert.equal(ready, true, "the settings fixture did not render")
  const reply = await devtools.send("Runtime.evaluate", { expression: scan, returnByValue: true }, sessionId)
  const value = reply.result === undefined ? undefined : (reply.result as { value?: Scan }).value
  assert.ok(value !== undefined && value !== null, "the hit scan returned no value")
  return value as Scan
}

function assertStackedRows(scan: Scan): void {
  assert.equal(scan.lines.length, 5, "five fixture rows carry both a label line and a control line")
  for (const line of scan.lines) {
    assert.equal(line.tracks, 1, `${line.key} must hold one track on a phone, got ${line.tracks}`)
    assert.ok(
      line.head.bottom <= line.control.top + 1,
      `${line.key} must paint its control under its label, but the label ends at ${line.head.bottom} and the control starts at ${line.control.top}`,
    )
  }
}

function assertPairedRows(scan: Scan): void {
  assert.equal(scan.lines.length, 5, "five fixture rows carry both a label line and a control line")
  for (const line of scan.lines) {
    assert.equal(line.tracks, 2, `${line.key} must keep two tracks in the drawer, got ${line.tracks}`)
    assert.ok(
      line.head.top < line.control.bottom && line.control.top < line.head.bottom,
      `${line.key} must share one line with its control, but the label is ${line.head.top}-${line.head.bottom} and the control is ${line.control.top}-${line.control.bottom}`,
    )
    assert.ok(
      line.control.left >= line.head.right - 1,
      `${line.key} must start its control right of the label, but the label ends at ${line.head.right} and the control starts at ${line.control.left}`,
    )
  }
}

test("settings hit bands do not overlap on a phone and desktop keeps its geometry", async () => {
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-hit-band-"))
  const port = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  let exited = false
  chrome.once("exit", () => {
    exited = true
  })
  try {
    const socketUrl = await waitForSocket(port, () => exited)
    const devtools = connect(socketUrl)
    const phone = await measure(devtools, 390, 1400, true)
    assert.equal(phone.hoverNone, true, "the phone probe has to claim a touch screen")
    assert.equal(phone.pointerCoarse, true, "the phone probe has to claim a coarse pointer")
    assert.equal(phone.pairs.length, 5, "five rows carry both 恢复默认 and 说明")
    assertStackedRows(phone)
    for (const pair of phone.pairs) {
      assert.ok(pair.reset.height >= 44, `恢复默认 in ${pair.key} is a 44px press target, got ${pair.reset.height}px (${pair.reset.top}-${pair.reset.bottom})`)
      assert.equal(pair.reset.centerOwn, true, `the middle of 恢复默认 in ${pair.key} belongs to it, but it hits ${pair.reset.centerHit}`)
      assert.ok(pair.more.height >= 44, `说明 in ${pair.key} is a 44px press target, got ${pair.more.height}px`)
      assert.equal(pair.stolen, 0, `no pixel of 恢复默认 in ${pair.key} may belong to 说明, but ${pair.stolen}px do (${JSON.stringify(pair.stolenRange)})`)
      assert.equal(pair.bandOverlap, 0, `the two bands in ${pair.key} may not share a pixel, but they overlap by ${pair.bandOverlap}px² (${pair.reset.top}-${pair.reset.bottom} vs ${pair.more.top}-${pair.more.bottom})`)
    }
    for (const fold of phone.folds) assert.ok(fold.height >= 44, `组详情 stays a 44px press target, got ${fold.height}px`)
    for (const fold of phone.folds) assert.equal(fold.drawnHeight, 24, `组详情 keeps its 24px box and lets the reach band be the 48px target, got ${fold.drawnHeight}px`)
    for (const advanced of phone.advanced) assert.ok(advanced.height >= 44, `高级配置 stays a 44px press target, got ${advanced.height}px`)
    assert.equal(phone.barMinHeight, "44px", "the phone action band keeps its 44px floor")
    assert.equal(phone.resetPseudo.inset, "-12px 0px", "恢复默认 keeps the 12px reach the base draws, so a 24px box offers a 48px target")
    assert.equal(phone.morePseudo.inset, "-12px 0px", "说明 keeps the same 12px reach instead of drawing itself taller")
    assert.equal(phone.resetPseudo.minHeight, "24px", "the drawn 恢复默认 box stays quiet; the band around it is what a finger presses")
    assert.equal(phone.morePseudo.minHeight, "24px", "the drawn 说明 box stays quiet for the same reason")
    assert.equal(phone.savePseudo.minHeight, "24px", "the drawn 保存 box stays quiet, even while a clean row hides it")
    for (const pair of phone.pairs) {
      assert.equal(pair.reset.drawnHeight, 24, `恢复默认 in ${pair.key} draws 24px, got ${pair.reset.drawnHeight}px`)
      assert.equal(pair.more.drawnHeight, 24, `说明 in ${pair.key} draws 24px, got ${pair.more.drawnHeight}px`)
    }
    assert.equal(phone.gaps.length, 5, "every fixture row carries a range hint under its value")
    for (const { key, gap, inset } of phone.gaps) {
      assert.ok(gap >= 0, `the value and its range hint in ${key} must not overlap, got ${gap}px`)
      assert.ok(inset <= 1, `the value in ${key} spans the whole row instead of ending in the left half, inset ${inset}px`)
    }
    assert.equal(new Set(phone.rights).size, 1, `every value ends on the same edge, whatever its row's band holds, but the rows ended at ${JSON.stringify(phone.rights)}`)

    const desktop = await measure(devtools, 1280, 1400, false)
    assert.equal(desktop.hoverNone, false, "the desktop probe keeps a hovering pointer")
    assert.equal(desktop.resetPseudo.inset, "-12px 0px", "above 900px 恢复默认 keeps its 12px reach")
    assert.equal(desktop.morePseudo.inset, "-12px 0px", "above 900px 说明 keeps its 12px reach")
    assert.equal(desktop.savePseudo.inset, "-12px 0px", "above 900px 保存 keeps its 12px reach")
    assert.equal(desktop.resetPseudo.minHeight, "24px", "above 900px the drawn box stays 24px and the band does the reaching")
    assert.equal(desktop.barMinHeight, "44px", "above 900px the action band is still 44px")
    assertPairedRows(desktop)
    for (const pair of desktop.pairs) {
      assert.equal(pair.reset.drawnHeight, 24, "the desktop box still draws 24px")
      assert.equal(pair.more.drawnHeight, 24, "the desktop 说明 box still draws 24px")
      assert.ok(pair.more.height >= 44, `desktop 说明 stays a press target, got ${pair.more.height}px`)
    }
  } finally {
    chrome.kill("SIGTERM")
    const stopped = await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000).then(() => false)])
    if (stopped !== true) chrome.kill("SIGKILL")
    await rmTree(profile)
  }
})
