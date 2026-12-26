const INK_RICH_LANGS = ["intelligent-ui", "card", "html", "preview", "mermaid"]
const ESCAPABLE = "\\`*_{}[]()#+-.!~>"
const WORD = /[\p{L}\p{N}]/u
function inkUsesRichFence(text) {
  const re = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})([^\n]*)/g
  let match = re.exec(text)
  while (match) {
    const lang = match[1].trim().toLowerCase()
    if (lang !== "" && INK_RICH_LANGS.some((name) => name.startsWith(lang) || lang.startsWith(name))) return true
    match = re.exec(text)
  }
  return false
}
function quoteContentStart(rawLine) {
  const at = rawLine.indexOf(">")
  if (at < 0) return 0
  return rawLine[at + 1] === " " ? at + 2 : at + 1
}
function isSpace(ch) {
  return ch === "" || /\s/.test(ch)
}
function isWord(ch) {
  return ch !== "" && WORD.test(ch)
}
function isSafeUrl(url) {
  const candidate = String(url ?? "").toLowerCase()
  return candidate.startsWith("http://") || candidate.startsWith("https://")
}
function ensureInline(block) {
  let inline = block.inline
  if (!inline || inline.host !== block.host) {
    inline = {
      host: block.host,
      stack: [],
      delim: null,
      escape: false,
      pendingClose: false,
      code: null,
      link: null,
      image: null,
      bang: false,
      task: null,
      angle: null,
      urlPrefix: null,
      auto: null,
      hostTag: String(block.host.tagName ?? "").toLowerCase(),
      atStart: true,
      prev: "",
    }
    block.inline = inline
  }
  return inline
}
function addAnchor(inline, block) {
  const anchor = block.doc.createComment("ink-inline")
  inline.host.appendChild(anchor)
  return anchor
}
function replaceAnchor(anchor, text) {
  const doc = anchor.ownerDocument
  const parent = anchor.parentNode
  if (!doc || !parent) return
  parent.replaceChild(doc.createTextNode(text), anchor)
}
function snapshotAnimations(nodes) {
  const saved = []
  for (const node of nodes) {
    const targets = []
    if (typeof node.getAnimations === "function") targets.push(node)
    if (node.querySelectorAll) targets.push(...node.querySelectorAll("*"))
    for (const target of targets) {
      if (typeof target.getAnimations !== "function") continue
      const anims = target.getAnimations()
      if (!anims || anims.length === 0) continue
      const times = anims.map((anim) => (anim && typeof anim.currentTime === "number" ? anim.currentTime : null))
      if (times.some((time) => time !== null)) saved.push({ target, times })
    }
  }
  return saved
}
function restoreAnimations(saved) {
  for (const entry of saved) {
    const target = entry.target
    if (!target || typeof target.getAnimations !== "function") continue
    const anims = target.getAnimations()
    if (!anims || anims.length === 0) continue
    for (let index = 0; index < entry.times.length; index += 1) {
      const time = entry.times[index]
      const anim = anims[index]
      if (time === null || time === undefined || !anim) continue
      try {
        anim.currentTime = time
      } catch {}
    }
  }
}
function wrapRange(anchor, tagName, attrs, block) {
  const doc = block.doc
  const parent = anchor.parentNode
  if (!doc || !parent) return null
  const nodes = []
  let node = anchor.nextSibling
  while (node) {
    nodes.push(node)
    node = node.nextSibling
  }
  if (nodes.length === 0) {
    parent.removeChild(anchor)
    return null
  }
  const saved = snapshotAnimations(nodes)
  const wrapper = doc.createElement(tagName)
  if (attrs) {
    for (const key of Object.keys(attrs)) wrapper.setAttribute(key, attrs[key])
  }
  parent.insertBefore(wrapper, anchor)
  for (const child of nodes) wrapper.appendChild(child)
  parent.removeChild(anchor)
  restoreAnimations(saved)
  if (tagName === "code" && typeof wrapper.querySelectorAll === "function") {
    for (const node of wrapper.querySelectorAll(".ink-code")) {
      if (!node.classList) continue
      node.classList.remove("ink-code")
      node.classList.remove("ink-code-start")
      node.classList.remove("ink-code-end")
    }
  }
  return wrapper
}
function pushFormat(inline, state, block, ops, kind, char, len) {
  ops.breakBatch(state, block)
  const anchor = addAnchor(inline, block)
  inline.stack.push({ kind, char, len, anchor })
}
function closeFormat(inline, state, block, ops, entry) {
  ops.breakBatch(state, block)
  inline.stack.pop()
  wrapRange(entry.anchor, entry.kind, null, block)
}
function tryCloseDelim(inline, state, block, ops) {
  let run = inline.delim
  while (run && run.count > 0) {
    const top = inline.stack[inline.stack.length - 1]
    if (!top || top.char !== run.char || top.len > run.count) break
    if (inline.prev === "" || isSpace(inline.prev)) break
    run.count -= top.len
    closeFormat(inline, state, block, ops, top)
    if (run.count === 0) {
      inline.delim = null
      run = null
    }
  }
  if (run && run.count > 3) {
    const extra = run.count - 3
    run.count = 3
    ops.raw(state, block, run.char.repeat(extra))
    inline.prev = run.char
  }
}
function startDelimiter(inline, state, block, ch, ops) {
  if (inline.delim && inline.delim.char === ch) {
    inline.delim.count += 1
  } else {
    inline.delim = { char: ch, count: 1 }
  }
  tryCloseDelim(inline, state, block, ops)
}
function canOpen(char, prev, next) {
  if (next === "" || isSpace(next)) return false
  if (char === "_" && isWord(prev) && isWord(next)) return false
  return true
}
function resolveDelimiter(inline, state, block, run, next, ops) {
  if (run.char === "~" && run.count > 2) {
    ops.raw(state, block, "~".repeat(run.count))
    inline.prev = "~"
    return
  }
  if (!canOpen(run.char, inline.prev, next)) {
    ops.raw(state, block, run.char.repeat(run.count))
    inline.prev = run.char
    return
  }
  if (run.char === "~") {
    pushFormat(inline, state, block, ops, "del", "~", run.count)
    return
  }
  if (run.count === 1) {
    pushFormat(inline, state, block, ops, "em", run.char, 1)
    return
  }
  if (run.count === 2) {
    pushFormat(inline, state, block, ops, "strong", run.char, 2)
    return
  }
  pushFormat(inline, state, block, ops, "em", run.char, 1)
  pushFormat(inline, state, block, ops, "strong", run.char, 2)
}
function startCode(inline, state, block, ops) {
  ops.breakBatch(state, block)
  const anchor = addAnchor(inline, block)
  inline.code = { anchor, ticks: 1, started: false, closeCount: 0 }
}
function closeCode(inline, state, block, ops) {
  const code = inline.code
  inline.code = null
  ops.breakBatch(state, block)
  wrapRange(code.anchor, "code", null, block)
}
function feedCode(inline, state, block, ch, ops) {
  const code = inline.code
  if (!code.started) {
    if (ch === "`") {
      code.ticks += 1
      return
    }
    code.started = true
  }
  if (ch === "`") {
    code.closeCount += 1
    if (code.closeCount < code.ticks) return
    closeCode(inline, state, block, ops)
    return
  }
  if (code.closeCount > 0) {
    ops.raw(state, block, "`".repeat(code.closeCount))
    code.closeCount = 0
    inline.prev = "`"
  }
  ops.raw(state, block, ch)
  inline.prev = ch
}
function startLink(inline, state, block, ops) {
  ops.breakBatch(state, block)
  const anchor = addAnchor(inline, block)
  inline.link = { anchor, phase: "label", url: "", depth: 0 }
}
function restoreLinkLiteral(link, inline, state, block, ops, suffix) {
  inline.link = null
  replaceAnchor(link.anchor, "[")
  if (suffix !== "") {
    ops.raw(state, block, suffix)
    inline.prev = suffix[suffix.length - 1]
  }
}
function linkHref(raw) {
  const text = String(raw ?? "").trim()
  const value = text.startsWith("<") && text.endsWith(">") ? text.slice(1, -1) : text.split(/\s+/)[0]
  return value ?? ""
}
function closeLink(inline, state, block, ops) {
  const link = inline.link
  const href = linkHref(link.url)
  if (!isSafeUrl(href)) {
    ops.breakBatch(state, block)
    restoreLinkLiteral(link, inline, state, block, ops, `](${link.url})`)
    return
  }
  inline.link = null
  ops.breakBatch(state, block)
  wrapRange(link.anchor, "a", { href, target: "_blank", rel: "noopener noreferrer" }, block)
}
function feedLinkUrl(inline, state, block, ch, ops) {
  const link = inline.link
  if (ch === "(") {
    link.depth += 1
    link.url += ch
    return
  }
  if (ch === ")") {
    if (link.depth > 0) {
      link.depth -= 1
      link.url += ch
      return
    }
    closeLink(inline, state, block, ops)
    return
  }
  if (ch === "\n") {
    ops.breakBatch(state, block)
    restoreLinkLiteral(link, inline, state, block, ops, `](${link.url}\n`)
    return
  }
  link.url += ch
}
function feedAfterBracket(inline, state, block, ch, ops) {
  inline.pendingClose = false
  const link = inline.link
  if (link && ch === "(") {
    link.phase = "url"
    link.url = ""
    link.depth = 0
    return true
  }
  if (link) {
    ops.breakBatch(state, block)
    restoreLinkLiteral(link, inline, state, block, ops, "]")
  }
  return false
}
function finishTask(inline, state, block, buf, ops) {
  const checked = buf[1] === "x" || buf[1] === "X"
  const input = block.doc.createElement("input")
  input.className = "prose-task-input"
  input.setAttribute("type", "checkbox")
  input.setAttribute("disabled", "")
  if (checked) input.setAttribute("checked", "")
  inline.host.appendChild(input)
  ops.raw(state, block, " ")
  inline.task = null
  inline.prev = " "
}
function feedTask(inline, state, block, ch, ops) {
  const buf = inline.task.buf
  if (buf === "[" && (ch === " " || ch === "x" || ch === "X")) {
    inline.task.buf = buf + ch
    return
  }
  if ((buf === "[ " || buf === "[x" || buf === "[X") && ch === "]") {
    inline.task.buf = buf + ch
    return
  }
  if (buf.length === 3 && buf[2] === "]" && ch === " ") {
    finishTask(inline, state, block, buf, ops)
    return
  }
  inline.task = null
  for (const char of buf) feedInlineChar(inline, state, block, char, ops)
  feedInlineChar(inline, state, block, ch, ops)
}
function startImage(inline, state, block, ops) {
  ops.breakBatch(state, block)
  const anchor = addAnchor(inline, block)
  const altNode = block.doc.createTextNode("")
  inline.host.appendChild(altNode)
  inline.image = { anchor, altNode, phase: "alt", alt: "", url: "", depth: 0 }
}
function abortImage(inline, state, block, ops, suffix) {
  const image = inline.image
  inline.image = null
  replaceAnchor(image.anchor, "![")
  if (suffix !== "") {
    ops.raw(state, block, suffix)
    inline.prev = suffix[suffix.length - 1]
  }
}
function closeImage(inline, state, block, ops) {
  const image = inline.image
  const href = linkHref(image.url)
  if (!isSafeUrl(href)) {
    abortImage(inline, state, block, ops, `](${image.url})`)
    return
  }
  inline.image = null
  const doc = block.doc
  const parent = image.anchor.parentNode
  if (!parent) return
  const element = doc.createElement("img")
  element.setAttribute("src", href)
  element.setAttribute("alt", image.alt)
  element.setAttribute("loading", "lazy")
  element.setAttribute("decoding", "async")
  parent.insertBefore(element, image.anchor)
  if (image.altNode && image.altNode.parentNode) image.altNode.parentNode.removeChild(image.altNode)
  parent.removeChild(image.anchor)
  if (image.alt !== "") inline.prev = image.alt[image.alt.length - 1]
}
function feedImage(inline, state, block, ch, ops) {
  const image = inline.image
  if (image.phase === "alt") {
    if (ch === "]") {
      image.phase = "after"
      return
    }
    if (ch === "\n") {
      abortImage(inline, state, block, ops, "")
      feedInlineChar(inline, state, block, ch, ops)
      return
    }
    image.alt += ch
    image.altNode.data += ch
    inline.prev = ch
    return
  }
  if (image.phase === "after") {
    if (ch === "(") {
      image.phase = "url"
      image.url = ""
      image.depth = 0
      return
    }
    abortImage(inline, state, block, ops, "]")
    feedInlineChar(inline, state, block, ch, ops)
    return
  }
  if (ch === "(") {
    image.depth += 1
    image.url += ch
    return
  }
  if (ch === ")") {
    if (image.depth > 0) {
      image.depth -= 1
      image.url += ch
      return
    }
    closeImage(inline, state, block, ops)
    return
  }
  if (ch === "\n") {
    abortImage(inline, state, block, ops, `](${image.url}`)
    feedInlineChar(inline, state, block, ch, ops)
    return
  }
  image.url += ch
}
const AUTO_TAIL = "?!.,:*_~;"
function startAngle(inline, state, block, ops) {
  ops.breakBatch(state, block)
  const anchor = addAnchor(inline, block)
  inline.angle = { anchor, text: "", committed: false }
  inline.prev = "<"
}
function restoreAnglePrefix(inline, state, block, ops) {
  const angle = inline.angle
  inline.angle = null
  if (angle.committed) {
    replaceAnchor(angle.anchor, "<")
    return true
  }
  if (angle.anchor.parentNode) angle.anchor.parentNode.removeChild(angle.anchor)
  ops.raw(state, block, "<" + angle.text)
  inline.prev = angle.text === "" ? "<" : angle.text[angle.text.length - 1]
  return false
}
function finishAngle(inline, state, block, ops) {
  const angle = inline.angle
  const text = angle.text
  inline.angle = null
  if (!/^https?:\/\/[^\s<>]+$/i.test(text)) {
    replaceAnchor(angle.anchor, "<")
    ops.raw(state, block, ">")
    inline.prev = ">"
    return
  }
  ops.breakBatch(state, block)
  wrapRange(angle.anchor, "a", { href: text, target: "_blank", rel: "noopener noreferrer" }, block)
  inline.prev = text.slice(-1)
}
function feedAngle(inline, state, block, ch, ops) {
  const angle = inline.angle
  if (ch === ">") {
    if (!angle.committed) {
      inline.angle = null
      if (angle.anchor.parentNode) angle.anchor.parentNode.removeChild(angle.anchor)
      ops.raw(state, block, "<" + angle.text + ">")
      inline.prev = ">"
      return
    }
    finishAngle(inline, state, block, ops)
    return
  }
  if (ch === "\n" || ch === " " || ch === "\t" || ch === "<") {
    restoreAnglePrefix(inline, state, block, ops)
    feedInlineChar(inline, state, block, ch, ops)
    return
  }
  if (!angle.committed) {
    const candidate = angle.text + ch
    if ("http".startsWith(candidate.toLowerCase())) {
      angle.text = candidate
      if (candidate.toLowerCase() === "http") {
        angle.committed = true
        ops.raw(state, block, candidate)
        inline.prev = ch
      }
      return
    }
    restoreAnglePrefix(inline, state, block, ops)
    feedInlineChar(inline, state, block, ch, ops)
    return
  }
  angle.text += ch
  ops.raw(state, block, ch)
  inline.prev = ch
}
function flushAutoTail(inline, state, block, ops, auto) {
  if (auto.tail === "") return
  ops.raw(state, block, auto.tail)
  auto.text += auto.tail
  inline.prev = auto.tail[auto.tail.length - 1]
  auto.tail = ""
}
function finishAuto(inline, state, block, ops, ch) {
  const auto = inline.auto
  inline.auto = null
  const text = auto.text
  const tail = auto.tail
  const valid = /^https?:\/\/[^\s<>]+$/i.test(text) || /^www\.[^\s<>]+$/i.test(text)
  ops.breakBatch(state, block)
  if (valid) {
    const href = /^www\./i.test(text) ? `http://${text}` : text
    wrapRange(auto.anchor, "a", { href, target: "_blank", rel: "noopener noreferrer" }, block)
  } else if (auto.anchor.parentNode) {
    auto.anchor.parentNode.removeChild(auto.anchor)
  }
  if (tail !== "") {
    ops.raw(state, block, tail)
    inline.prev = tail[tail.length - 1]
  } else {
    inline.prev = text.slice(-1)
  }
  if (ch !== "") feedInlineChar(inline, state, block, ch, ops)
}
function feedAuto(inline, state, block, ch, ops) {
  const auto = inline.auto
  if (ch === "" || /\s/.test(ch) || ch === "<") {
    finishAuto(inline, state, block, ops, ch)
    return
  }
  if (ch === "(") {
    auto.parens += 1
    flushAutoTail(inline, state, block, ops, auto)
    ops.raw(state, block, ch)
    auto.text += ch
    inline.prev = ch
    return
  }
  if (ch === ")") {
    if (auto.parens > 0) {
      auto.parens -= 1
      flushAutoTail(inline, state, block, ops, auto)
      ops.raw(state, block, ch)
      auto.text += ch
    } else {
      auto.tail += ch
    }
    return
  }
  const top = inline.stack[inline.stack.length - 1]
  if (top && top.char === ch && (ch === "*" || ch === "_" || ch === "~")) {
    finishAuto(inline, state, block, ops, ch)
    return
  }
  if (AUTO_TAIL.includes(ch)) {
    auto.tail += ch
    return
  }
  flushAutoTail(inline, state, block, ops, auto)
  ops.raw(state, block, ch)
  auto.text += ch
  inline.prev = ch
}
function feedUrlPrefix(inline, state, block, ch, ops) {
  const prefix = inline.urlPrefix
  const candidate = (prefix.buffer + ch).toLowerCase()
  const matches = ["http://", "https://", "www."].some((item) => item.startsWith(candidate))
  if (!matches) {
    if (prefix.anchor.parentNode) prefix.anchor.parentNode.removeChild(prefix.anchor)
    inline.urlPrefix = null
    return false
  }
  ops.raw(state, block, ch)
  prefix.buffer += ch
  inline.prev = ch
  if (candidate === "http://" || candidate === "https://" || candidate === "www.") {
    inline.urlPrefix = null
    inline.auto = { anchor: prefix.anchor, text: prefix.buffer, tail: "", parens: 0 }
  }
  return true
}
function feedEscape(inline, state, block, ch, ops) {
  inline.escape = false
  if (ESCAPABLE.includes(ch)) {
    ops.raw(state, block, ch)
    inline.prev = ch
    return true
  }
  ops.raw(state, block, "\\")
  inline.prev = "\\"
  return false
}
function feedInlineBody(inline, state, block, ch, ops) {
  if (inline.atStart) {
    if (inline.hostTag === "li" && ch === "[") {
      inline.atStart = false
      inline.task = { buf: "[" }
      return
    }
    inline.atStart = false
  }
  if (ch === "\n") {
    ops.breakBatch(state, block)
    inline.host.appendChild(block.doc.createElement("br"))
    inline.prev = "\n"
    return
  }
  if (ch === "!") {
    inline.bang = true
    return
  }
  if (ch === "<") {
    if (inline.link) {
      ops.raw(state, block, ch)
      inline.prev = ch
      return
    }
    startAngle(inline, state, block, ops)
    return
  }
  if (ch === "`") {
    startCode(inline, state, block, ops)
    return
  }
  if (ch === "*" || ch === "_" || ch === "~") {
    startDelimiter(inline, state, block, ch, ops)
    return
  }
  if (ch === "\\") {
    inline.escape = true
    return
  }
  if (ch === "[") {
    if (inline.link) {
      ops.raw(state, block, "[")
      inline.prev = "["
      return
    }
    startLink(inline, state, block, ops)
    return
  }
  if (ch === "]" && inline.link && inline.link.phase === "label") {
    inline.pendingClose = true
    return
  }
  if (ch === "h" || ch === "H" || ch === "w" || ch === "W") {
    if (!inline.link && (inline.prev === "" || !/[A-Za-z0-9_]/.test(inline.prev))) {
      ops.breakBatch(state, block)
      const anchor = addAnchor(inline, block)
      inline.urlPrefix = { buffer: ch, anchor }
      ops.raw(state, block, ch)
      inline.prev = ch
      return
    }
  }
  ops.raw(state, block, ch)
  inline.prev = ch
}
function feedInlineChar(inline, state, block, ch, ops) {
  if (inline.code) {
    feedCode(inline, state, block, ch, ops)
    return
  }
  if (inline.link && inline.link.phase === "url") {
    feedLinkUrl(inline, state, block, ch, ops)
    return
  }
  if (inline.image) {
    feedImage(inline, state, block, ch, ops)
    return
  }
  if (inline.task) {
    feedTask(inline, state, block, ch, ops)
    return
  }
  if (inline.auto) {
    feedAuto(inline, state, block, ch, ops)
    return
  }
  if (inline.angle) {
    feedAngle(inline, state, block, ch, ops)
    return
  }
  if (inline.urlPrefix !== null) {
    if (feedUrlPrefix(inline, state, block, ch, ops)) return
  }
  if (inline.bang) {
    inline.bang = false
    if (ch === "[") {
      startImage(inline, state, block, ops)
      return
    }
    ops.raw(state, block, "!")
    inline.prev = "!"
    feedInlineChar(inline, state, block, ch, ops)
    return
  }
  if (inline.escape && feedEscape(inline, state, block, ch, ops)) return
  if (inline.pendingClose && feedAfterBracket(inline, state, block, ch, ops)) return
  if (inline.delim) {
    if (ch === inline.delim.char) {
      inline.delim.count += 1
      tryCloseDelim(inline, state, block, ops)
      return
    }
    const run = inline.delim
    inline.delim = null
    resolveDelimiter(inline, state, block, run, ch, ops)
  }
  feedInlineBody(inline, state, block, ch, ops)
}
function feedInlineText(state, block, text, ops) {
  if (!block || !block.host || !block.doc || typeof block.doc.createComment !== "function") return false
  const inline = ensureInline(block)
  for (const ch of text) feedInlineChar(inline, state, block, ch, ops)
  return true
}
function flushInlineText(state, block, ops) {
  if (!block || !block.inline || !block.host) return false
  const inline = block.inline
  if (inline.auto) finishAuto(inline, state, block, ops, "")
  if (inline.angle) restoreAnglePrefix(inline, state, block, ops)
  if (inline.urlPrefix) {
    if (inline.urlPrefix.anchor.parentNode) inline.urlPrefix.anchor.parentNode.removeChild(inline.urlPrefix.anchor)
    inline.urlPrefix = null
  }
  if (inline.bang) {
    inline.bang = false
    ops.raw(state, block, "!")
    inline.prev = "!"
  }
  if (inline.task) {
    ops.raw(state, block, inline.task.buf)
    inline.prev = inline.task.buf[inline.task.buf.length - 1]
    inline.task = null
  }
  if (inline.image) {
    const image = inline.image
    if (image.phase === "alt") abortImage(inline, state, block, ops, "")
    else if (image.phase === "after") abortImage(inline, state, block, ops, "]")
    else abortImage(inline, state, block, ops, `](${image.url}`)
  }
  if (inline.link) {
    const link = inline.link
    const closing = inline.pendingClose
    inline.link = null
    inline.pendingClose = false
    if (closing || link.phase === "label") restoreLinkLiteral(link, inline, state, block, ops, closing ? "]" : "")
    else restoreLinkLiteral(link, inline, state, block, ops, `](${link.url}`)
  }
  if (inline.pendingClose) {
    inline.pendingClose = false
    ops.raw(state, block, "]")
    inline.prev = "]"
  }
  if (inline.escape) {
    inline.escape = false
    ops.raw(state, block, "\\")
    inline.prev = "\\"
  }
  if (inline.delim) {
    ops.raw(state, block, inline.delim.char.repeat(inline.delim.count))
    inline.prev = inline.delim.char
    inline.delim = null
  }
  if (inline.code) {
    const code = inline.code
    inline.code = null
    replaceAnchor(code.anchor, "`".repeat(code.ticks))
    if (code.closeCount > 0) {
      ops.raw(state, block, "`".repeat(code.closeCount))
      inline.prev = "`"
    }
  }
  if (typeof ops.clearPendingStyles === "function") ops.clearPendingStyles(state, block)
  return true
}
export { feedInlineText, flushInlineText, inkUsesRichFence, quoteContentStart }
