import { t } from "./i18n.js"
import { iconMarkup } from "./icons.js"
import { attachmentDisplayName, mediaUrl } from "./images.js"
import { previewEnterContent, previewSleep } from "./preview-motion.js"

const SAFE_MEDIA_URL = /^\/media\/[A-Za-z0-9%._~-]+$/

function videoBaseName(file) {
  const raw = String(file ?? "")
  return raw.split(/[\\/]/).pop() || raw
}

function markVideoElement(video, className, url, controls, muted) {
  video.className = className
  video.playsInline = true
  video.webkitPlaysInline = true
  video.preload = "metadata"
  video.controls = controls === true
  video.setAttribute("playsinline", "")
  video.setAttribute("webkit-playsinline", "")
  video.setAttribute("preload", "metadata")
  if (muted === true) {
    video.muted = true
    video.defaultMuted = true
    video.setAttribute("muted", "")
  }
  if (controls === true) video.setAttribute("controls", "")
  video.setAttribute("src", String(url || ""))
  video.src = String(url || "")
}

export function videoChipNode(url) {
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null
  const video = document.createElement("video")
  markVideoElement(video, "composer-chip-thumb composer-chip-video", url, false, true)
  if (typeof video.addEventListener === "function") {
    video.addEventListener(
      "loadedmetadata",
      () => {
        try {
          if (Number(video.duration) > 0.1) video.currentTime = 0.1
        } catch {
          return
        }
      },
      { once: true },
    )
  }
  return video
}

export function videoThumb(file) {
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null
  const source = String(file ?? "")
  const url = mediaUrl(source)
  const host = document.createElement("div")
  host.className = "user-video"
  const player = document.createElement("video")
  markVideoElement(player, "user-video-player", url, true, false)
  const button = document.createElement("button")
  button.type = "button"
  button.className = "user-video-preview"
  const label = t("tools.preview-0", [attachmentDisplayName(source) || videoBaseName(source)])
  button.setAttribute("aria-label", label)
  button.title = label
  button.setAttribute("data-preview-trigger", "video")
  button.setAttribute("data-preview-kind", "video")
  button.setAttribute("data-preview-url", url)
  button.setAttribute("data-preview-file", source)
  button.innerHTML = iconMarkup("maximize")
  host.appendChild(player)
  host.appendChild(button)
  return host
}

function videoChildren(node) {
  if (!node) return []
  if (typeof node.querySelectorAll === "function") {
    const found = node.querySelectorAll("video")
    if (found && typeof found.length === "number") return Array.from(found)
  }
  const children = node.children
  if (!children || typeof children.length !== "number") return []
  return Array.from(children).filter((child) => child && String(child.tagName || "").toUpperCase() === "VIDEO")
}

export function videoPause(doc) {
  const owner = doc && typeof doc.getElementById === "function" ? doc : typeof document === "undefined" ? null : document
  const body = owner && typeof owner.getElementById === "function" ? owner.getElementById("preview-panel-body") : null
  const videos = videoChildren(body)
  for (const video of videos) {
    if (!video || typeof video.pause !== "function") continue
    try {
      video.pause()
    } catch {
      continue
    }
  }
  return videos.length
}

function seqStale(seq, currentSeq) {
  const current = typeof currentSeq === "function" ? currentSeq() : currentSeq
  return seq !== current
}

export async function previewVideoLoad(doc, body, url, name, leave, seq, currentSeq) {
  if (seqStale(seq, currentSeq)) return null
  if (leave > 0) await previewSleep(doc, leave)
  if (seqStale(seq, currentSeq)) return null
  videoPause(doc)
  if (!body || typeof body.replaceChildren !== "function") return null
  if (!doc || typeof doc.createElement !== "function") return null
  body.replaceChildren()
  const host = doc.createElement("div")
  host.className = "preview-video-host"
  const video = doc.createElement("video")
  markVideoElement(video, "preview-video", url, true, false)
  video.setAttribute("aria-label", String(name ?? ""))
  host.appendChild(video)
  body.appendChild(host)
  previewEnterContent(body, doc)
  return video
}

export function videoAttachment(trigger) {
  if (!trigger || typeof trigger.getAttribute !== "function") return null
  const kind = String(trigger.getAttribute("data-preview-kind") ?? "")
  if (kind !== "" && kind !== "video") return null
  const url = String(trigger.getAttribute("data-preview-url") ?? "").trim()
  if (!SAFE_MEDIA_URL.test(url)) return null
  return { kind: "video", url }
}
