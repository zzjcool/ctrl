import assert from "node:assert/strict"
import { test } from "node:test"
import {
  collectTransferFiles,
  createProgress,
  isPreparedUpload,
  prepareUpload,
  uploadAttachment,
  uploadErrorMessage,
  uploadTooLargeError,
} from "../../src/web/public/upload.js"

const i18n = await import(new URL("../../src/web/public/i18n.js", import.meta.url).href) as Record<string, (...args: any[]) => any>
const setLocale = i18n.setLocale

class FakeXhr {
  static last: FakeXhr | null = null
  timeout = 0
  status = 0
  responseText = ""
  headers: Record<string, string> = {}
  sent: unknown = null
  progress: Array<{ loaded: number; total: number }> = []
  readonly upload = { addEventListener: (name: string, handler: (event: { loaded: number; total: number }) => void) => { if (name === "progress") this.onProgress = handler } }
  onProgress: ((event: { loaded: number; total: number }) => void) | null = null
  private readonly listeners = new Map<string, Array<() => void>>()
  open(): void {}
  setRequestHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value
  }
  send(payload: unknown): void {
    this.sent = payload
    FakeXhr.last = this
  }
  addEventListener(name: string, handler: () => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }
  fire(name: string): void {
    for (const handler of this.listeners.get(name) ?? []) handler()
  }
}

function withXhr(run: (restore: () => void) => Promise<void>): Promise<void> {
  const scope = globalThis as Record<string, unknown>
  const previous = scope.XMLHttpRequest
  scope.XMLHttpRequest = FakeXhr
  FakeXhr.last = null
  return run(() => {
    if (previous === undefined) delete scope.XMLHttpRequest
    else scope.XMLHttpRequest = previous
  })
}

function prepared(bytes: number[], name = "企业微信.png", type = "") {
  return { prepared: true as const, name, type, size: bytes.length, bytes: new Uint8Array(bytes).buffer }
}

test("upload failures map codes, statuses and server messages without a blanket network error", () => {
  setLocale("zh-CN")
  assert.equal(uploadErrorMessage(uploadTooLargeError(25 * 1024 * 1024)), "文件超过大小限制（最大 25 MB）")
  assert.equal(uploadErrorMessage({ code: "upload.unsupportedVideo", params: ["mkv"] }), "不支持的视频格式：mkv（支持 mp4、mov、m4v、webm、3gp、ogv）")
  assert.equal(uploadErrorMessage({ status: 415, code: "upload.invalidVideo" }), "视频文件无效或已损坏")
  assert.equal(uploadErrorMessage({ status: 413, message: "file is over the 26214400-byte limit" }), "文件超过大小限制（最大 25 MB）")
  assert.equal(uploadErrorMessage({ status: 400, message: "file body is empty" }), "文件为空（0 字节），请选择其他文件或重新拖入")
  assert.equal(uploadErrorMessage({ status: 400, message: "x-file-name must be percent-encoded" }), "文件名无效")
  assert.equal(uploadErrorMessage({ status: 415, message: "unsupported video format: avi" }), "不支持的视频格式：avi（支持 mp4、mov、m4v、webm、3gp、ogv）")
  assert.equal(uploadErrorMessage({ status: 500, message: "boom", data: { error: "boom" } }), "服务端出错（HTTP 500），请稍后重试：boom")
  assert.equal(uploadErrorMessage({ status: 502, message: "HTTP 502" }), "服务端出错（HTTP 502），请稍后重试")
  assert.equal(uploadErrorMessage({ status: 403, message: "cross-origin request refused" }), "没有权限上传（HTTP 403）")
  assert.equal(uploadErrorMessage({ status: 401, message: "unauthorized" }), "请先解锁")
  assert.equal(uploadErrorMessage({ code: "upload.network" }), "网络连接中断，请检查网络后重试")
  assert.equal(uploadErrorMessage({ code: "upload.offline" }), "网络已断开，请连接网络后重试")
  assert.equal(uploadErrorMessage({ code: "upload.timeout" }), "上传超时，请检查网络后重试")
  assert.equal(uploadErrorMessage({ code: "upload.canceled" }), "上传已取消")
  assert.equal(uploadErrorMessage({ code: "upload.empty" }), "文件为空（0 字节），请选择其他文件或重新拖入")
  assert.equal(uploadErrorMessage({ code: "upload.readFailed" }), "未能读取拖入的文件，请尝试拖入文件本体，或点击选择文件/粘贴")
  for (const status of [400, 413, 415, 500, 502]) {
    const text = uploadErrorMessage({ status, message: `HTTP ${status}` })
    assert.equal(text.includes("网络异常"), false, `HTTP ${status} is not a network error`)
    assert.equal(text.includes("网络错误"), false, `HTTP ${status} is not a network error`)
  }
  setLocale("en-US")
  assert.equal(uploadErrorMessage(uploadTooLargeError(25 * 1024 * 1024)), "File exceeds the size limit (max 25 MB)")
  assert.equal(uploadErrorMessage({ code: "upload.readFailed" }), "Could not read the dropped file. Drag the file itself, or use the file picker or paste instead.")
  assert.equal(uploadErrorMessage({ status: 500, message: "boom", data: { error: "boom" } }), "Server error (HTTP 500). Please try again: boom")
  setLocale("zh-CN")
})

test("prepareUpload reads bytes eagerly, rejects empty and unreadable files clearly", async () => {
  await assert.rejects(
    prepareUpload({ name: "empty.png", type: "image/png", size: 0 }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "upload.empty" && /为空/.test(error.message),
  )
  await assert.rejects(
    prepareUpload({ name: "promise.png", type: "", size: 10, arrayBuffer: async () => { throw new Error("NotReadableError") } }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "upload.readFailed" && /未能读取/.test(error.message),
  )
  const file = { name: "企业微信 截图.png", type: "", size: 4, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
  const ready = await prepareUpload(file)
  assert.equal(ready.prepared, true)
  assert.equal(ready.name, "企业微信 截图.png")
  assert.equal(ready.size, 4)
  assert.equal(isPreparedUpload(ready), true)
  assert.equal(isPreparedUpload(file), false)
})

test("uploadAttachment sends prepared bytes with safe headers and maps every transport failure", async () => {
  await withXhr(async (restore) => {
    try {
      let progress: Array<[number, number]> = []
      const pending = uploadAttachment(prepared([1, 2, 3, 4], "\ud800.png", ""), (loaded: number, total: number) => progress.push([loaded, total]))
      const request = FakeXhr.last
      assert.ok(request)
      assert.equal(request.headers["content-type"], "application/octet-stream")
      assert.match(request.headers["x-file-name"], /^%EF%BF%BD/)
      assert.equal(request.sent instanceof ArrayBuffer, true)
      assert.equal(request.timeout, 120_000)
      request.onProgress?.({ loaded: 2, total: 4 })
      request.status = 200
      request.responseText = JSON.stringify({ id: "a", path: "/m/a.png", bytes: 4, kind: "image" })
      request.fire("load")
      const saved = await pending
      assert.equal(saved.path, "/m/a.png")
      assert.deepEqual(progress, [[2, 4]])

      const rejected = uploadAttachment(prepared([1]))
      const second = FakeXhr.last
      assert.ok(second)
      second.status = 415
      second.responseText = JSON.stringify({ error: "unsupported video format: mkv", code: "upload.unsupportedVideo", params: ["mkv"] })
      second.fire("load")
      await assert.rejects(rejected, (error: unknown) => error instanceof Error && /不支持的视频格式/.test(error.message))

      const serverDown = uploadAttachment(prepared([1]))
      const third = FakeXhr.last
      assert.ok(third)
      third.status = 500
      third.responseText = JSON.stringify({ error: "boom" })
      third.fire("load")
      await assert.rejects(serverDown, (error: unknown) => error instanceof Error && /服务端出错（HTTP 500）/.test(error.message))

      const notJson = uploadAttachment(prepared([1]))
      const fourth = FakeXhr.last
      assert.ok(fourth)
      fourth.status = 502
      fourth.responseText = "<html>bad gateway</html>"
      fourth.fire("load")
      await assert.rejects(notJson, (error: unknown) => error instanceof Error && /服务端出错（HTTP 502）/.test(error.message))

      const broken = uploadAttachment(prepared([1]))
      FakeXhr.last?.fire("error")
      await assert.rejects(broken, (error: unknown) => error instanceof Error && /网络连接中断/.test(error.message))

      const slow = uploadAttachment(prepared([1]))
      FakeXhr.last?.fire("timeout")
      await assert.rejects(slow, (error: unknown) => error instanceof Error && /上传超时/.test(error.message))

      const stopped = uploadAttachment(prepared([1]))
      FakeXhr.last?.fire("abort")
      await assert.rejects(stopped, (error: unknown) => error instanceof Error && /上传已取消/.test(error.message))

      const missing = uploadAttachment(prepared([1]))
      const last = FakeXhr.last
      assert.ok(last)
      last.status = 200
      last.responseText = "{}"
      last.fire("load")
      await assert.rejects(missing, (error: unknown) => error instanceof Error && /缺少文件路径/.test(error.message))
    } finally {
      restore()
    }
  })
})

test("transfer files merge files and items without duplicates and ignore empty promises", () => {
  const first = { name: "a.png", size: 4, lastModified: 1 }
  const second = { name: "b.png", size: 4, lastModified: 2 }
  const merged = collectTransferFiles({
    files: [first],
    items: [
      { kind: "file", getAsFile: () => first },
      { kind: "file", getAsFile: () => second },
      { kind: "string", getAsFile: () => null },
    ],
  })
  assert.deepEqual(merged, [first, second])

  const fromItems = collectTransferFiles({
    files: [],
    items: [
      { kind: "file", getAsFile: () => null },
      { kind: "file", getAsFile: () => first },
    ],
  })
  assert.deepEqual(fromItems, [first])

  const links = collectTransferFiles({ files: [], items: [], types: ["text/uri-list"] })
  assert.deepEqual(links, [])
  assert.deepEqual(collectTransferFiles(null), [])

  const folder = { name: "folder", size: 0, lastModified: 3 }
  const directory = collectTransferFiles({
    files: [folder, first],
    items: [
      { kind: "file", webkitGetAsEntry: () => ({ isDirectory: true, name: "folder" }), getAsFile: () => folder },
      { kind: "file", webkitGetAsEntry: () => ({ isDirectory: false, name: "a.png" }), getAsFile: () => first },
    ],
  })
  assert.deepEqual(directory, [first])
})

test("the progress band keeps the file name while it reports loaded bytes", () => {
  const nodes = { box: { hidden: true }, bar: { style: {} as Record<string, string> }, text: { textContent: "", title: "" } }
  const progress = createProgress(nodes)
  progress.begin("企业微信 截图.png")
  assert.equal(nodes.box.hidden, false)
  assert.equal(nodes.bar.style.width, "0%")
  assert.equal(nodes.text.textContent, "企业微信 截图.png 0%")
  progress.feed(512, 2048)
  assert.equal(nodes.bar.style.width, "25%")
  assert.equal(nodes.text.textContent, "企业微信 截图.png · 25% · 512 B / 2 KB")
  progress.end()
  assert.equal(nodes.box.hidden, true)
  assert.equal(nodes.text.textContent, "")
})
