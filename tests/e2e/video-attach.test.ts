import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createAttachmentLlm } from "../../src/media/files.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { rmTree } from "../support/scratch.ts"
import {
  consoleErrors,
  connect,
  freePort,
  launchChrome,
  mouseClick,
  openPage,
  pointOf,
  pressKey,
  setInputFiles,
  sleep,
  tapPoint,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/browser-e2e.ts"

const WEBM_B64 =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAMHEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggElTbuMU6uEHFO7a1OsggLx7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjIuMTIuMTA0V0GNTGF2ZjYyLjEyLjEwNESJiECPQAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYhmor0D/jL8fpyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAX14QDgkLCBoLqBWpqBAlWwhFW5gQESVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjIuMTIuMTA0c3PWY8CLY8WIZqK9A/4y/H5nyKFFo4dFTkNPREVSRIeUTGF2YzYyLjI4LjEwNCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1QUXngQCj14EAAIDwBQCdASqgAFoAAEcIhYWIhYSIAgICdaoD+AIGmhPghqqTXcQ6qk13EOqpNdxDqqTXcQ6qk13EGAD+86T//vvh73w974f5xf/ugT90CfugT/3NoKOYgQBkABECAAEQEAAYABhYL/QACICBAAAAo5iBAMgAEQIAARAQABgAGFgv9AAIgIEAAACjmIEBLAARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQGQABECAAEQEAAYABhYL/QACICBAAAAo5iBAfQAEQIAARAQABgAGFgv9AAIgIEAAACjmIECWAARAgABEBAAGAAYWC/0AAiAgQAAAKOXgQK8APEBAAEQEBRgAGFgv9AAIgIEAACjmIEDIAARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQOEABECAAEQEAAYABhYL/QACICBAAAAHFO7a5G7j7OBALeK94EB8YIBpvCBAw=="

const MP4_B64 =
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAN9tZGF0AAAAaGW4AAR4jFAAEA2OAAIA8cAAQKJOTk5OTk5OTk5r9S0tLS0tLS0tLV11111111111111111111111111111//H+C0gHAQGCWXxAAREIAAaA6wanLKpy8DkRpYciNLOsyWtra2tra2trgAAAAB2HgAH5Hg9gAAAAIYeAAvkH4PYAAAAAIYeAA/kDeD2AAAAAIYeABPkBPg9gAAAAIYeABfkBng9gAAAAIYeABvkB3g9gAAAAIYeAB/kB3g9gAAAAIYeACPkB3g9gAAAAIYeACfkB3g9gAAANDbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAm10cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAKAAAABaAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHlbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAKABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABkG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAVBzdGJsAAAAsHN0c2QAAAAAAAAAAQAAAKBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAKAAWgBIAAAASAAAAAAAAAABGUxhdmM2Mi4yOC4xMDQgbGlib3BlbmgyNjQAAAAAAAAAGP//AAAAJmF2Y0MBQtAL/+EAD2dC0AuMaCjXkwEB4RCNQAEABGjOPIAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAGGoAAABrgAAAAYc3R0cwAAAAAAAAABAAAACgAABAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAACgAAAAEAAAA8c3RzegAAAAAAAAAAAAAACgAAAGwAAAALAAAADAAAAAwAAAAMAAAADAAAAAwAAAAMAAAADAAAAAwAAAAUc3RjbwAAAAAAAAABAAAAMAAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTA0"

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"

const SHOTS = "/tmp/video-upload-shots"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }

const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }

class IdleModel implements LlmClient {
  readonly model = "fake-model"
  readonly requests: LlmCompleteRequest[] = []

  async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
    this.requests.push(request)
    return {
      text: "收到视频附件",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: "stop",
    }
  }
}

interface Fixture {
  devtools: Devtools
  url: string
  model: IdleModel
  files: { webm: string; mp4: string; png: string; avi: string; broken: string; big: string }
  close: () => Promise<void>
}

interface Point {
  x: number
  y: number
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

async function startFixture(): Promise<Fixture> {
  rmSync(SHOTS, { recursive: true, force: true })
  mkdirSync(SHOTS, { recursive: true })
  const base = mkdtempSync(path.join(tmpdir(), "ctrl-video-e2e-"))
  const root = path.join(base, "root")
  const workspace = path.join(base, "work")
  const profile = path.join(base, "chrome")
  const filesDir = path.join(base, "files")
  mkdirSync(root, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(profile, { recursive: true })
  mkdirSync(filesDir, { recursive: true })
  const files = {
    webm: path.join(filesDir, "phone-clip.webm"),
    mp4: path.join(filesDir, "camera-clip.mp4"),
    png: path.join(filesDir, "photo.png"),
    avi: path.join(filesDir, "legacy.avi"),
    broken: path.join(filesDir, "broken.mp4"),
    big: path.join(filesDir, "huge.mp4"),
  }
  writeFileSync(files.webm, Buffer.from(WEBM_B64, "base64"))
  writeFileSync(files.mp4, Buffer.from(MP4_B64, "base64"))
  writeFileSync(files.png, Buffer.from(PNG_1X1, "base64"))
  writeFileSync(files.avi, Buffer.from("RIFF0000AVI LIST", "utf8"))
  writeFileSync(files.broken, Buffer.from("not a video container", "utf8"))
  writeFileSync(files.big, Buffer.alloc(0))
  truncateSync(files.big, 100 * 1024 * 1024 + 1)
  const port = await freePort()
  const chrome = launchChrome(profile, port)
  const model = new IdleModel()
  const running: RunningServer = await startServer({
    root,
    agent: "video-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { enabled: false },
    createLlm: () => createAttachmentLlm(model),
  })
  const devtools = await connect(await waitForSocket(port))
  const close = async (): Promise<void> => {
    devtools.close()
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    await running.close()
    await rmTree(base)
  }
  return { devtools, url: `http://127.0.0.1:${running.port}/`, model, files, close }
}

class PageActions {
  private readonly fixture: Fixture
  readonly page: PageContext
  readonly viewport: Viewport

  constructor(fixture: Fixture, page: PageContext, viewport: Viewport) {
    this.fixture = fixture
    this.page = page
    this.viewport = viewport
  }

  async click(point: Point): Promise<void> {
    if (this.viewport.mobile) await tapPoint(this.fixture.devtools, this.page, point)
    else await mouseClick(this.fixture.devtools, this.page, point)
  }

  async upload(paths: string[]): Promise<void> {
    await setInputFiles(this.fixture.devtools, this.page, "#file", paths)
  }

  async cardRects(kind: string): Promise<{ main: Rect; remove: Rect; card: Rect }[]> {
    return await this.page.evaluate(`(() => {
      const cards = [...document.querySelectorAll('#composer-attach .composer-chip')].filter((card) => card.dataset.kind === ${JSON.stringify(kind)})
      const rect = (node) => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }
      return cards.map((card) => ({ main: rect(card.querySelector('.composer-chip-main')), remove: rect(card.querySelector('.composer-chip-x')), card: rect(card) }))
    })()`)
  }

  async waitToast(pattern: string): Promise<string> {
    await this.page.waitFor(`[...document.querySelectorAll('#toast .toast-entry')].some((node) => ${pattern}.test(node.textContent || ''))`, 10_000)
    return await this.page.evaluate<string>(`[...document.querySelectorAll('#toast .toast-entry')].map((node) => node.textContent || '').find((text) => ${pattern}.test(text)) || ''`)
  }

  async clearToasts(): Promise<void> {
    await this.page.evaluate(`(() => { for (const node of document.querySelectorAll('#toast .toast-entry')) node.click(); return true })()`)
    await sleep(150)
  }
}


async function setServerTheme(fixture: Fixture, theme: "light" | "dark"): Promise<void> {
  const response = await fetch(new URL("/api/settings", fixture.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: { theme } }),
  })
  assert.equal(response.ok, true, `server theme ${theme} accepted`)
}

async function waitReady(page: PageContext): Promise<void> {
  await page.waitFor(
    `Boolean(document.getElementById('preview-panel') && document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`,
    15_000,
  )
}

function acceptFacts(page: PageContext): Promise<Record<string, unknown>> {
  return page.evaluate(`(() => {
    const input = document.getElementById('file')
    const accept = input.getAttribute('accept') || ''
    return { accept, multiple: input.multiple, hidden: input.hidden, acceptHasImage: accept.includes('image/*'), acceptHasVideo: accept.includes('video/*'), acceptHasExt: ['.mp4', '.mov', '.m4v', '.webm', '.3gp'].every((ext) => accept.includes(ext)) }
  })()`)
}

function chipFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const strip = document.getElementById('composer-attach')
    const input = document.getElementById('input')
    const box = document.getElementById('composer-box')
    const rect = (node) => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }
    const cards = [...document.querySelectorAll('#composer-attach .composer-chip')].map((card) => {
      const video = card.querySelector('video')
      const img = card.querySelector('img.composer-chip-thumb')
      return {
        kind: card.dataset.kind || '',
        preview: card.dataset.preview || '',
        previewKind: card.dataset.previewKind || '',
        path: card.dataset.path || '',
        className: card.className,
        text: card.querySelector('.composer-chip-text')?.textContent || '',
        size: card.querySelector('.composer-chip-size')?.textContent || '',
        rect: rect(card),
        hasVideo: Boolean(video),
        video: video ? { src: video.getAttribute('src') || video.currentSrc, muted: video.muted, playsInline: video.playsInline, preload: video.preload, autoplay: video.autoplay, readyState: video.readyState, videoWidth: video.videoWidth, hasControls: video.controls } : null,
        hasImage: Boolean(img),
        imageLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
        previewKindAttr: card.querySelector('.composer-chip-main')?.getAttribute('data-preview-kind') || '',
        previewUrl: card.querySelector('.composer-chip-main')?.getAttribute('data-preview-url') || '',
      }
    })
    const stripRect = rect(strip)
    return {
      cards,
      strip: { ...stripRect, hidden: strip.hidden, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth, aboveBox: stripRect.y + stripRect.h <= rect(box).y + 1 },
      input: rect(input),
      box: rect(box),
      rootOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      attaching: document.getElementById('composer').classList.contains('is-attaching'),
    }
  })()`)
}

async function waitChips(page: PageContext, count: number): Promise<void> {
  await page.waitFor(
    `document.querySelectorAll('#composer-attach .composer-chip').length === ${count} && !document.getElementById('composer').classList.contains('is-attaching')`,
    20_000,
  )
}

async function pasteLongText(page: PageContext): Promise<void> {
  const text = Array.from({ length: 12 }, (_, index) => `粘贴的长文本第 ${index + 1} 行，和视频图片混排时保持稳定。`).join("\n")
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.focus()
    const data = new DataTransfer()
    data.setData('text/plain', ${JSON.stringify(text)})
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })
    input.dispatchEvent(event)
    return true
  })()`)
  await page.waitFor(`document.querySelectorAll('.composer-chip-paste').length === 1`, 5_000)
}

function previewFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const panel = document.getElementById('preview-panel')
    const body = document.getElementById('preview-panel-body')
    const video = body.querySelector('video.preview-video')
    const rect = (node) => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }
    return {
      hidden: panel.hidden,
      open: panel.classList.contains('is-open'),
      name: document.getElementById('preview-panel-name').textContent || '',
      width: Math.round(rect(panel).w),
      hasVideo: Boolean(video),
      video: video ? { src: video.getAttribute('src') || video.currentSrc, controls: video.controls, playsInline: video.playsInline, preload: video.preload, autoplay: video.autoplay, paused: video.paused, readyState: video.readyState, duration: video.duration } : null,
      bodyScrollWidth: body.scrollWidth,
      bodyClientWidth: body.clientWidth,
      rootOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

async function verifySelected(fixture: Fixture, actions: PageActions, label: string): Promise<void> {
  const page = actions.page
  const beforeInput = await page.evaluate<Rect>(`(() => { const r = document.getElementById('input').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
  await actions.upload([fixture.files.webm, fixture.files.png])
  await waitChips(page, 2)
  await pasteLongText(page)
  await waitChips(page, 3)
  const facts = await chipFacts(page)
  assert.equal(facts.cards.length, 3, `${label}: mixed chips`)
  assert.equal(new Set(facts.cards.map((card: any) => card.kind)).has("video"), true, `${label}: video chip kind`)
  const video = facts.cards.find((card: any) => card.kind === "video")
  assert.ok(video, `${label}: video chip`)
  assert.equal(video.preview, "true")
  assert.equal(video.previewKind, "video")
  assert.equal(video.previewKindAttr, "video")
  assert.match(String(video.previewUrl), /^\/media\/.*\.(webm|mp4)$/)
  assert.equal(video.hasVideo, true, `${label}: video thumb element`)
  assert.equal(video.video.muted, true)
  assert.equal(video.video.playsInline, true)
  assert.equal(video.video.preload, "metadata")
  assert.equal(video.video.autoplay, false)
  assert.equal(video.video.hasControls, false)
  assert.match(String(video.video.src), /^\/media\/.*\.webm$/)
  await page.waitFor(`(() => { const v = document.querySelector('.composer-chip[data-kind="video"] video'); return Boolean(v && v.readyState >= 1) })()`, 10_000)
  const image = facts.cards.find((card: any) => card.kind === "image")
  assert.equal(image.hasImage, true)
  assert.equal(image.imageLoaded, true)
  const paste = facts.cards.find((card: any) => card.kind === "paste")
  assert.ok(paste && paste.className.includes("composer-chip-paste"))
  assert.ok(facts.cards.every((card: any) => card.previewKind === "paste" || card.previewKind === "video" || card.previewKind === "image"))
  assert.equal(facts.rootOverflow <= 0, true, `${label}: no horizontal overflow`)
  assert.equal(facts.strip.aboveBox, true, `${label}: strip stays above composer box`)
  assert.equal(Math.abs(facts.input.h - beforeInput.h) <= 1, true, `${label}: input height stable`)
  assert.equal(facts.input.w > 120, true, `${label}: input not squeezed`)
  await page.screenshot(`${label}-selected.png`)
}

async function verifyChipPreview(fixture: Fixture, actions: PageActions, label: string): Promise<void> {
  const page = actions.page
  const rects = await actions.cardRects("video")
  assert.ok(rects.length > 0)
  await actions.click(pointOf(rects[0].main))
  await page.waitFor(`!document.getElementById('preview-panel').hidden && Boolean(document.querySelector('#preview-panel-body video.preview-video'))`, 10_000)
  await page.waitFor(`(() => { const v = document.querySelector('#preview-panel-body video.preview-video'); return Boolean(v && v.readyState >= 1) })()`, 10_000)
  await sleep(180)
  const facts = await previewFacts(page)
  assert.equal(facts.open, true)
  assert.equal(facts.hasVideo, true)
  assert.match(facts.name, /\.webm$/)
  assert.equal(facts.video.controls, true)
  assert.equal(facts.video.playsInline, true)
  assert.equal(facts.video.preload, "metadata")
  assert.equal(facts.video.autoplay, false)
  assert.match(String(facts.video.src), /^\/media\/.*\.webm$/)
  assert.equal(facts.rootOverflow <= 0, true, `${label}: preview no horizontal overflow`)
  assert.equal(facts.bodyScrollWidth <= facts.bodyClientWidth + 1, true, `${label}: preview body no overflow`)
  if (actions.viewport.mobile) assert.equal(facts.width, 390)
  await page.screenshot(`${label}-preview.png`)
  if (actions.viewport.mobile) {
    const back = await page.evaluate<Rect>(`(() => { const r = document.getElementById('preview-back').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
    await actions.click(pointOf(back))
  } else {
    await pressKey(fixture.devtools, page, "Escape", "Escape", 27)
  }
  await page.waitFor(`document.getElementById('preview-panel').hidden`, 5_000)
  const active = await page.evaluate<string>(`document.activeElement && document.activeElement.className || ''`)
  assert.match(active, /composer-chip-main/, `${label}: preview returns focus to chip`)
  await sleep(260)
}

async function removeAndReupload(fixture: Fixture, actions: PageActions): Promise<void> {
  const page = actions.page
  await sleep(200)
  const rects = await actions.cardRects("video")
  await actions.click(pointOf(rects[0].remove))
  await page.waitFor(`document.querySelectorAll('.composer-chip[data-kind="video"]').length === 0 && document.querySelectorAll('.composer-chip').length === 2`, 5_000)
  await actions.upload([fixture.files.webm])
  await waitChips(page, 3)
}

async function timelineFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.row-user')]
    const row = [...rows].reverse().find((item) => item.querySelector('.user-video'))
    if (!row) return { found: false }
    const wrap = row.querySelector('.user-video')
    const video = wrap.querySelector('video.user-video-player') || wrap.querySelector('video')
    const rect = (node) => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }
    return {
      found: true,
      text: row.textContent || '',
      hasVideo: Boolean(video),
      video: video ? { src: video.getAttribute('src') || video.currentSrc, controls: video.controls, playsInline: video.playsInline, preload: video.preload, autoplay: video.autoplay, paused: video.paused, readyState: video.readyState, duration: video.duration, currentTime: video.currentTime } : null,
      rect: rect(wrap),
      rootOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      previewBtn: Boolean(wrap.querySelector('.user-video-preview')),
    }
  })()`)
}

async function sendAndVerify(fixture: Fixture, actions: PageActions, label: string): Promise<void> {
  const page = actions.page
  const before = await page.evaluate<number>(`document.querySelectorAll('.row-user .user-video').length`)
  const beforeAgents = await page.evaluate<number>(`document.querySelectorAll('.row-agent').length`)
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.value = '请看这个视频'; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus(); return true })()`)
  if (actions.viewport.mobile) {
    const send = await page.evaluate<Rect>(`(() => { const r = document.getElementById('send').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
    await actions.click(pointOf(send))
  } else {
    await pressKey(fixture.devtools, page, "Enter", "Enter", 13)
  }
  await page.waitFor(`document.querySelectorAll('.row-user .user-video').length > ${before}`, 15_000)
  await page.waitFor(`document.querySelectorAll('.composer-chip').length === 0 && document.getElementById('input').value === ''`, 5_000)
  await page.waitFor(`document.querySelectorAll('.row-agent').length > ${beforeAgents}`, 15_000)
  await page.waitFor(`document.getElementById('run-panel').hidden === true`, 10_000)
  await sleep(420)
  await page.waitFor(`(() => { const vs = [...document.querySelectorAll('.row-user .user-video video')]; const v = vs[vs.length - 1]; return Boolean(v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0) })()`, 15_000)
  const facts = await timelineFacts(page)
  assert.equal(facts.found, true)
  assert.equal(facts.hasVideo, true)
  assert.equal(facts.previewBtn, true)
  assert.match(facts.text, /请看这个视频/)
  assert.equal(facts.video.controls, true, `${label}: timeline video controls`)
  assert.equal(facts.video.playsInline, true, `${label}: timeline inline playback`)
  assert.equal(facts.video.preload, "metadata")
  assert.equal(facts.video.autoplay, false)
  assert.equal(facts.video.paused, true, `${label}: no autoplay`)
  assert.match(String(facts.video.src), /^\/media\/.*\.webm$/)
  assert.equal(facts.rootOverflow <= 0, true, `${label}: timeline no horizontal overflow`)
  assert.equal(facts.rect.w <= actions.viewport.width, true, `${label}: video fits viewport`)
  const played = await page.evaluate<any>(`(async () => {
    const vs = [...document.querySelectorAll('.row-user .user-video video')]
    const video = vs[vs.length - 1]
    video.muted = true
    await video.play()
    const deadline = Date.now() + 2500
    while (video.currentTime <= 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
    const result = { currentTime: video.currentTime, readyState: video.readyState, duration: video.duration }
    video.pause()
    return result
  })()`)
  assert.equal(played.currentTime > 0, true, `${label}: video plays and advances`)
  await page.screenshot(`${label}-timeline.png`)
  const mediaUrl = String(facts.video.src).replace(/^https?:\/\/[^/]+/, "")
  const responses = fixture.devtools.events
    .filter((event) => event.method === "Network.responseReceived")
    .map((event) => event.params.response as { url?: string; status?: number; headers?: Record<string, string> } | undefined)
    .filter((response): response is { url?: string; status?: number; headers?: Record<string, string> } => Boolean(response && String(response.url || "").endsWith(".webm")))
  const range = responses.find((response) => Number(response.status) === 206)
  assert.ok(range, `${label}: browser requested media with 206 Range`)
  const headers = Object.fromEntries(Object.entries(range.headers || {}).map(([key, value]) => [key.toLowerCase(), String(value)]))
  assert.match(headers["content-type"] || "", /^video\/webm/)
  assert.equal(headers["accept-ranges"], "bytes")
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline && !JSON.stringify(fixture.model.requests).includes("[video attachment:")) await sleep(100)
  assert.equal(JSON.stringify(fixture.model.requests).includes("[video attachment:"), true, `${label}: model sees video attachment note`)
  assert.equal(JSON.stringify(fixture.model.requests).includes("[file missing:"), false, `${label}: model never sees video as missing`)
  assert.equal(mediaUrl.endsWith(".webm"), true)
  await verifyTimelinePreview(fixture, actions, label)
}

async function timelineTriggerRect(page: PageContext): Promise<Rect | null> {
  return await page.evaluate<Rect | null>(`(() => {
    const rows = [...document.querySelectorAll('.row-user')]
    const row = [...rows].reverse().find((item) => item.querySelector('.user-video'))
    const button = row && row.querySelector('.user-video-preview')
    if (!button) return null
    const r = button.getBoundingClientRect()
    return { x: r.x, y: r.y, w: r.width, h: r.height }
  })()`)
}

async function verifyTimelinePreview(fixture: Fixture, actions: PageActions, label: string): Promise<void> {
  const page = actions.page
  let opened = false
  let diag: Record<string, unknown> = {}
  for (let attempt = 0; attempt < 4 && !opened; attempt += 1) {
    await page.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.row-user')]
      const row = [...rows].reverse().find((item) => item.querySelector('.user-video'))
      const button = row && row.querySelector('.user-video-preview')
      if (button) button.scrollIntoView({ block: 'center', behavior: 'instant' })
      return true
    })()`)
    await sleep(150)
    const trigger = await timelineTriggerRect(page)
    assert.ok(trigger, `${label}: timeline preview trigger`)
    await actions.click(pointOf(trigger))
    await sleep(420)
    opened = await page.evaluate<boolean>(`!document.getElementById('preview-panel').hidden && Boolean(document.querySelector('#preview-panel-body video.preview-video'))`)
    if (!opened) {
      diag = await page.evaluate<Record<string, unknown>>(`(() => {
        const rows = [...document.querySelectorAll('.row-user')]
        const row = [...rows].reverse().find((item) => item.querySelector('.user-video'))
        const button = row && row.querySelector('.user-video-preview')
        const r = button ? button.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 }
        const x = r.x + r.width / 2
        const y = r.y + r.height / 2
        const hit = document.elementFromPoint(x, y)
        return { attempt: ${attempt}, point: { x, y }, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, hit: hit ? hit.tagName + '.' + (hit.className || '') : null, hidden: document.getElementById('preview-panel').hidden, active: document.activeElement ? document.activeElement.className : null, body: document.getElementById('preview-panel-body').innerHTML.slice(0, 300) }
      })()`)
    }
  }
  if (!opened) assert.fail(`${label}: timeline preview did not open after click: ${JSON.stringify(diag)}`)
  await page.waitFor(`!document.getElementById('preview-panel').hidden && Boolean(document.querySelector('#preview-panel-body video.preview-video'))`, 10_000)
  await sleep(160)
  const facts = await previewFacts(page)
  assert.equal(facts.open, true)
  assert.equal(facts.video.controls, true)
  assert.equal(facts.video.playsInline, true)
  assert.equal(facts.video.autoplay, false)
  assert.equal(facts.rootOverflow <= 0, true)
  if (actions.viewport.mobile) {
    const back = await page.evaluate<Rect>(`(() => { const r = document.getElementById('preview-back').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
    await actions.click(pointOf(back))
  } else {
    await pressKey(fixture.devtools, page, "Escape", "Escape", 27)
  }
  await page.waitFor(`document.getElementById('preview-panel').hidden`, 5_000)
  await sleep(180)
  const active = await page.evaluate<string>(`document.activeElement && (document.activeElement.className || '')`)
  assert.match(active, /user-video-preview/, `${label}: timeline preview returns focus to trigger`)
}

async function verifyReload(fixture: Fixture, actions: PageActions, label: string): Promise<void> {
  const page = actions.page
  const from = fixture.devtools.events.length
  await page.reload()
  await waitReady(page)
  await page.waitFor(`(() => { const vs = [...document.querySelectorAll('.row-user .user-video video')]; const v = vs[vs.length - 1]; return Boolean(v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0) })()`, 15_000)
  const facts = await timelineFacts(page)
  assert.equal(facts.hasVideo, true)
  assert.match(facts.text, /请看这个视频/)
  assert.equal(facts.video.controls, true)
  assert.equal(facts.rootOverflow <= 0, true)
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], `${label}: reload no console errors`)
}

async function verifyErrors(fixture: Fixture, actions: PageActions, label: string): Promise<void> {
  const page = actions.page
  await actions.clearToasts()
  await actions.upload([fixture.files.avi])
  const aviToast = await actions.waitToast(`/不支持的视频格式/`)
  assert.match(aviToast, /不支持的视频格式/)
  await waitChips(page, 0)
  await actions.clearToasts()
  await actions.upload([fixture.files.big])
  const bigToast = await actions.waitToast("/超过.*MB/")
  assert.match(bigToast, /超过/)
  await waitChips(page, 0)
  await actions.clearToasts()
  await actions.upload([fixture.files.broken])
  const brokenToast = await actions.waitToast(`/上传失败|无效|损坏/`)
  assert.match(brokenToast, /上传失败|视频/)
  await sleep(400)
  await waitChips(page, 0)
  assert.equal(await page.evaluate<boolean>(`document.getElementById('composer-progress').hidden`), true, `${label}: progress hidden after refusal`)
  await page.screenshot(`${label}-error.png`)
}

async function runScenario(fixture: Fixture, viewport: Viewport, theme: "light" | "dark"): Promise<void> {
  const label = `${viewport.mobile ? "mobile" : "desktop"}-${theme}`
  await setServerTheme(fixture, theme)
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, viewport, theme, SHOTS)
  try {
    assert.equal(await page.evaluate<string>(`document.documentElement.getAttribute('data-theme') || ''`), theme, `${label}: theme applied`)
    const accept = await acceptFacts(page)
    assert.equal(accept.acceptHasVideo, true, `${label}: accept includes video/*`)
    assert.equal(accept.acceptHasImage, true, `${label}: accept includes image/*`)
    assert.equal(accept.acceptHasExt, true, `${label}: accept includes video extensions`)
    assert.equal(accept.multiple, true)
    const actions = new PageActions(fixture, page, viewport)
    await verifySelected(fixture, actions, label)
    await verifyChipPreview(fixture, actions, label)
    await removeAndReupload(fixture, actions)
    await sendAndVerify(fixture, actions, label)
    await verifyReload(fixture, actions, label)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], `${label}: no console errors before errors`)
    const beforeErrors = fixture.devtools.events.length
    await verifyErrors(fixture, actions, label)
    const errors = consoleErrors(fixture.devtools.events, beforeErrors).filter((line) => !line.includes("status of 415"))
    assert.deepEqual(errors, [], `${label}: no unexpected console errors`)
    assert.equal(await page.evaluate<string>(`document.documentElement.getAttribute('data-theme') || ''`), theme, `${label}: theme kept through errors`)
  } finally {
    await page.close()
  }
}

test("PC and phone pick, preview, send, play, range-serve and reload video attachments", { timeout: 300_000 }, async () => {
  const fixture = await startFixture()
  try {
    await runScenario(fixture, DESKTOP, "light")
    await runScenario(fixture, DESKTOP, "dark")
    await runScenario(fixture, MOBILE, "light")
    await runScenario(fixture, MOBILE, "dark")
  } finally {
    await fixture.close()
  }
})
