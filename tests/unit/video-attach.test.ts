import assert from "node:assert/strict"
import { test } from "node:test"
import { uploadErrorMessage } from "../../src/web/public/upload.js"
import { previewVideoLoad, videoAttachment, videoChipNode, videoPause, videoThumb } from "../../src/web/public/video-media.js"
import { moduleText } from "./app-source.ts"

interface FakeNode {
  tagName: string
  className: string
  type: string
  title: string
  src: string
  textContent: string
  innerHTML: string
  muted: boolean
  defaultMuted: boolean
  playsInline: boolean
  webkitPlaysInline: boolean
  preload: string
  controls: boolean
  autoplay: boolean
  currentTime: number
  duration: number
  pauseCalls: number
  attributes: Map<string, string>
  children: FakeNode[]
  handlers: Map<string, Array<() => void>>
  appendChild: (child: FakeNode) => FakeNode
  replaceChildren: (...nodes: FakeNode[]) => void
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  addEventListener: (name: string, handler: () => void) => void
  pause: () => void
  querySelectorAll: (selector: string) => FakeNode[]
}

function fake(tag: string): FakeNode {
  const node: FakeNode = {
    tagName: tag.toUpperCase(),
    className: "",
    type: "",
    title: "",
    src: "",
    textContent: "",
    innerHTML: "",
    muted: false,
    defaultMuted: false,
    playsInline: false,
    webkitPlaysInline: false,
    preload: "",
    controls: false,
    autoplay: false,
    currentTime: 0,
    duration: 0,
    pauseCalls: 0,
    attributes: new Map(),
    children: [],
    handlers: new Map(),
    appendChild(child) {
      node.children.push(child)
      return child
    },
    replaceChildren(...nodes) {
      node.children = nodes
    },
    setAttribute(name, value) {
      node.attributes.set(name, String(value))
    },
    getAttribute(name) {
      return node.attributes.get(name) ?? null
    },
    addEventListener(name, handler) {
      const list = node.handlers.get(name) ?? []
      list.push(handler)
      node.handlers.set(name, list)
    },
    pause() {
      node.pauseCalls += 1
    },
    querySelectorAll(selector) {
      const found: FakeNode[] = []
      const wanted = selector.toUpperCase()
      const visit = (parent: FakeNode): void => {
        for (const child of parent.children) {
          if (child.tagName === wanted) found.push(child)
          visit(child)
        }
      }
      visit(node)
      return found
    },
  }
  return node
}

interface FakeDocument {
  body: FakeNode
  createElement: (tag: string) => FakeNode
  getElementById: (id: string) => FakeNode | null
}

function mount(body = fake("div")): FakeDocument {
  return {
    body,
    createElement: (tag: string) => fake(tag),
    getElementById: (id: string) => (id === "preview-panel-body" ? body : null),
  }
}

function withDocument(doc: FakeDocument): () => void {
  const global = globalThis as unknown as { document?: unknown }
  const previous = global.document
  global.document = doc
  return () => {
    if (previous === undefined) delete global.document
    else global.document = previous
  }
}

const VIDEO = "/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.mp4"
const VIDEO_URL = "/media/20240304T050607Z-abcdef.mp4"

test("a composer video chip carries muted inline metadata and seeks its first frame without touching the url", () => {
  const doc = mount()
  const restore = withDocument(doc)
  try {
    const video = videoChipNode(VIDEO_URL)
    assert.ok(video)
    assert.equal(video.tagName, "VIDEO")
    assert.equal(video.className, "composer-chip-thumb composer-chip-video")
    assert.equal(video.muted, true)
    assert.equal(video.playsInline, true)
    assert.equal(video.preload, "metadata")
    assert.equal(video.src, VIDEO_URL)
    assert.equal(video.getAttribute("src"), VIDEO_URL)
    assert.equal(video.src.includes("#"), false, "the src stays a pure media url")
    assert.equal(video.getAttribute("muted"), "")
    assert.equal(video.getAttribute("playsinline"), "")
    assert.equal(video.getAttribute("webkit-playsinline"), "")
    assert.equal(video.autoplay, false)
    video.duration = 12
    for (const handler of video.handlers.get("loadedmetadata") ?? []) handler()
    assert.equal(video.currentTime, 0.1)
  } finally {
    restore()
  }
})

test("a timeline video node wraps controls with an inline preview trigger", () => {
  const doc = mount()
  const restore = withDocument(doc)
  try {
    const host = videoThumb(VIDEO)
    assert.ok(host)
    assert.equal(host.tagName, "DIV")
    assert.equal(host.className, "user-video")
    assert.equal(host.children.length, 2)
    const player = host.children[0]
    assert.equal(player.tagName, "VIDEO")
    assert.equal(player.className, "user-video-player")
    assert.equal(player.controls, true)
    assert.equal(player.getAttribute("controls"), "")
    assert.equal(player.playsInline, true)
    assert.equal(player.webkitPlaysInline, true)
    assert.equal(player.getAttribute("playsinline"), "")
    assert.equal(player.getAttribute("webkit-playsinline"), "")
    assert.equal(player.preload, "metadata")
    assert.equal(player.src, VIDEO_URL)
    assert.equal(player.getAttribute("src"), VIDEO_URL)
    assert.equal(player.autoplay, false)
    const button = host.children[1]
    assert.equal(button.tagName, "BUTTON")
    assert.equal(button.type, "button")
    assert.equal(button.className, "user-video-preview")
    assert.equal(button.getAttribute("aria-label"), "预览 20240304T050607Z-abcdef.mp4")
    assert.equal(button.title, "预览 20240304T050607Z-abcdef.mp4")
    assert.equal(button.getAttribute("data-preview-trigger"), "video")
    assert.equal(button.getAttribute("data-preview-kind"), "video")
    assert.equal(button.getAttribute("data-preview-url"), VIDEO_URL)
    assert.equal(button.getAttribute("data-preview-file"), VIDEO)
    assert.match(button.innerHTML, /<svg/)
  } finally {
    restore()
  }
})

test("a video preview validates its media url and pauses the old player before replacing the body", async () => {
  const body = fake("div")
  const doc = mount(body)
  const old = fake("video")
  body.appendChild(old)
  const video = await previewVideoLoad(doc, body, VIDEO_URL, "20240304T050607Z-abcdef.mp4", 0, 3, 3)
  assert.ok(video)
  assert.equal(old.pauseCalls, 1, "the previous video is paused before the body is cleared")
  assert.equal(body.children.length, 1)
  const host = body.children[0]
  assert.equal(host.tagName, "DIV")
  assert.equal(host.className, "preview-video-host")
  assert.equal(host.children.length, 1)
  assert.equal(video.tagName, "VIDEO")
  assert.equal(video.className, "preview-video")
  assert.equal(video.controls, true)
  assert.equal(video.playsInline, true)
  assert.equal(video.preload, "metadata")
  assert.equal(video.src, VIDEO_URL)
  assert.equal(video.getAttribute("aria-label"), "20240304T050607Z-abcdef.mp4")
  assert.equal(video.autoplay, false)
  assert.equal(video.muted, false)
  const before = body.children[0]
  assert.equal(await previewVideoLoad(doc, body, VIDEO_URL, "old.mp4", 0, 2, 3), null)
  assert.equal(body.children[0], before, "a stale load leaves the current preview alone")
})

test("video attachment triggers must point at a safe /media/ url and pausing stops every video", () => {
  const trigger = (values: Record<string, string>) => ({
    getAttribute: (name: string) => values[name] ?? null,
  })
  assert.deepEqual(videoAttachment(trigger({ "data-preview-kind": "video", "data-preview-url": VIDEO_URL })), {
    kind: "video",
    url: VIDEO_URL,
  })
  assert.equal(videoAttachment(trigger({ "data-preview-url": "https://example.com/a.mp4" })), null)
  assert.equal(videoAttachment(trigger({ "data-preview-url": "/media/a b.mp4" })), null)
  assert.equal(videoAttachment(trigger({ "data-preview-kind": "text", "data-preview-url": VIDEO_URL })), null)
  assert.equal(videoAttachment(null), null)
  const body = fake("div")
  const first = fake("video")
  const second = fake("video")
  body.appendChild(first)
  body.appendChild(second)
  const doc = mount(body)
  assert.equal(videoPause(doc), 2)
  assert.equal(first.pauseCalls, 1)
  assert.equal(second.pauseCalls, 1)
})

test("upload errors map server video failures to concise Chinese while keeping other messages", () => {
  assert.equal(uploadErrorMessage(new Error("unsupported video format")), "不支持的视频格式（支持 mp4、mov、m4v、webm、3gp、ogv）")
  assert.equal(uploadErrorMessage("invalid video file"), "视频文件无效或已损坏")
  assert.equal(uploadErrorMessage(new Error("file too large")), "文件超过大小限制")
  assert.equal(uploadErrorMessage(new Error("网络异常")), "网络异常")
  const composer = moduleText("composer.js")
  const attach = composer.slice(composer.indexOf("async function attachFiles(list) {"), composer.indexOf("function pastedImages"))
  assert.equal(/attachmentRejectReason\(file\)/.test(attach), false, "the client leaves format refusal to the server")
  assert.match(attach, /uploadPrecheckBytes\(file\)/)
  assert.match(attach, /prepareUpload\(raw\)/)
  assert.match(attach, /rememberUploadFailure\(raw, error/)
  assert.match(attach, /saved\.kind === "video"/)
  assert.match(attach, /uploadErrorMessage\(error\)/)
  assert.match(attach, /progress\.begin\(/)
  assert.match(attach, /progress\.feed/)
  assert.match(attach, /progress\.end\(\)/)
  assert.match(composer, /composer\.enter-to-send-shift-enter-for-a-new-line-pas/)
})

test("timeline renders a stored video marker through imageThumb and videoThumb", async () => {
  const doc = mount()
  const restore = withDocument(doc)
  try {
    const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>
    const node = cards.imageThumb(VIDEO) as FakeNode
    assert.equal(node.className, "user-video")
    assert.equal(node.children[0]?.tagName, "VIDEO")
    assert.equal(node.children[0]?.src, VIDEO_URL)
    assert.equal(node.children[1]?.getAttribute("data-preview-trigger"), "video")
    assert.equal((cards.imageThumb("/root/.ctrl/agents/main/media/20240304T050607Z-abcdef.md") as FakeNode).className, "user-file")
    const timeline = moduleText("timeline.js")
    assert.match(timeline, /strip\.appendChild\(imageThumb\(file, attachmentBytes\(file\), \{ lazy \}\)\)/)
    const cardsSource = moduleText("cards.js")
    assert.match(cardsSource, /import \{ videoThumb \} from "\.\/video-media\.js"/)
    assert.match(cardsSource, /videoName\(file\)\) return videoThumb\(file\)/)
  } finally {
    restore()
  }
})
