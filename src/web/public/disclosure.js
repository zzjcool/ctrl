const MODE_NATIVE = "native"
const MODE_HIDDEN = "hidden"
const MODE_TRACK = "track"
const MODE_NONE = "none"

export const DISCLOSURE_MODES = [MODE_NATIVE, MODE_HIDDEN, MODE_TRACK, MODE_NONE]

export const DISCLOSURE_OPEN_ATTR = "data-disclosure-open"

const EXPANDED_ATTR = "aria-expanded"
const CONTROLS_ATTR = "aria-controls"
const ID_ATTR = "id"
const DEFAULT_ROOT = "disclosure"
const DEFAULT_HEAD = "disclosure-head"
const DEFAULT_TRACK = "disclosure-track"
const DEFAULT_CLIP = "disclosure-clip"
const DEFAULT_BODY = "disclosure-body"

let serial = 0

function attr(node, name, value) {
  if (!node || typeof node.setAttribute !== "function") return false
  node.setAttribute(name, String(value))
  return true
}

function readAttr(node, name) {
  if (!node || typeof node.getAttribute !== "function") return null
  const value = node.getAttribute(name)
  return value === undefined ? null : value
}

function dropAttr(node, name) {
  if (!node || typeof node.removeAttribute !== "function") return false
  node.removeAttribute(name)
  return true
}

function ownDoc(options) {
  if (options.doc) return options.doc
  return typeof document === "undefined" ? null : document
}

function ownWin(options) {
  if (options.win) return options.win
  return typeof window === "undefined" ? null : window
}

function build(doc, tag, className) {
  if (!doc || typeof doc.createElement !== "function") return null
  const node = doc.createElement(tag)
  if (className !== undefined && className !== null && className !== "") node.className = className
  return node
}

function textOf(doc, value) {
  if (doc && typeof doc.createTextNode === "function") return doc.createTextNode(String(value))
  const span = build(doc, "span", null)
  if (span) span.textContent = String(value)
  return span
}

function addAll(host, list) {
  if (!host) return false
  for (const child of list) {
    if (child === undefined || child === null) continue
    host.appendChild(child)
  }
  return true
}

function contentsOf(options) {
  const list = options.contents
  if (Array.isArray(list)) return list
  return list === undefined || list === null ? [] : [list]
}

function modeOf(options) {
  return DISCLOSURE_MODES.includes(options.mode) ? options.mode : MODE_HIDDEN
}

function setStyle(node, name, value) {
  if (!node || !node.style) return false
  if (typeof node.style.setProperty === "function") {
    node.style.setProperty(name, value)
    return true
  }
  node.style[name] = value
  return true
}

function given(value) {
  return value !== undefined && value !== null
}

function fillHead(opts, doc, head) {
  const marked = given(opts.icon) && opts.icon !== ""
  if (marked) head.innerHTML = String(opts.icon)
  if (typeof opts.label !== "string" || opts.label === "") return
  if (marked) head.appendChild(textOf(doc, opts.label))
  else head.textContent = opts.label
}

function buildRegion(doc, mode, opts, contents) {
  if (mode === MODE_TRACK) {
    const track = build(doc, "div", opts.trackClassName ?? DEFAULT_TRACK)
    const clip = build(doc, "div", opts.clipClassName ?? DEFAULT_CLIP)
    const body = given(opts.nodes?.body) ? opts.nodes.body : build(doc, "div", opts.bodyClassName ?? DEFAULT_BODY)
    addAll(body, contents)
    if (clip && body) clip.appendChild(body)
    if (track && clip) track.appendChild(clip)
    return { track, clip, body, content: track }
  }
  if (mode === MODE_HIDDEN) {
    const content = build(doc, "div", opts.bodyClassName ?? DEFAULT_BODY)
    addAll(content, contents)
    return { track: null, clip: null, body: null, content }
  }
  if (mode === MODE_NATIVE) {
    const body = build(doc, "div", opts.bodyClassName ?? DEFAULT_BODY)
    addAll(body, contents)
    return { track: null, clip: null, body, content: body }
  }
  return { track: null, clip: null, body: null, content: null }
}

function linkRegion(head, target, opts) {
  if (opts.link === false) return
  let id = readAttr(target, ID_ATTR)
  if (id === null || id === "" || id === undefined) {
    serial += 1
    id = typeof opts.controlsId === "string" && opts.controlsId !== "" ? opts.controlsId : `disclosure-${serial}`
    attr(target, ID_ATTR, id)
  }
  attr(head, CONTROLS_ATTR, id)
}

function assemble(opts, doc, mode) {
  const native = mode === MODE_NATIVE
  const adopted = given(opts.nodes) ? opts.nodes : {}
  const root = given(adopted.root) ? adopted.root : build(doc, native ? "details" : "div", opts.className ?? DEFAULT_ROOT)
  const head = given(adopted.head) ? adopted.head : build(doc, native ? "summary" : "button", opts.headClassName ?? DEFAULT_HEAD)
  if (!native && !given(adopted.head)) attr(head, "type", "button")
  if (!given(adopted.head) && head) fillHead(opts, doc, head)

  const built = given(adopted.root)
    ? { track: adopted.content ?? null, clip: null, body: adopted.body ?? null, content: adopted.content ?? null }
    : buildRegion(doc, mode, opts, contentsOf(opts))

  if (!given(adopted.root) && root) {
    if (head) root.appendChild(head)
    const region = built.track ?? built.content
    if (region && region !== head) root.appendChild(region)
  }

  const region = built.track ?? built.content ?? built.body
  if (!native && mode !== MODE_NONE && head && region) linkRegion(head, region, opts)
  if (opts.transition === false) setStyle(built.track ?? built.content, "transition", "none")
  return {
    root,
    head,
    track: built.track,
    clip: built.clip,
    body: built.body,
    content: region,
    built,
    native,
  }
}

function growInto(opts, tree, win, fold, setOpen, skip) {
  if (fold.open || fold.opening) return false
  if (opts.animate === false) return setOpen(true)
  const schedule = win && typeof win.requestAnimationFrame === "function" ? win.requestAnimationFrame.bind(win) : null
  if (schedule === null) return setOpen(true)
  fold.opening = true
  schedule(() => {
    fold.opening = false
    if (typeof skip === "function" && skip() === true) return
    const measured = tree.built.body ?? tree.built.content ?? tree.built.track
    if (measured && typeof measured.getBoundingClientRect === "function") measured.getBoundingClientRect()
    setOpen(true)
  })
  return true
}

function attach(opts, tree, win, mode) {
  const fold = { open: opts.open === true, opening: false }
  const userAttrs = given(opts.userAttrs) ? opts.userAttrs : {}
  const { root, head, built } = tree

  const applyOpen = (initial) => {
    const open = fold.open
    if (tree.native) {
      if (root) root.open = open
      return open
    }
    attr(head, EXPANDED_ATTR, open ? "true" : "false")
    if (initial && !open) dropAttr(root, DISCLOSURE_OPEN_ATTR)
    else attr(root, DISCLOSURE_OPEN_ATTR, open ? "true" : "false")
    if (mode === MODE_HIDDEN && built.content) built.content.hidden = !open
    if (typeof opts.labelOf === "function" && head) {
      const label = opts.labelOf(open)
      if (given(label)) head.textContent = String(label)
    }
    return open
  }

  const isOpen = () => (tree.native && root ? root.open === true : fold.open)

  const setOpen = (next) => {
    fold.open = next === true
    return applyOpen(false)
  }

  const applyUserAttrs = (open) => {
    for (const name of Object.keys(userAttrs)) {
      if (open) attr(root, name, userAttrs[name])
      else dropAttr(root, name)
    }
  }

  const toggle = (next) => {
    fold.open = next === undefined ? !fold.open : next === true
    applyOpen(false)
    applyUserAttrs(fold.open)
    if (typeof opts.onToggle === "function") opts.onToggle(fold.open)
    return fold.open
  }

  const onClick = (event) => {
    if (opts.stopPropagation === true && event && typeof event.stopPropagation === "function") event.stopPropagation()
    toggle(!fold.open)
  }

  const onNativeToggle = () => {
    fold.open = root.open === true
    applyOpen(false)
    if (typeof opts.onToggle === "function") opts.onToggle(fold.open)
  }

  const listening = tree.native ? root : head
  const handler = tree.native ? onNativeToggle : onClick
  const eventName = tree.native ? "toggle" : "click"
  if (listening && typeof listening.addEventListener === "function") listening.addEventListener(eventName, handler)

  applyOpen(true)

  return {
    ...tree,
    mode,
    isOpen,
    setOpen,
    toggle,
    grow: (skip) => growInto(opts, tree, win, fold, setOpen, skip),
    sync: () => applyOpen(false),
    opening: () => fold.opening,
    destroy: () => {
      if (listening && typeof listening.removeEventListener === "function") listening.removeEventListener(eventName, handler)
    },
  }
}

export function createDisclosure(options) {
  const opts = given(options) ? options : {}
  const mode = modeOf(opts)
  return attach(opts, assemble(opts, ownDoc(opts), mode), ownWin(opts), mode)
}
