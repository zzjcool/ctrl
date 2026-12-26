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
  if (!canOpen(run.char, inline.prev, next)) {
    ops.raw(state, block, run.char.repeat(run.count))
    inline.prev = run.char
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
  if (ch === "`") {
    startCode(inline, state, block, ops)
    return
  }
  if (ch === "*" || ch === "_") {
    startDelimiter(inline, state, block, ch, ops)
    return
  }
  if (ch === "\\") {
    inline.escape = true
    return
  }
  if (ch === "[") {
    if (inline.prev === "!" || inline.link) {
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

export { feedInlineText, inkUsesRichFence, quoteContentStart }
