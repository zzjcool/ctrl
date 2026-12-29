import { t, hasTranslation } from "./i18n.js"
import { toast } from "./api.js"
import { parseHash } from "./route.js"
import { createGhosttyTerminal } from "./terminal-ghostty.js"
import { createTerminalRenderer } from "./terminal-render.js"
const INPUT_CHUNK_BYTES = 32768

const WS_PATH = "/api/v1/terminal/ws"
const RESIZE_DEBOUNCE_MS = 120
const PING_INTERVAL_MS = 25000
const QUEUE_LIMIT = 512
const TEXT_ENCODER = new TextEncoder()
const SPECIAL_KEYS = new Set(["Enter", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Insert", "Help", "PrintScreen", "Pause", "ContextMenu"])
let activeSession = null
function makeEl(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}
function makeButton(className, label, onClick) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = className
  button.textContent = label
  button.addEventListener("click", onClick)
  return button
}
function closeCodeInfo(code, reason) {
  if (code === 4000) return { text: t("terminal.error-IDLE_TIMEOUT"), action: t("terminal.retry") }
  if (code === 4001) return { text: t("terminal.error-TOO_MANY_SESSIONS"), action: t("terminal.retry") }
  if (code === 4002) return { text: t("terminal.error-BACKPRESSURE"), action: t("terminal.retry") }
  if (code === 4003) return { text: t("terminal.disconnected"), action: t("terminal.new-session") }
  if (code === 1008) return { text: t("terminal.error-AUTH_FAILED"), action: t("terminal.retry") }
  const detail = typeof reason === "string" && reason.trim() !== "" ? reason.trim() : `code ${code}`
  return { text: t("terminal.error-connection", [detail]), action: t("terminal.retry") }
}
function errorText(code, message) {
  const codeText = String(code === undefined || code === null ? "" : code).trim()
  if (codeText !== "") {
    const key = "terminal.error-" + codeText
    if (hasTranslation(key)) return t(key)
  }
  const messageText = typeof message === "string" ? message.trim() : ""
  if (messageText !== "") return messageText
  return t("terminal.error-UNKNOWN")
}
function exitText(frame) {
  const signal = frame && frame.signal !== undefined && frame.signal !== null ? frame.signal : ""
  if (signal !== "" && signal !== 0 && signal !== "0") return t("terminal.exited-signal-0", [signal])
  const code = frame && frame.code !== undefined && frame.code !== null ? frame.code : 0
  return t("terminal.exited-0", [code])
}
function isSpecialKey(event) {
  const key = typeof event.key === "string" ? event.key : ""
  if (SPECIAL_KEYS.has(key)) return true
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(key)
}
function isCopyShortcut(event) {
  const key = typeof event.key === "string" ? event.key.toLowerCase() : ""
  if (key !== "c" || event.altKey) return false
  if (event.metaKey && !event.ctrlKey) return true
  return Boolean(event.ctrlKey && !event.metaKey)
}
function isPasteShortcut(event) {
  const key = typeof event.key === "string" ? event.key.toLowerCase() : ""
  if (key !== "v" || event.altKey) return false
  if (event.metaKey && !event.ctrlKey) return true
  return Boolean(event.ctrlKey && !event.metaKey)
}
function isBrowserReserved(event) {
  const key = typeof event.key === "string" ? event.key.toLowerCase() : ""
  if (key === "f5" || key === "f11" || key === "f12") return true
  if (!event.ctrlKey && !event.metaKey) return false
  if (key === "r") return true
  if (event.metaKey && (key === "l" || key === "t" || key === "n" || key === "w" || key === "q")) return true
  return Boolean(event.ctrlKey && event.shiftKey && (key === "i" || key === "j"))
}
class TerminalSession {
  constructor(machine, options) {
    this.machine = machine
    this.options = options
    this.machineId = typeof machine.id === "string" ? machine.id : String(machine.id === undefined || machine.id === null ? "" : machine.id)
    const name = typeof machine.name === "string" ? machine.name.trim() : ""
    this.machineName = name !== "" ? name : this.machineId || t("terminal.terminal")
    this.transport = machine.kind === "local" || this.machineId === "local" ? "local" : "ssh"
    this.refs = {}
    this.renderer = null
    this.core = null
    this.ws = null
    this.queue = []
    this.status = "connecting"
    this.ready = false
    this.closed = false
    this.closing = false
    this.receivedExit = false
    this.protocolError = false
    this.composing = false
    this.sessionToken = 0
    this.cols = 80
    this.rows = 24
    this.cellWidth = 8
    this.cellHeight = 16
    this.resizeTimer = 0
    this.pingTimer = 0
    this.rafId = 0
    this.previousFocus = null
    this.resizeObserver = null
    this.onClose = null
    this.handleKeydown = this.handleKeydown.bind(this)
    this.handleVisibility = this.handleVisibility.bind(this)
    this.handleWindowResize = this.handleWindowResize.bind(this)
    this.handleHashChange = this.handleHashChange.bind(this)
    this.handleInput = this.handleInput.bind(this)
    this.handleCompositionStart = this.handleCompositionStart.bind(this)
    this.handleCompositionEnd = this.handleCompositionEnd.bind(this)
    this.handlePaste = this.handlePaste.bind(this)
    this.handleFocus = this.handleFocus.bind(this)
    this.handleBlur = this.handleBlur.bind(this)
  }
  open() {
    this.previousFocus = document.activeElement && typeof document.activeElement.focus === "function" ? document.activeElement : null
    this.buildDom()
    document.body.appendChild(this.refs.overlay)
    this.setupRenderer()
    this.bindInput()
    document.addEventListener("keydown", this.handleKeydown, true)
    document.addEventListener("visibilitychange", this.handleVisibility)
    window.addEventListener("resize", this.handleWindowResize)
    window.addEventListener("hashchange", this.handleHashChange)
    this.setupResizeObserver()
    if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === "function") {
      document.fonts.ready.then(() => { if (!this.closed) this.handleResize() }).catch(() => {})
    }
    this.setStatus("connecting")
    this.updateTransport(this.transport, this.machine.kind)
    this.updateSizeLabel()
    try { this.refs.input.focus({ preventScroll: true }) } catch { try { this.refs.input.focus() } catch {} }
    this.startSession()
  }
  buildDom() {
    this.refs = {}
    const overlay = makeEl("div", "terminal-overlay")
    overlay.setAttribute("role", "dialog")
    overlay.setAttribute("aria-modal", "true")
    overlay.setAttribute("aria-label", t("terminal.terminal") + " - " + this.machineName)
    const panel = makeEl("div", "terminal-panel")
    const header = this.buildHeader()
    const notice = makeEl("div", "terminal-notice")
    notice.hidden = true
    const noticeText = makeEl("span", "terminal-notice-text")
    const noticeAction = makeEl("button", "terminal-btn terminal-notice-action", t("terminal.retry"))
    noticeAction.type = "button"
    noticeAction.hidden = true
    notice.append(noticeText, noticeAction)
    const stage = this.buildStage()
    const footer = this.buildFooter()
    panel.append(header.element, notice, stage.stage, footer.footer)
    overlay.appendChild(panel)
    Object.assign(this.refs, {
      overlay, panel, header: header.element, title: header.title, badge: header.badge,
      statusDot: header.statusDot, statusText: header.statusText,
      copyButton: header.copyButton, pasteButton: header.pasteButton, sessionButton: header.sessionButton, closeButton: header.closeButton,
      notice, noticeText, noticeAction,
      stage: stage.stage, screen: stage.screen, lines: stage.lines, cursor: stage.cursor, input: stage.input, jump: stage.jump,
      footer: footer.footer, hint: footer.hint, scrolledNote: footer.scrolledNote, size: footer.size,
    })
  }
  buildHeader() {
    const element = makeEl("header", "terminal-head")
    const heading = makeEl("div", "terminal-heading")
    const title = makeEl("span", "terminal-title", this.machineName)
    const badge = makeEl("span", "terminal-badge")
    const status = makeEl("span", "terminal-status")
    const statusDot = makeEl("span", "terminal-dot")
    const statusText = makeEl("span", "terminal-status-text")
    status.append(statusDot, statusText)
    heading.append(title, badge, status)
    const actions = makeEl("div", "terminal-actions")
    const copyButton = makeButton("terminal-btn terminal-copy", t("terminal.copy"), () => { void this.copySelection() })
    copyButton.addEventListener("mousedown", (event) => event.preventDefault())
    const pasteButton = makeButton("terminal-btn terminal-paste", t("terminal.paste"), () => { void this.pasteFromClipboard() })
    pasteButton.addEventListener("mousedown", (event) => event.preventDefault())
    const sessionButton = makeButton("terminal-btn terminal-session", t("terminal.reconnect"), () => { this.restartSession() })
    const closeButton = makeButton("terminal-btn terminal-close", t("terminal.close"), () => { this.close() })
    actions.append(copyButton, pasteButton, sessionButton, closeButton)
    element.append(heading, actions)
    return { element, title, badge, statusDot, statusText, copyButton, pasteButton, sessionButton, closeButton }
  }
  buildStage() {
    const stage = makeEl("div", "terminal-stage")
    const screen = makeEl("div", "terminal-screen")
    const lines = makeEl("div", "terminal-lines")
    const cursor = makeEl("div", "terminal-cursor")
    cursor.hidden = true
    cursor.setAttribute("aria-hidden", "true")
    lines.appendChild(cursor)
    screen.appendChild(lines)
    const input = document.createElement("textarea")
    input.className = "terminal-input"
    input.setAttribute("autocomplete", "off")
    input.setAttribute("autocorrect", "off")
    input.setAttribute("autocapitalize", "off")
    input.setAttribute("spellcheck", "false")
    input.setAttribute("aria-label", t("terminal.input-label"))
    const jump = makeButton("terminal-jump", t("terminal.back-to-bottom"), () => {})
    jump.hidden = true
    stage.append(screen, input, jump)
    return { stage, screen, lines, cursor, input, jump }
  }
  buildFooter() {
    const footer = makeEl("footer", "terminal-foot")
    const hint = makeEl("span", "terminal-hint", t("terminal.hint"))
    const scrolledNote = makeEl("span", "terminal-scrolled-note", t("terminal.scrolled"))
    scrolledNote.hidden = true
    const size = makeEl("span", "terminal-size", `${this.cols}x${this.rows}`)
    footer.append(hint, scrolledNote, size)
    return { footer, hint, scrolledNote, size }
  }
  setupRenderer() {
    this.renderer = createTerminalRenderer({
      screen: this.refs.screen, linesHost: this.refs.lines, cursorEl: this.refs.cursor,
      jumpButton: this.refs.jump, input: this.refs.input,
      onScroll: (delta) => this.scrollBy(delta),
      onScrollToBottom: () => this.scrollToBottom(),
      onViewportChange: (active) => this.onViewportChange(active),
    })
    this.renderer.setFocused(document.activeElement === this.refs.input)
    this.renderer.setVisible(!document.hidden)
  }
  bindInput() {
    const input = this.refs.input
    input.addEventListener("input", this.handleInput)
    input.addEventListener("compositionstart", this.handleCompositionStart)
    input.addEventListener("compositionend", this.handleCompositionEnd)
    input.addEventListener("paste", this.handlePaste)
    input.addEventListener("focus", this.handleFocus)
    input.addEventListener("blur", this.handleBlur)
  }
  setupResizeObserver() {
    if (typeof ResizeObserver === "undefined") return
    this.resizeObserver = new ResizeObserver(() => this.handleResize())
    this.resizeObserver.observe(this.refs.screen)
  }
  startSession() {
    if (this.closed) return
    const token = ++this.sessionToken
    this.teardownSocket()
    this.disposeCore()
    this.queue = []
    this.ready = false
    this.receivedExit = false
    this.protocolError = false
    this.closing = false
    this.composing = false
    this.renderer.clear()
    this.refs.input.value = ""
    this.refs.input.readOnly = false
    this.setStatus("connecting")
    this.showNotice(t("terminal.loading-core"), "", null)
    this.measureGrid()
    this.updateSizeLabel()
    this.updateTransport(this.transport, this.machine.kind)
    void this.loadCore(token)
  }
  measureGrid() {
    if (!this.renderer) return
    const metrics = this.renderer.measure()
    this.cols = metrics.cols
    this.rows = metrics.rows
    this.cellWidth = metrics.cellWidth
    this.cellHeight = metrics.cellHeight
  }
  async loadCore(token) {
    if (typeof WebAssembly === "undefined") {
      this.failCore(token)
      return
    }
    let core = null
    try {
      core = await createGhosttyTerminal({ wasmUrl: this.options.wasmUrl, wasmBytes: this.options.wasmBytes, cols: this.cols, rows: this.rows })
    } catch {
      if (token === this.sessionToken && !this.closed) this.failCore(token)
      return
    }
    if (this.closed || token !== this.sessionToken) {
      try { core.dispose() } catch {}
      return
    }
    this.core = core
    try { core.resize(this.cols, this.rows, Math.round(this.cellWidth), Math.round(this.cellHeight)) } catch {}
    this.showNotice("", "", null)
    this.renderNow()
    this.connectSocket(token)
  }
  failCore(token) {
    if (this.closed || token !== this.sessionToken) return
    this.disposeCore()
    this.setStatus("disconnected")
    this.refs.input.readOnly = true
    if (this.renderer) this.renderer.setActive(false)
    this.showNotice(t("terminal.unsupported"), t("terminal.close"), () => this.close())
  }
  connectSocket(token) {
    const scheme = location.protocol === "https:" ? "wss:" : "ws:"
    const url = `${scheme}//${location.host}${WS_PATH}?machine=${encodeURIComponent(this.machineId)}`
    let socket = null
    try { socket = new WebSocket(url) } catch (error) {
      this.showConnectionError(error && error.message ? String(error.message) : "network")
      return
    }
    this.ws = socket
    socket.binaryType = "arraybuffer"
    socket.onopen = () => {}
    socket.onmessage = (event) => this.onSocketMessage(event, socket, token)
    socket.onerror = () => {
      if (this.ws === socket && token === this.sessionToken && !this.closing && !this.closed) this.showConnectionError("network")
    }
    socket.onclose = (event) => this.onSocketClose(event, socket, token)
    this.setStatus("connecting")
  }
  onSocketMessage(event, socket, token) {
    if (this.closed || token !== this.sessionToken || socket !== this.ws) return
    const data = event ? event.data : null
    if (typeof data === "string") {
      let frame = null
      try { frame = JSON.parse(data) } catch { return }
      if (frame && typeof frame === "object") this.handleFrame(frame)
      return
    }
    if (data instanceof ArrayBuffer) {
      if (!this.core) return
      this.core.write(new Uint8Array(data))
      this.scheduleRender()
      return
    }
    if (data && typeof data.arrayBuffer === "function") {
      data.arrayBuffer().then((buffer) => {
        if (this.closed || token !== this.sessionToken || !this.core) return
        this.core.write(new Uint8Array(buffer))
        this.scheduleRender()
      }).catch(() => {})
    }
  }
  handleFrame(frame) {
    const type = typeof frame.type === "string" ? frame.type : ""
    if (type === "ready") this.handleReady(frame)
    else if (type === "exit") this.handleExitFrame(frame)
    else if (type === "error") this.handleErrorFrame(frame)
  }
  handleReady(frame) {
    if (this.closed) return
    this.ready = true
    this.setStatus("connected")
    this.refs.input.readOnly = false
    this.hideNotice()
    this.updateMachineInfo(frame)
    this.drainOutbound()
    const serverCols = Number(frame.cols)
    const serverRows = Number(frame.rows)
    if (this.ws && this.ws.readyState === WebSocket.OPEN && (serverCols !== this.cols || serverRows !== this.rows)) this.sendResizeNow()
    this.startPing()
    this.renderNow()
  }
  updateMachineInfo(frame) {
    if (frame.machine && typeof frame.machine === "object") {
      const name = typeof frame.machine.name === "string" ? frame.machine.name.trim() : ""
      if (name !== "") {
        this.machineName = name
        if (this.refs.title) this.refs.title.textContent = name
      }
    }
    if (frame.transport === "local" || frame.transport === "ssh") this.transport = frame.transport
    const kind = frame.machine && typeof frame.machine.kind === "string" ? frame.machine.kind : this.machine.kind
    this.updateTransport(this.transport, kind)
  }
  handleExitFrame(frame) {
    if (this.closed) return
    this.receivedExit = true
    this.stopPing()
    this.setStatus("disconnected")
    this.refs.input.readOnly = true
    this.showNotice(exitText(frame), t("terminal.new-session"), () => this.restartSession())
    this.scheduleRender()
  }
  handleErrorFrame(frame) {
    if (this.closed) return
    this.protocolError = true
    this.stopPing()
    this.setStatus("disconnected")
    this.refs.input.readOnly = true
    this.showNotice(errorText(frame.code, frame.message), t("terminal.retry"), () => this.restartSession())
    this.scheduleRender()
  }
  onSocketClose(event, socket, token) {
    if (this.closed || this.closing || token !== this.sessionToken || socket !== this.ws) return
    this.ws = null
    this.ready = false
    this.stopPing()
    const code = Number(event && event.code) || 0
    const reason = event && typeof event.reason === "string" ? event.reason : ""
    const hadNotice = this.receivedExit || this.protocolError
    this.setStatus("disconnected")
    this.refs.input.readOnly = true
    if (hadNotice) return
    if (code === 1000) {
      this.showNotice(t("terminal.disconnected"), t("terminal.new-session"), () => this.restartSession())
      return
    }
    const info = closeCodeInfo(code, reason)
    this.showNotice(info.text, info.action, () => this.restartSession())
  }
  showConnectionError(detail) {
    if (this.closed || this.closing) return
    this.stopPing()
    this.setStatus("disconnected")
    this.refs.input.readOnly = true
    this.showNotice(t("terminal.error-connection", [detail]), t("terminal.retry"), () => this.restartSession())
  }
  teardownSocket() {
    this.stopPing()
    const socket = this.ws
    this.ws = null
    this.ready = false
    if (!socket) return
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    try {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "close" }))
        socket.close(1000)
      } else if (socket.readyState === WebSocket.CONNECTING) {
        socket.close(1000)
      }
    } catch {}
  }
  disposeCore() {
    if (!this.core) return
    try { this.core.dispose() } catch {}
    this.core = null
  }
  restartSession() {
    if (this.closed) return
    this.startSession()
    try { this.refs.input.focus({ preventScroll: true }) } catch {}
  }
  sendNow(data) {
    if (!this.ws) return
    try {
      if (data instanceof Uint8Array && data.byteLength > INPUT_CHUNK_BYTES) {
        for (let offset = 0; offset < data.byteLength; offset += INPUT_CHUNK_BYTES) {
          this.ws.send(data.subarray(offset, Math.min(data.byteLength, offset + INPUT_CHUNK_BYTES)))
        }
        return
      }
      this.ws.send(data)
    } catch {}
  }
  enqueue(data) {
    if (this.ready && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendNow(data)
      return
    }
    if (this.queue.length >= QUEUE_LIMIT) this.queue.shift()
    this.queue.push(data)
  }
  drainOutbound() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const pending = this.queue
    this.queue = []
    for (const data of pending) this.sendNow(data)
  }
  sendInput(bytes) {
    if (this.closed || this.status === "disconnected" || !this.core || !bytes || bytes.length === 0) return
    try { this.core.scrollToBottom() } catch {}
    this.enqueue(bytes)
    this.scheduleRender()
  }
  sendTextInput(text) {
    if (typeof text !== "string" || text === "") return
    this.sendInput(TEXT_ENCODER.encode(text))
  }
  sendPasteText(text) {
    if (!this.core || typeof text !== "string" || text === "") return
    let bytes = null
    try { bytes = this.core.encodePaste(text) } catch { bytes = null }
    this.sendInput(bytes)
  }
  sendResizeNow() {
    if (this.closed || this.status === "disconnected") return
    this.enqueue(JSON.stringify({ type: "resize", cols: this.cols, rows: this.rows }))
  }
  startPing() {
    this.stopPing()
    this.pingTimer = window.setInterval(() => {
      if (this.closed || !this.ready) return
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.sendNow(JSON.stringify({ type: "ping" }))
    }, PING_INTERVAL_MS)
  }
  stopPing() {
    if (!this.pingTimer) return
    window.clearInterval(this.pingTimer)
    this.pingTimer = 0
  }
  handleResize() {
    if (this.closed) return
    if (this.resizeTimer) window.clearTimeout(this.resizeTimer)
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = 0
      this.applyResize()
    }, RESIZE_DEBOUNCE_MS)
  }
  applyResize() {
    if (this.closed || !this.renderer) return
    const metrics = this.renderer.measure()
    const colsChanged = metrics.cols !== this.cols || metrics.rows !== this.rows
    const cellChanged = metrics.cellWidth !== this.cellWidth || metrics.cellHeight !== this.cellHeight
    this.cols = metrics.cols
    this.rows = metrics.rows
    this.cellWidth = metrics.cellWidth
    this.cellHeight = metrics.cellHeight
    if (!colsChanged && !cellChanged) return
    this.updateSizeLabel()
    if (!this.core) return
    try { this.core.resize(this.cols, this.rows, Math.round(this.cellWidth), Math.round(this.cellHeight)) } catch {}
    if (colsChanged) this.sendResizeNow()
    this.scheduleRender()
  }
  updateSizeLabel() {
    if (this.refs.size) this.refs.size.textContent = `${this.cols}x${this.rows}`
  }
  updateTransport(transport, kind) {
    const local = transport === "local" || kind === "local" || this.machineId === "local"
    this.transport = local ? "local" : "ssh"
    if (this.refs.badge) this.refs.badge.textContent = t(local ? "terminal.local" : "terminal.ssh")
  }
  setStatus(status) {
    this.status = status
    if (status === "disconnected") this.ready = false
    if (this.refs.overlay) this.refs.overlay.dataset.status = status
    if (this.refs.statusDot) {
      this.refs.statusDot.classList.toggle("is-connecting", status === "connecting")
      this.refs.statusDot.classList.toggle("is-connected", status === "connected")
      this.refs.statusDot.classList.toggle("is-disconnected", status === "disconnected")
    }
    if (this.refs.statusText) this.refs.statusText.textContent = t("terminal." + status)
    if (this.refs.sessionButton) this.refs.sessionButton.textContent = status === "disconnected" ? t("terminal.new-session") : t("terminal.reconnect")
    if (this.renderer) this.renderer.setActive(status !== "disconnected")
  }
  showNotice(text, actionLabel, action) {
    const notice = this.refs.notice
    if (!notice) return
    const message = typeof text === "string" ? text : ""
    if (message === "") {
      notice.hidden = true
      return
    }
    this.refs.noticeText.textContent = message
    notice.hidden = false
    const button = this.refs.noticeAction
    if (!button) return
    if (typeof actionLabel === "string" && actionLabel !== "" && typeof action === "function") {
      button.hidden = false
      button.textContent = actionLabel
      button.onclick = () => { action() }
    } else {
      button.hidden = true
      button.onclick = null
    }
  }
  hideNotice() {
    this.showNotice("", "", null)
  }
  onViewportChange(active) {
    if (this.refs.scrolledNote) this.refs.scrolledNote.hidden = active === true
  }
  scheduleRender() {
    if (this.closed || this.rafId || !this.core) return
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = 0
      this.renderNow()
    })
  }
  renderNow() {
    if (this.closed || !this.core || !this.renderer) return
    let snap = null
    try { snap = this.core.snapshot() } catch { return }
    this.renderer.setActive(this.status !== "disconnected")
    this.renderer.render(snap)
  }
  scrollBy(delta) {
    if (this.closed || !this.core) return
    try { this.core.scrollBy(delta) } catch {}
    this.scheduleRender()
  }
  scrollToBottom() {
    if (this.closed || !this.core) return
    try { this.core.scrollToBottom() } catch {}
    this.scheduleRender()
  }
  async copySelection() {
    const text = this.renderer ? this.renderer.selectedText() : ""
    if (text === "") return false
    let copied = false
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text)
        copied = true
      }
    } catch { copied = false }
    if (!copied) {
      try { copied = document.execCommand("copy") } catch { copied = false }
    }
    if (copied) toast(t("terminal.copied"))
    return copied
  }
  async pasteFromClipboard() {
    if (this.closed || !this.core || this.status === "disconnected") return
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
      toast(t("terminal.hint"))
      return
    }
    let text = null
    try { text = await navigator.clipboard.readText() } catch { text = null }
    if (text === null) {
      toast(t("terminal.hint"))
      return
    }
    if (typeof text === "string" && text !== "") {
      this.sendPasteText(text)
      try { this.refs.input.focus({ preventScroll: true }) } catch {}
    }
  }
  handlePaste(event) {
    if (this.closed) return
    if (event && typeof event.preventDefault === "function") event.preventDefault()
    let text = ""
    try { text = event && event.clipboardData ? event.clipboardData.getData("text/plain") : "" } catch { text = "" }
    if (this.refs.input) this.refs.input.value = ""
    if (typeof text === "string" && text !== "") this.sendPasteText(text)
  }
  handleInput() {
    if (this.closed) return
    const input = this.refs.input
    if (!input || this.composing) return
    if (!this.core || this.status === "disconnected") {
      input.value = ""
      return
    }
    const text = input.value
    if (text === "") return
    input.value = ""
    this.sendTextInput(text)
  }
  handleCompositionStart() {
    this.composing = true
  }
  handleCompositionEnd(event) {
    this.composing = false
    const input = this.refs.input
    if (!input) return
    if (!this.core || this.status === "disconnected") {
      input.value = ""
      return
    }
    const value = input.value
    const data = event && typeof event.data === "string" ? event.data : ""
    const text = value !== "" ? value : data
    input.value = ""
    if (text !== "") this.sendTextInput(text)
  }
  handleFocus() {
    if (this.renderer) this.renderer.setFocused(true)
  }
  handleBlur() {
    if (this.renderer) this.renderer.setFocused(false)
  }
  handleVisibility() {
    if (this.renderer) this.renderer.setVisible(!document.hidden)
  }
  handleWindowResize() {
    this.handleResize()
  }
  handleHashChange() {
    if (this.closed) return
    const route = parseHash(location.hash)
    if (route.page !== "machines" || route.id !== this.machineId) this.close()
  }
  handleKeydown(event) {
    if (this.closed || !event) return
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault()
      event.stopPropagation()
      this.close()
      return
    }
    if (event.isComposing || event.keyCode === 229) return
    const fromInput = event.target === this.refs.input
    if (!fromInput) {
      if (isCopyShortcut(event) && this.renderer && this.renderer.selectedText() !== "") {
        event.preventDefault()
        event.stopPropagation()
        void this.copySelection()
      }
      return
    }
    this.handleInputKeydown(event)
  }
  handleInputKeydown(event) {
    if (isCopyShortcut(event)) {
      const text = this.renderer ? this.renderer.selectedText() : ""
      if (text !== "") {
        event.preventDefault()
        event.stopPropagation()
        void this.copySelection()
        return
      }
      const ctrlOnly = event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey
      const isC = typeof event.key === "string" && event.key.toLowerCase() === "c"
      if (!(ctrlOnly && isC)) return
    }
    if (isPasteShortcut(event)) return
    if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "PageUp" || event.key === "PageDown")) {
      event.preventDefault()
      event.stopPropagation()
      this.scrollBy(event.key === "PageUp" ? -this.rows : this.rows)
      return
    }
    if (isBrowserReserved(event)) return
    const special = isSpecialKey(event)
    const combo = Boolean(event.ctrlKey || event.metaKey || event.altKey)
    if (!special && !combo) return
    if (!this.core || this.status === "disconnected") {
      if (special) {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }
    let bytes = null
    try { bytes = this.core.encodeKey(event) } catch { bytes = null }
    if (bytes && bytes.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      this.sendInput(bytes)
      return
    }
    if (special) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.sessionToken += 1
    this.teardownSocket()
    this.disposeCore()
    if (this.resizeTimer) window.clearTimeout(this.resizeTimer)
    this.resizeTimer = 0
    if (this.rafId) {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
      this.resizeObserver = null
    }
    document.removeEventListener("keydown", this.handleKeydown, true)
    document.removeEventListener("visibilitychange", this.handleVisibility)
    window.removeEventListener("resize", this.handleWindowResize)
    window.removeEventListener("hashchange", this.handleHashChange)
    if (this.renderer) {
      this.renderer.dispose()
      this.renderer = null
    }
    if (this.refs.overlay && this.refs.overlay.parentNode) this.refs.overlay.parentNode.removeChild(this.refs.overlay)
    const restore = this.previousFocus
    this.previousFocus = null
    if (restore && document.contains(restore) && typeof restore.focus === "function") {
      try { restore.focus({ preventScroll: true }) } catch { try { restore.focus() } catch {} }
    }
    if (typeof this.onClose === "function") this.onClose()
  }
}
export function openMachineTerminal(machine, options) {
  if (typeof document === "undefined") return null
  if (activeSession) activeSession.close()
  const normalized = machine && typeof machine === "object" ? machine : { id: "local", name: "", kind: "local" }
  const session = new TerminalSession(normalized, options && typeof options === "object" ? options : {})
  activeSession = session
  session.onClose = () => { if (activeSession === session) activeSession = null }
  session.open()
  return session
}
