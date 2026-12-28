import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/log.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-gateway.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  noOverflow,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
} from "../support/cdp-page.ts"

const SHOTS = "/tmp/ctrl-upload-drag-shots"
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
const PDF_B64 = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n").toString("base64")
const MP4_B64 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypisom"),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from("isomiso2mp41"),
  Buffer.from("video-body"),
]).toString("base64")
const MP3_B64 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(16, 1)]).toString("base64")

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  llm: FakeLlm
  devtools: Devtools
  url: string
}

interface UploadControl {
  mode: "continue" | "fulfill" | "fail" | "hold"
  status: number
  body: Record<string, unknown>
}

interface DropFile {
  name: string
  type: string
  b64: string
}

const TEXT = {
  "zh-CN": {
    invalidVideo: "视频文件无效或已损坏",
    readFailed: "未能读取拖入的文件",
    empty: "文件为空",
    retry: "重试",
    dismiss: "关闭",
    network: "网络连接中断",
    timeout: "上传超时",
    tooLarge: "最大 25 MB",
    unsupportedVideo: "不支持的视频格式",
    server500: "服务端出错（HTTP 500）",
  },
  "en-US": {
    invalidVideo: "Video file is invalid or corrupted",
    readFailed: "Could not read the dropped file",
    empty: "The file is empty",
    retry: "Retry",
    dismiss: "Dismiss",
    network: "Network connection interrupted",
    timeout: "Upload timed out",
    tooLarge: "max 25 MB",
    unsupportedVideo: "Unsupported video format",
    server500: "Server error (HTTP 500)",
  },
} as const

async function startFixture(): Promise<{ fixture: Fixture; chrome: ReturnType<typeof spawnChrome> }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-upload-drag-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-upload-drag-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-upload-drag-chrome-"))
  const llm = await startFakeLlm()
  const running = await startServer({
    root,
    agent: "upload-drag-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const session = openSession("main", { home: running.ctx.agentHome })
  session.appendUserMessage("暖场消息")
  session.appendAssistantMessage({ text: "好的，已就绪。" })
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--hide-scrollbars"])
  const devtools = await connect(await waitForSocket(port))
  const url = `http://127.0.0.1:${running.port}/`
  return { fixture: { root, workspace, profile, running, llm, devtools, url }, chrome }
}

async function closeFixture(fixture: Fixture, chrome: ReturnType<typeof spawnChrome>): Promise<void> {
  await closeChrome(chrome)
  await fixture.llm.close()
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

async function setServerSetting(url: string, values: Record<string, string>): Promise<void> {
  const response = await fetch(new URL("/api/settings", url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values }),
  })
  assert.equal(response.ok, true, `settings ${JSON.stringify(values)} accepted`)
}

function dropExpression(files: DropFile[]): string {
  return `(() => {
    const dt = new DataTransfer()
    const files = ${JSON.stringify(files)}
    for (const entry of files) {
      const bin = atob(entry.b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
      dt.items.add(new File([bytes], entry.name, { type: entry.type }))
    }
    const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })
    document.getElementById("composer").dispatchEvent(event)
    return event.defaultPrevented
  })()`
}

async function dropFiles(page: PageContext, files: DropFile[]): Promise<boolean> {
  return await page.evaluate<boolean>(dropExpression(files))
}

function stateExpression(): string {
  return `(() => {
    const box = document.getElementById("composer-upload-failures")
    const composer = document.getElementById("composer")
    const rect = box.getBoundingClientRect()
    const outer = composer.getBoundingClientRect()
    return {
      chips: [...document.querySelectorAll("#composer-attach .composer-chip")].map((card) => ({
        kind: card.dataset.kind || "",
        path: card.dataset.path || "",
        previewKind: card.dataset.previewKind || "",
      })),
      rows: [...box.querySelectorAll(".composer-upload-failure")].map((row) => ({
        text: row.querySelector(".composer-upload-failure-text")?.textContent || "",
        buttons: [...row.querySelectorAll("button")].map((button) => ({
          text: button.textContent || "",
          label: button.getAttribute("aria-label") || "",
          disabled: button.disabled,
          tag: button.tagName,
        })),
      })),
      hidden: box.hidden,
      role: box.getAttribute("role") || "",
      within: box.hidden || (rect.left >= outer.left - 1 && rect.right <= outer.right + 1),
      attaching: composer.classList.contains("is-attaching"),
      progressHidden: document.getElementById("composer-progress").hidden,
      progressText: document.getElementById("composer-progress-text").textContent || "",
      inputDisabled: document.getElementById("input").disabled,
      url: location.href,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      toasts: [...document.querySelectorAll("#toast .toast-entry")].map((node) => node.textContent || ""),
    }
  })()`
}

async function stateOf(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(stateExpression())
}

async function waitState(page: PageContext, chips: number, rows: number): Promise<void> {
  await page.waitFor(
    `document.querySelectorAll("#composer-attach .composer-chip").length === ${chips} && document.querySelectorAll("#composer-upload-failures .composer-upload-failure").length === ${rows} && !document.getElementById("composer").classList.contains("is-attaching")`,
    20_000,
  )
}

async function clearToasts(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { for (const node of document.querySelectorAll("#toast .toast-entry")) node.click(); return true })()`)
  await sleep(120)
}

async function installUploadControl(page: PageContext): Promise<{ control: UploadControl; held: string[] }> {
  const control: UploadControl = { mode: "continue", status: 200, body: {} }
  const held: string[] = []
  page.devtools.on("Fetch.requestPaused", (params, sessionId) => {
    if (sessionId !== page.sessionId) return
    const requestId = String(params.requestId || "")
    if (control.mode === "hold") {
      held.push(requestId)
      return
    }
    const send = (method: string, body: Record<string, unknown>) => page.devtools.send(method, body, page.sessionId).catch(() => {})
    if (control.mode === "continue") {
      void send("Fetch.continueRequest", { requestId })
      return
    }
    if (control.mode === "fail") {
      void send("Fetch.failRequest", { requestId, errorReason: "ConnectionReset" })
      return
    }
    void send("Fetch.fulfillRequest", {
      requestId,
      responseCode: control.status,
      responseHeaders: [{ name: "content-type", value: "application/json; charset=utf-8" }],
      body: Buffer.from(JSON.stringify(control.body)).toString("base64"),
    })
  })
  await page.devtools.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/v1/agent/files*", requestStage: "Request" }] }, page.sessionId)
  return { control, held }
}

async function installFastTimeout(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const originalSend = XMLHttpRequest.prototype.send
    XMLHttpRequest.prototype.send = function (...args) {
      if (window.__ctrlFastTimeout) this.timeout = 120
      return originalSend.apply(this, args)
    }
    return true
  })()`)
}

async function openScenarioPage(
  fixture: Fixture,
  viewport: { width: number; height: number; mobile: boolean; dpr?: number },
  scheme: "light" | "dark",
  locale: "zh-CN" | "en-US",
): Promise<PageContext> {
  await setServerSetting(fixture.url, { theme: scheme, language: locale })
  const page = await openPage(fixture.devtools, fixture.url, viewport, scheme)
  await page.evaluate(`(() => { localStorage.clear(); localStorage.setItem("ctrl-theme", ${JSON.stringify(scheme)}); location.reload(); return true })()`)
  await page.waitFor(`Boolean(document.getElementById("timeline") && !document.getElementById("timeline").classList.contains("is-booting")) && document.documentElement.lang === ${JSON.stringify(locale)} && document.documentElement.getAttribute("data-theme") === ${JSON.stringify(scheme)}`, 20_000)
  await installFastTimeout(page)
  return page
}

async function dropWeComMix(page: PageContext): Promise<void> {
  const prevented = await dropFiles(page, [
    { name: "企业微信临时文件", type: "", b64: PNG_B64 },
    { name: "企业微信 报告 2026-12-28 很长很长很长 文件名.pdf", type: "application/octet-stream", b64: PDF_B64 },
    { name: "wecom_video.tmp", type: "", b64: MP4_B64 },
    { name: "语音消息", type: "", b64: MP3_B64 },
  ])
  assert.equal(prevented, true)
  await waitState(page, 4, 0)
  const state = await stateOf(page)
  const paths = state.chips.map((chip: { path: string }) => chip.path)
  const kinds = state.chips.map((chip: { kind: string }) => chip.kind)
  assert.deepEqual(paths.map((file: string) => path.extname(file)), [".png", ".pdf", ".mp4", ".mp3"])
  assert.deepEqual(kinds, ["image", "file", "video", "file"])
  assert.equal(state.progressHidden, true)
  assert.equal(state.overflow, 0)
  assert.equal(state.rows.length, 0)
  assert.equal(state.hidden, true)
}

async function dropMixedFailure(page: PageContext, label: string, text: (typeof TEXT)["zh-CN"]): Promise<void> {
  const prevented = await dropFiles(page, [
    { name: "ok.png", type: "", b64: PNG_B64 },
    { name: "bad.mp4", type: "video/mp4", b64: Buffer.from("not a video container").toString("base64") },
  ])
  assert.equal(prevented, true)
  await waitState(page, 5, 1)
  const state = await stateOf(page)
  assert.equal(state.role, "alert")
  assert.equal(state.within, true)
  assert.match(state.rows[0].text, /bad\.mp4/)
  assert.match(state.rows[0].text, new RegExp(text.invalidVideo))
  assert.equal(/网络错误|网络异常|Network error/.test(state.rows[0].text), false)
  assert.deepEqual(state.rows[0].buttons.map((button: { text: string }) => button.text), [text.retry, text.dismiss])
  assert.deepEqual(state.rows[0].buttons.map((button: { tag: string }) => button.tag), ["BUTTON", "BUTTON"])
  assert.equal(state.rows[0].buttons.every((button: { label: string }) => button.label.length > 0), true)
  assert.equal(state.toasts.some((entry: string) => entry.includes(text.invalidVideo)), true)
  await page.screenshot(`${SHOTS}/${label}-failure.png`)
  await page.evaluate(`document.querySelector("#composer-upload-failures .composer-upload-failure button").click()`)
  await page.waitFor(`!document.getElementById("composer").classList.contains("is-attaching") && document.querySelectorAll("#composer-upload-failures .composer-upload-failure").length === 1`)
  const retried = await stateOf(page)
  assert.equal(retried.chips.length, 5, "a failed retry never duplicates the successful attachment")
  assert.match(retried.rows[0].text, new RegExp(text.invalidVideo))
  await page.evaluate(`document.querySelectorAll("#composer-upload-failures .composer-upload-failure button")[1].click()`)
  await waitState(page, 5, 0)
  const cleared = await stateOf(page)
  assert.equal(cleared.hidden, true)
  assert.equal(cleared.inputDisabled, false)
  assert.equal(await page.evaluate<string>(`document.activeElement && document.activeElement.id || ""`), "input")
  await clearToasts(page)
}

async function dropUnreadableAndEmpty(page: PageContext, text: (typeof TEXT)["zh-CN"]): Promise<void> {
  await page.evaluate(`(() => {
    const event = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(event, "dataTransfer", {
      value: {
        files: [{ name: "promise.png", type: "", size: 10, lastModified: 1, arrayBuffer: async () => { throw new DOMException("NotReadableError") } }],
        items: [],
        types: [],
      },
    })
    document.getElementById("composer").dispatchEvent(event)
    return event.defaultPrevented
  })()`)
  await waitState(page, 5, 1)
  const unreadable = await stateOf(page)
  assert.match(unreadable.rows[0].text, new RegExp(text.readFailed))
  assert.equal(unreadable.chips.length, 5)
  await page.evaluate(`document.querySelectorAll("#composer-upload-failures .composer-upload-failure button")[1].click()`)
  await waitState(page, 5, 0)
  await dropFiles(page, [{ name: "empty.png", type: "", b64: "" }])
  await waitState(page, 5, 1)
  const empty = await stateOf(page)
  assert.match(empty.rows[0].text, new RegExp(text.empty))
  await page.evaluate(`document.querySelectorAll("#composer-upload-failures .composer-upload-failure button")[1].click()`)
  await waitState(page, 5, 0)
  await clearToasts(page)
}

async function dropItemsOnlyAndLink(page: PageContext, text: (typeof TEXT)["zh-CN"]): Promise<void> {
  await page.evaluate(`(() => {
    const bin = atob(${JSON.stringify(PNG_B64)})
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    const file = new File([bytes], "item-only.png", { type: "" })
    const event = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(event, "dataTransfer", { value: { files: [], items: [{ kind: "file", getAsFile: () => file }], types: [] } })
    document.getElementById("composer").dispatchEvent(event)
    return event.defaultPrevented
  })()`)
  await waitState(page, 6, 0)
  const items = await stateOf(page)
  assert.equal(items.chips[5].kind, "image")
  assert.equal(path.extname(items.chips[5].path), ".png")
  const urlBefore = items.url
  const prevented = await page.evaluate<boolean>(`(() => {
    const dt = new DataTransfer()
    dt.setData("text/uri-list", "file:///tmp/wecom-file.png")
    const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })
    document.getElementById("composer").dispatchEvent(event)
    return event.defaultPrevented
  })()`)
  assert.equal(prevented, true, "a link-only drop never navigates away")
  await page.waitFor(`[...document.querySelectorAll("#toast .toast-entry")].some((node) => /未能读取|Could not read/.test(node.textContent || ""))`, 5_000)
  const link = await stateOf(page)
  assert.equal(link.url, urlBefore)
  assert.equal(link.chips.length, 6)
  assert.equal(link.toasts.some((entry: string) => entry.includes(text.readFailed)), true)
  await clearToasts(page)
}

async function checkStatusError(
  page: PageContext,
  control: UploadControl,
  spec: { status: number; body: Record<string, unknown>; expect: string; text: (typeof TEXT)["zh-CN"] },
  chips: number,
): Promise<void> {
  control.mode = "fulfill"
  control.status = spec.status
  control.body = spec.body
  await dropFiles(page, [{ name: `err-${spec.status}.png`, type: "", b64: PNG_B64 }])
  await waitState(page, chips, 1)
  const state = await stateOf(page)
  assert.equal(state.rows[0].text.includes(spec.expect), true, `HTTP ${spec.status} shows the real reason: ${state.rows[0].text}`)
  assert.equal(/网络错误|网络异常|Network error/.test(state.rows[0].text), false, `HTTP ${spec.status} is not a network error`)
  assert.equal(state.chips.length, chips)
  assert.equal(state.rows[0].buttons.length, 2)
  await page.evaluate(`document.querySelectorAll("#composer-upload-failures .composer-upload-failure button")[1].click()`)
  await waitState(page, chips, 0)
  await clearToasts(page)
}

async function scenarioHttpErrors(page: PageContext, control: UploadControl, chips: number, text: (typeof TEXT)["zh-CN"]): Promise<void> {
  await checkStatusError(page, control, {
    status: 413,
    body: { error: "file is over the 26214400-byte limit", code: "upload.tooLarge", params: ["26214400"] },
    expect: text.tooLarge,
    text,
  }, chips)
  await checkStatusError(page, control, {
    status: 415,
    body: { error: "unsupported video format: mkv", code: "upload.unsupportedVideo", params: ["mkv"] },
    expect: text.unsupportedVideo,
    text,
  }, chips)
  await checkStatusError(page, control, {
    status: 400,
    body: { error: "file body is empty", code: "upload.empty" },
    expect: text.empty,
    text,
  }, chips)
  await checkStatusError(page, control, {
    status: 500,
    body: { error: "boom" },
    expect: text.server500,
    text,
  }, chips)
  control.mode = "continue"
}

async function scenarioNetworkAndTimeout(
  page: PageContext,
  control: UploadControl,
  held: string[],
  chips: number,
  text: (typeof TEXT)["zh-CN"],
): Promise<void> {
  control.mode = "fail"
  await dropFiles(page, [{ name: "retry-network.png", type: "", b64: PNG_B64 }])
  await waitState(page, chips, 1)
  const failed = await stateOf(page)
  assert.match(failed.rows[0].text, new RegExp(text.network))
  assert.equal(/网络错误|网络异常|Network error/.test(failed.rows[0].text), false)
  control.mode = "continue"
  await page.evaluate(`document.querySelector("#composer-upload-failures .composer-upload-failure button").click()`)
  await waitState(page, chips + 1, 0)
  const retried = await stateOf(page)
  const paths = retried.chips.map((chip: { path: string }) => chip.path)
  assert.equal(new Set(paths).size, paths.length, "retry adds exactly one attachment")
  assert.equal(path.extname(paths[paths.length - 1]), ".png")
  await clearToasts(page)

  control.mode = "hold"
  await page.evaluate(`window.__ctrlFastTimeout = true`)
  await dropFiles(page, [{ name: "slow.png", type: "", b64: PNG_B64 }])
  await waitState(page, chips + 1, 1)
  const timedOut = await stateOf(page)
  assert.match(timedOut.rows[0].text, new RegExp(text.timeout))
  assert.equal(/网络错误|网络异常|Network error/.test(timedOut.rows[0].text), false)
  await page.evaluate(`window.__ctrlFastTimeout = false`)
  control.mode = "continue"
  for (const requestId of held.splice(0)) {
    await page.devtools.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }, page.sessionId).catch(() => {})
  }
  await page.evaluate(`document.querySelectorAll("#composer-upload-failures .composer-upload-failure button")[1].click()`)
  await waitState(page, chips + 1, 0)
  await clearToasts(page)
}

async function runScenario(fixture: Fixture, device: "desktop" | "mobile", scheme: "light" | "dark", locale: "zh-CN" | "en-US"): Promise<void> {
  const label = `${device}-${scheme}-${locale}`
  const viewport = device === "mobile" ? { width: 390, height: 844, mobile: true, dpr: 3 } : { width: 1280, height: 900, mobile: false, dpr: 1 }
  const page = await openScenarioPage(fixture, viewport, scheme, locale)
  const from = fixture.devtools.events.length
  try {
    const { control, held } = await installUploadControl(page)
    const text = TEXT[locale] as (typeof TEXT)["zh-CN"]
    await dropWeComMix(page)
    await page.screenshot(`${SHOTS}/${label}-success.png`)
    assert.equal(await noOverflow(page), true)
    await dropMixedFailure(page, label, text)
    await dropUnreadableAndEmpty(page, text)
    await dropItemsOnlyAndLink(page, text)
    await scenarioHttpErrors(page, control, 6, text)
    await scenarioNetworkAndTimeout(page, control, held, 6, text)
    const final = await stateOf(page)
    assert.equal(final.overflow, 0)
    assert.equal(final.within, true)
    assert.equal(final.role, "alert")
    assert.equal(await noOverflow(page), true)
    const errors = consoleErrors(fixture.devtools.events, from).filter(
      (line) => !/status of (400|413|415|500)/.test(line) && !/net::ERR_/.test(line) && !/Failed to load resource/.test(line),
    )
    assert.deepEqual(errors, [], `${label}: no unexpected console errors`)
  } finally {
    await page.close()
  }
}


const NAMED_FILES = [
  { name: "hivemq_probe_jjs.js", type: "", b64: Buffer.from("console.log('hivemq')\n").toString("base64") },
  { name: "probe_repro5_803.py", type: "", b64: Buffer.from("print('repro')\n").toString("base64") },
  { name: '企业 报告 "终版" (1).pdf', type: "application/pdf", b64: PDF_B64 },
  { name: '企业 报告 "终版" (1).pdf', type: "application/pdf", b64: PDF_B64 },
  { name: "企业微信临时文件", type: "", b64: PNG_B64 },
]

const NAMED_EXPECTED = [
  "hivemq_probe_jjs.js",
  "probe_repro5_803.py",
  '企业 报告 "终版" (1).pdf',
  '企业 报告 "终版" (1) (2).pdf',
  "企业微信临时文件",
]

function namedStateExpression(marker: string): string {
  return `(() => {
    const rows = [...document.querySelectorAll(".row-user")]
    const row = [...rows].reverse().find((item) => (item.textContent || "").includes(${JSON.stringify(marker)}))
    const files = row ? [...row.querySelectorAll(".user-file")].map((node) => node.textContent || "") : []
    const images = row ? [...row.querySelectorAll(".user-image")].map((node) => node.getAttribute("aria-label") || "") : []
    return {
      found: Boolean(row),
      files,
      images,
      chips: [...document.querySelectorAll("#composer-attach .composer-chip")].map((card) => ({
        path: card.dataset.path || "",
        text: card.querySelector(".composer-chip-text")?.textContent || "",
        title: card.title || "",
      })),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`
}

function decodeDownloadName(header: string | null): string {
  const text = String(header ?? "")
  const encoded = text.split("filename*=UTF-8''")[1] ?? ""
  return decodeURIComponent(encoded)
}

async function runNamesScenario(fixture: Fixture, device: "desktop" | "mobile", scheme: "light" | "dark", locale: "zh-CN" | "en-US"): Promise<void> {
  const label = `names-${device}-${scheme}-${locale}`
  const viewport = device === "mobile" ? { width: 390, height: 844, mobile: true, dpr: 3 } : { width: 1280, height: 900, mobile: false, dpr: 1 }
  const page = await openScenarioPage(fixture, viewport, scheme, locale)
  const from = fixture.devtools.events.length
  try {
    const prevented = await dropFiles(page, NAMED_FILES)
    assert.equal(prevented, true)
    await page.waitFor(`document.querySelectorAll("#composer-attach .composer-chip").length === 5 && !document.getElementById("composer").classList.contains("is-attaching")`, 20_000)
    const chips = await page.evaluate<Record<string, any>>(namedStateExpression("nothing"))
    assert.equal(chips.chips.map((chip: { text: string }) => chip.text).join("|"), NAMED_EXPECTED.join("|"))
    assert.equal(chips.overflow, 0)
    const storedPaths = chips.chips.map((chip: { path: string }) => chip.path)
    assert.deepEqual(storedPaths.map((file: string) => path.extname(file)), [".bin", ".py", ".pdf", ".pdf", ".png"])
    await page.screenshot(`${SHOTS}/${label}-composer.png`)
    const marker = `请处理这些附件 ${label}`
    await page.evaluate(`(() => { const input = document.getElementById("input"); input.value = ${JSON.stringify(marker)}; input.dispatchEvent(new Event("input", { bubbles: true })); input.focus(); document.getElementById("send").click(); return true })()`)
    await page.waitFor(`document.querySelectorAll("#composer-attach .composer-chip").length === 0 && document.getElementById("input").value === ""`, 20_000)
    await page.waitFor(`(() => { const rows = [...document.querySelectorAll(".row-user")]; return rows.some((row) => (row.textContent || "").includes(${JSON.stringify(marker)})) })()`, 20_000)
    await page.waitFor(`(() => { const rows = [...document.querySelectorAll(".row-user")]; const row = [...rows].reverse().find((item) => (item.textContent || "").includes(${JSON.stringify(marker)})); return Boolean(row && row.querySelectorAll(".user-file").length === 4 && row.querySelectorAll(".user-image").length === 1) })()`, 20_000)
    const sent = await page.evaluate<Record<string, any>>(namedStateExpression(marker))
    assert.equal(sent.found, true)
    assert.equal(sent.files.length, 4)
    for (let index = 0; index < 4; index += 1) assert.equal(sent.files[index].startsWith(NAMED_EXPECTED[index]), true, `${label}: message chip ${index} keeps original name: ${sent.files[index]}`)
    assert.equal(sent.images[0], "企业微信临时文件")
    assert.equal(await noOverflow(page), true)
    await page.screenshot(`${SHOTS}/${label}-timeline.png`)
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline && !(JSON.stringify(fixture.llm.bodies).includes("hivemq_probe_jjs.js") && JSON.stringify(fixture.llm.bodies).includes("probe_repro5_803.py"))) await sleep(100)
    const body = JSON.stringify(fixture.llm.bodies)
    assert.equal(body.includes("hivemq_probe_jjs.js"), true, `${label}: model sees js original name`)
    assert.equal(body.includes("probe_repro5_803.py"), true, `${label}: model sees py original name`)
    assert.equal(body.includes("企业 报告") && body.includes("终版") && body.includes("(1).pdf"), true, `${label}: model sees unicode original name`)
    for (const index of [0, 1, 2, 3]) {
      const media = await fetch(new URL(`/media/${encodeURIComponent(path.basename(storedPaths[index]))}`, fixture.url))
      assert.equal(media.status, 200)
      assert.equal(decodeDownloadName(media.headers.get("content-disposition")), NAMED_EXPECTED[index], `${label}: media header ${index}`)
    }
    await page.evaluate("location.reload()")
    await page.waitFor(`Boolean(document.getElementById("timeline") && !document.getElementById("timeline").classList.contains("is-booting")) && document.documentElement.getAttribute("data-theme") === ${JSON.stringify(scheme)} && document.documentElement.lang === ${JSON.stringify(locale)}`, 20_000)
    await page.waitFor(`(() => { const rows = [...document.querySelectorAll(".row-user")]; return rows.some((row) => (row.textContent || "").includes(${JSON.stringify(marker)})) })()`, 20_000)
    await page.waitFor(`(() => { const rows = [...document.querySelectorAll(".row-user")]; const row = [...rows].reverse().find((item) => (item.textContent || "").includes(${JSON.stringify(marker)})); return Boolean(row && row.querySelectorAll(".user-file").length === 4 && row.querySelectorAll(".user-image").length === 1) })()`, 20_000)
    const reloaded = await page.evaluate<Record<string, any>>(namedStateExpression(marker))
    for (let index = 0; index < 4; index += 1) assert.equal(reloaded.files[index].startsWith(NAMED_EXPECTED[index]), true, `${label}: reload chip ${index} keeps original name: ${reloaded.files[index]}`)
    assert.equal(reloaded.images[0], "企业微信临时文件")
    assert.equal(reloaded.overflow, 0)
    const errors = consoleErrors(fixture.devtools.events, from)
    assert.deepEqual(errors, [], `${label}: no console errors`)
  } finally {
    await page.close()
  }
}

test("external app drops upload by bytes, keep successes and report accurate retryable failures", { timeout: 300_000 }, async () => {
  const { fixture, chrome } = await startFixture()
  try {
    for (const device of ["desktop", "mobile"] as const) {
      for (const scheme of ["light", "dark"] as const) {
        for (const locale of ["zh-CN", "en-US"] as const) {
          await runScenario(fixture, device, scheme, locale)
        }
      }
    }
  } finally {
    await closeFixture(fixture, chrome)
  }
})

test("uploaded attachments keep their original names in chips, messages, model prompts, downloads and after reload", { timeout: 420_000 }, async () => {
  await mkdir(SHOTS, { recursive: true })
  for (const device of ["desktop", "mobile"] as const) {
    for (const scheme of ["light", "dark"] as const) {
      for (const locale of ["zh-CN", "en-US"] as const) {
        const { fixture, chrome } = await startFixture()
        try {
          await runNamesScenario(fixture, device, scheme, locale)
        } finally {
          await closeFixture(fixture, chrome)
        }
      }
    }
  }
})
