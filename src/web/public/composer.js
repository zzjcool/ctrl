import { t, onLocaleChange } from "./i18n.js"
import { api, apiRoot, messageOf, toast } from "./api.js"
import { MAX_INPUT_HEIGHT, POLL_RUNNING_MS } from "./constants.js"
import { addAttachment, attachmentList, composeMessage, composeMessageExact, putAttachments, setAttachChange, setAttachNotify, setPasteFormatter, takeAttachments } from "./composer-attach.js"
import { rememberAttachment, rememberAttachmentName, uploadPrecheckBytes } from "./images.js"
import { state, els } from "./store.js"
import { syncedNow } from "./time-sync.js"
import { collectTransferFiles, createProgress, isPreparedUpload, prepareUpload, uploadAttachment, uploadErrorMessage, uploadTooLargeError } from "./upload.js"
import { setBusy, isComposingEnter } from "./web-utils.js"
import { captureQuoteComposer, clearQuoteComposer, mountQuoteComposer, restoreQuoteComposer, syncQuoteComposerFromValue } from "./quote-composer.js"
import { createComposerPaste } from "./composer-paste.js"
import { closeMentionAutocomplete, mountMentionAutocomplete } from "./mention-autocomplete.js"
import { wireQuoteMenu } from "./quote-menu.js"
import { wireRowQuote } from "./row-quote.js"
import { hasConfirmedUserMessage } from "./composer-queue.js"

let composerShape = { sync: () => {} }

let pasteComposer = null

let renderQueue = () => {}

let insertOptimisticUser = () => null

let dropOptimisticUser = () => {}

let refreshInbox = () => {}

let schedulePoll = () => {}

let scheduleStickToBottom = () => {}

let stickToLatest = () => {}

let syncRunPanel = () => {}

let updateHead = () => {}

function inputMaxHeight(input) {
  if (typeof getComputedStyle !== "function") return MAX_INPUT_HEIGHT
  const cap = Number.parseFloat(getComputedStyle(input).maxHeight)
  return Number.isFinite(cap) && cap > 0 ? cap : MAX_INPUT_HEIGHT
}

function autosize() {
  const input = els.input
  if (typeof pasteComposer !== "undefined" && pasteComposer) pasteComposer.syncValue(input.value)
  const resting = composerShape.snapshot()
  if (typeof composerShape.guard === "function") composerShape.guard(resting, true)
  input.style.overflowY = "hidden"
  input.style.height = "auto"
  const cap = inputMaxHeight(input)
  const grown = Math.min(input.scrollHeight || 0, cap)
  const next = composerShape.isWide?.() === true ? cap : grown
  input.style.height = `${next}px`
  input.style.overflowY = (input.scrollHeight || 0) > cap + 1 ? "auto" : "hidden"
  composerShape.sync(resting)
}

const WIDE_MARKS = {
  wide: { label: "收起编辑区", title: "收起编辑区" },
  narrow: { label: "展开编辑区", title: "展开编辑长文本" },
}
onLocaleChange(() => { Object.assign(WIDE_MARKS.wide, { label: t("composer.collapse-editor"), title: t("composer.collapse-editor") }); Object.assign(WIDE_MARKS.narrow, { label: t("composer.expand-editor"), title: t("composer.expand-to-edit-long-text") }) })

function wideOpen() {
  return Boolean(els.composer && els.composer.classList && els.composer.classList.contains("is-wide"))
}

function sendTitle(open) {
  return open ? t("composer.send-cmd-ctrl-enter") : t("composer.send-enter")
}

function hintText(open) {
  return open
    ? t("composer.enter-for-newline-cmd-ctrl-enter-to-send-pas")
    : t("composer.enter-to-send-shift-enter-for-a-new-line-pas")
}

function smoothFollowActive() {
  if (state.sending === true) return true
  if (state.turn && state.turn.running === true) return true
  if (state.partialEl && state.partialEl.row) return true
  if (state.thinkingEl && state.thinkingEl.row) return true
  return Array.isArray(state.optimisticRows) && state.optimisticRows.length > 0
}

function restickWhileBoxMoves(follow) {
  const token = (restickWhileBoxMoves.token = (restickWhileBoxMoves.token || 0) + 1)
  if (follow !== true) {
    scheduleStickToBottom()
    return
  }
  const raf =
    typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
      ? (run) => window.requestAnimationFrame(run)
      : null
  if (raf === null) {
    stickToLatest()
    return
  }
  let last = els.composerBox.offsetHeight
  let still = 0
  const tick = () => {
    if (token !== restickWhileBoxMoves.token) return
    if (state.stickToBottom !== true) return
    const height = els.composerBox.offsetHeight
    if (smoothFollowActive()) scheduleStickToBottom()
    else stickToLatest()
    still = height === last ? still + 1 : 0
    last = height
    if (still >= 2) return
    raf(tick)
  }
  raf(tick)
}

function paintWide(open) {
  const button = els.expand
  if (button) {
    const mark = open ? WIDE_MARKS.wide : WIDE_MARKS.narrow
    button.setAttribute("aria-expanded", open ? "true" : "false")
    button.setAttribute("aria-label", mark.label)
    button.title = mark.title
  }
  if (els.send) els.send.title = sendTitle(open)
  if (els.hint) els.hint.textContent = hintText(open)
}

function setWide(open) {
  const input = els.input
  const next = open === true
  if (wideOpen() === next) return
  const follow = state.stickToBottom === true
  const resting = composerShape.snapshot()
  if (typeof composerShape.guard === "function") composerShape.guard(resting, true)
  els.composer.classList.toggle("is-wide", next)
  paintWide(next)
  input.style.overflowY = "hidden"
  input.style.height = "auto"
  const cap = inputMaxHeight(input)
  const grown = next ? cap : Math.min(input.scrollHeight || 0, cap)
  input.style.height = `${grown}px`
  input.style.overflowY = (input.scrollHeight || 0) > cap + 1 ? "auto" : "hidden"
  const changed = composerShape.sync(resting)
  if (changed !== false) restickWhileBoxMoves(follow)
  scheduleStickToBottom()
  input.focus()
}

function toggleWide() {
  setWide(!wideOpen())
}

function setComposerFocus(active) {
  const next = active === true
  if (els.composer.classList.contains("is-focused") === next) return
  const follow = state.stickToBottom === true
  const resting = composerShape.snapshot()
  els.composer.classList.toggle("is-focused", next)
  const changed = composerShape.sync(resting)
  if (changed !== false) restickWhileBoxMoves(follow)
  scheduleStickToBottom()
}

let pressedButton = null

let stopHold = false

let stopClicked = false

function releaseStopHold() {
  if (!stopHold) return
  stopHold = false
  stopClicked = false
  const active = typeof document !== "undefined" ? document.activeElement : null
  if (!composerHasFocus(active)) setComposerFocus(false)
}

function wireStopHold() {
  if (!els.stopButton || typeof els.stopButton.addEventListener !== "function") return
  els.stopButton.addEventListener("pointerdown", () => {
    if (!(state.turn && state.turn.running)) return
    if (!els.composer.classList.contains("is-focused")) return
    stopHold = true
    stopClicked = false
  })
  els.stopButton.addEventListener("click", () => {
    if (stopHold) stopClicked = true
  })
  const release = () => {
    if (!stopHold || stopClicked || state.aborting) return
    if (typeof window === "undefined" || typeof window.setTimeout !== "function") {
      releaseStopHold()
      return
    }
    window.setTimeout(() => {
      if (stopHold && !stopClicked && !state.aborting) releaseStopHold()
    }, 0)
  }
  els.stopButton.addEventListener("pointercancel", release)
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("pointerup", release)
}

function clearPressed() {
  if (pressedButton && pressedButton.classList) pressedButton.classList.remove("is-pressed")
  pressedButton = null
}

function markPressed(event) {
  const target = event && event.target
  const button = target && typeof target.closest === "function" ? target.closest("button") : null
  if (!button || button.disabled) return
  clearPressed()
  button.classList.add("is-pressed")
  pressedButton = button
}

function wireComposerPress() {
  if (!els.composer || typeof els.composer.addEventListener !== "function") return
  els.composer.addEventListener("pointerdown", markPressed)
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return
  window.addEventListener("pointerup", clearPressed)
  window.addEventListener("pointercancel", clearPressed)
  window.addEventListener("blur", clearPressed)
}

function composerHasFocus(node) {
  return Boolean(node && els.composer && typeof els.composer.contains === "function" && els.composer.contains(node))
}

function wireComposerFocus() {
  els.input.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch") return
    els.input.focus()
    setComposerFocus(true)
  })
  els.input.addEventListener("focus", () => setComposerFocus(true))
  if (els.composer && typeof els.composer.addEventListener === "function") {
    els.composer.addEventListener("focusin", () => setComposerFocus(true))
    els.composer.addEventListener("focusout", (event) => {
      if (composerHasFocus(event && event.relatedTarget)) return
      if (stopHold) return
      setComposerFocus(false)
    })
  }
  wireStopHold()
  wireComposerPress()
}

function updateComposer() {
  setBusy(els.send, state.sending)
  els.send.title = sendTitle(wideOpen())
  if (els.stopButton) {
    const busy = state.aborting === true
    els.stopButton.classList.toggle("is-aborting", busy)
    els.stopButton.setAttribute("aria-busy", busy ? "true" : "false")
  }
  if (els.queueBar) renderQueue()
}

function attachProgress() {
  return createProgress({ box: els.composerProgress, bar: els.composerProgressBar, text: els.composerProgressText })
}

const uploadFailures = []

let uploadFailureCounter = 0

let attachBusy = false

function uploadFailureName(file) {
  return String(file && file.name ? file.name : t("composer.file"))
}

function uploadFailureRow(entry) {
  const row = document.createElement("div")
  row.className = "composer-upload-failure"
  row.dataset.uploadFailure = entry.id
  const text = document.createElement("span")
  text.className = "composer-upload-failure-text"
  text.textContent = t("composer.upload-failed-file-0-1", [entry.name, uploadErrorMessage(entry.error)])
  text.title = text.textContent
  const retry = document.createElement("button")
  retry.type = "button"
  retry.className = "composer-upload-failure-action"
  retry.textContent = entry.busy ? t("composer.uploading") : t("composer.retry")
  retry.disabled = entry.busy || attachBusy
  retry.setAttribute("aria-label", t("composer.retry-upload-0", [entry.name]))
  retry.addEventListener("click", () => { void retryUploadFailure(entry.id) })
  const dismiss = document.createElement("button")
  dismiss.type = "button"
  dismiss.className = "composer-upload-failure-action"
  dismiss.textContent = t("composer.dismiss")
  dismiss.disabled = entry.busy
  dismiss.setAttribute("aria-label", t("composer.dismiss-upload-error-for-0", [entry.name]))
  dismiss.addEventListener("click", () => dismissUploadFailure(entry.id))
  row.appendChild(text)
  row.appendChild(retry)
  row.appendChild(dismiss)
  return row
}

function renderUploadFailures() {
  const box = els.composerUploadFailures
  if (!box) return
  const rows = uploadFailures.map((entry) => uploadFailureRow(entry))
  if (typeof box.replaceChildren === "function") box.replaceChildren(...rows)
  else {
    while (box.firstChild) box.removeChild(box.firstChild)
    for (const row of rows) box.appendChild(row)
  }
  box.hidden = uploadFailures.length === 0
  if (els.composer && els.composer.classList) els.composer.classList.toggle("has-upload-failures", uploadFailures.length > 0)
}

onLocaleChange(() => renderUploadFailures())

function rememberUploadFailure(file, error, prepared) {
  const entry = {
    id: `upload-failure-${(uploadFailureCounter += 1)}`,
    file,
    prepared: prepared || null,
    error,
    name: uploadFailureName(file),
    busy: false,
  }
  uploadFailures.push(entry)
  renderUploadFailures()
  return entry
}

function dismissUploadFailure(id) {
  const at = uploadFailures.findIndex((entry) => entry.id === id)
  if (at < 0) return
  uploadFailures.splice(at, 1)
  renderUploadFailures()
  if (els.input && typeof els.input.focus === "function") els.input.focus()
}

async function retryUploadFailure(id) {
  const entry = uploadFailures.find((item) => item.id === id)
  if (!entry || entry.busy || attachBusy) return
  entry.busy = true
  attachBusy = true
  els.composer.classList.add("is-attaching")
  renderUploadFailures()
  const progress = attachProgress()
  try {
    let file = entry.prepared || entry.file
    progress.begin(entry.name)
    if (!isPreparedUpload(file)) {
      file = await prepareUpload(entry.file)
      entry.prepared = file
    }
    progress.begin(file.name || entry.name)
    const saved = await uploadAttachment(file, progress.feed)
    rememberAttachment(saved.path, saved.bytes)
    rememberAttachmentName(saved.path, saved.originalName, saved.displayName)
    const kind = saved.kind === "image" ? "image" : saved.kind === "video" ? "video" : "file"
    addAttachment({ path: saved.path, kind, bytes: saved.bytes, name: saved.originalName, displayName: saved.displayName })
    const at = uploadFailures.indexOf(entry)
    if (at >= 0) uploadFailures.splice(at, 1)
  } catch (error) {
    entry.error = error
    toast(t("composer.upload-failed-0", [uploadErrorMessage(error)]))
  } finally {
    progress.end()
    entry.busy = false
    attachBusy = false
    els.composer.classList.remove("is-attaching")
    renderUploadFailures()
  }
}

async function attachFiles(list) {
  const files = Array.from(list || []).filter((file) => file && typeof file === "object")
  if (files.length === 0) return
  attachBusy = true
  els.composer.classList.add("is-attaching")
  renderUploadFailures()
  const progress = attachProgress()
  try {
    for (const raw of files) {
      let file = raw
      const limit = uploadPrecheckBytes(file)
      if (Number(file.size) > limit) {
        rememberUploadFailure(raw, uploadTooLargeError(limit), null)
        toast(t("composer.0-exceeds-1-mb-and-was-not-uploaded", [file.name || t("composer.file"), Math.round(limit / (1024 * 1024))]))
        continue
      }
      progress.begin(file.name)
      try {
        if (!isPreparedUpload(file)) file = await prepareUpload(raw)
        progress.begin(file.name)
        const saved = await uploadAttachment(file, progress.feed)
        rememberAttachment(saved.path, saved.bytes)
        rememberAttachmentName(saved.path, saved.originalName, saved.displayName)
        const kind = saved.kind === "image" ? "image" : saved.kind === "video" ? "video" : "file"
        addAttachment({ path: saved.path, kind, bytes: saved.bytes, name: saved.originalName, displayName: saved.displayName })
      } catch (error) {
        rememberUploadFailure(raw, error, isPreparedUpload(file) ? file : null)
        toast(t("composer.upload-failed-0", [uploadErrorMessage(error)]))
      } finally {
        progress.end()
      }
    }
  } finally {
    attachBusy = false
    els.composer.classList.remove("is-attaching")
    renderUploadFailures()
  }
}

function pastedImages(data) {
  return collectTransferFiles(data)
}

function droppedImages(event) {
  return collectTransferFiles(event && event.dataTransfer)
}

let retrySend = { key: "", text: "" }

function newIdempotencyKey() {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `web-${random}`
}

function idempotencyKeyFor(text) {
  if (retrySend.text === text && retrySend.key !== "") return retrySend.key
  return newIdempotencyKey()
}

async function sendMessage() {
  const draft = els.input.value
  const quoteSnapshot = captureQuoteComposer()
  const trimmedText = () => {
    const text = composeMessage(draft).trim()
    return text
  }
  const exact = Boolean(pasteComposer && pasteComposer.hasBlocks())
  const text = exact ? composeMessageExact(draft) : trimmedText()
  if (!text.trim() || state.sending) return
  const key = idempotencyKeyFor(text)
  state.sending = true
  updateComposer()
  const queuedSend = Boolean(state.turn && state.turn.running)
  const optimistic = queuedSend || hasConfirmedUserMessage(key) ? null : insertOptimisticUser(text, key)
  let inFlight = []
  try {
    if (els.input.value === draft) {
      els.input.value = ""
      closeMentionAutocomplete()
      clearQuoteComposer()
      inFlight = takeAttachments()
      autosize()
      updateComposer()
    }
    const accepted = await api("/messages", { method: "POST", body: { text, idempotencyKey: key } })
    if (accepted && (accepted.running === true || (accepted.deduped === true && hasConfirmedUserMessage(key)))) dropOptimisticUser(optimistic)
    retrySend = { key: "", text: "" }
    state.turn = { running: true, startedAt: new Date(syncedNow()).toISOString() }
    state.optimisticUntil = Date.now() + 1500
    scheduleStickToBottom()
    syncRunPanel()
    updateComposer()
    updateHead()
    void refreshInbox()
    schedulePoll(0)
  } catch (error) {
    dropOptimisticUser(optimistic)
    retrySend = { key, text }
    els.input.value = draft
    if (pasteComposer) pasteComposer.syncValue(draft)
    restoreQuoteComposer(quoteSnapshot)
    putAttachments(inFlight)
    autosize()
    updateComposer()
    els.input.focus()
    if (typeof els.input.setSelectionRange === "function") els.input.setSelectionRange(draft.length, draft.length)
    toast(t("composer.failed-to-send-0", [messageOf(error)]))
    void refreshInbox()
  } finally {
    state.sending = false
    updateComposer()
  }
}

async function abortTurn() {
  const data = await api("/abort", { method: "POST", body: {} })
  return Boolean(data && data.aborted)
}

function jobStopPath(id) {
  return `/jobs/${encodeURIComponent(id)}/stop`
}

async function stopRunningJob(id) {
  if (!id) return false
  const data = await apiRoot(jobStopPath(id), { method: "POST", body: {} })
  if (data && data.stopped) toast(t("composer.stopped-agent-0", [id]))
  return Boolean(data && data.stopped)
}

async function stopWorker(id) {
  if (!id) return
  try {
    await stopRunningJob(id)
    schedulePoll(0)
  } catch (error) {
    toast(t("composer.failed-to-stop-0", [messageOf(error)]))
  }
}

async function stopWork() {
  if (state.aborting) return
  if (!(state.turn && state.turn.running)) {
    releaseStopHold()
    toast(t("composer.no-running-turn"))
    return
  }
  state.aborting = true
  updateComposer()
  syncRunPanel()
  try {
    const stoppedTurn = await abortTurn()
    if (!stoppedTurn) toast(t("composer.no-running-turn"))
    schedulePoll(0)
  } catch (error) {
    toast(t("composer.failed-to-stop-0", [messageOf(error)]))
    schedulePoll(POLL_RUNNING_MS)
  } finally {
    state.aborting = false
    updateComposer()
    syncRunPanel()
    releaseStopHold()
  }
}

function composerKey(event) {
  if (event.key === "Escape" && wideOpen()) {
    event.preventDefault()
    setWide(false)
    return
  }
  if (event.key !== "Enter" || isComposingEnter(event)) return
  if (wideOpen()) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
    event.preventDefault()
    void sendMessage()
    return
  }
  if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
  event.preventDefault()
  void sendMessage()
}

export { abortTurn, attachFiles, autosize, composerKey, droppedImages, inputMaxHeight, jobStopPath, pastedImages, restickWhileBoxMoves, sendMessage, setComposerFocus, stopRunningJob, stopWorker, stopWork, toggleWide, updateComposer }

export function wireComposer(deps) {
  ({ composerShape, renderQueue, insertOptimisticUser, dropOptimisticUser, refreshInbox, schedulePoll, scheduleStickToBottom, stickToLatest, syncRunPanel, updateHead } = deps)
  setAttachChange((count) => {
    els.composer.classList.toggle("is-attached", count > 0)
    autosize()
    if (pasteComposer) pasteComposer.flush()
  })
  setAttachNotify((message) => toast(message))
  setPasteFormatter((text) => (pasteComposer ? pasteComposer.resolveText(text) : text))
  pasteComposer = createComposerPaste({
    input: els.input,
    hooks: {
      captureQuotes: () => captureQuoteComposer(),
      restoreQuotes: (snapshot) => {
        if (Array.isArray(snapshot)) restoreQuoteComposer(snapshot)
        else syncQuoteComposerFromValue()
      },
      captureAttachments: () => attachmentList(),
      onTextReplaced: () => {
        syncQuoteComposerFromValue()
        autosize()
        updateComposer()
      },
      onRestored: () => {
        autosize()
        updateComposer()
      },
    },
  })
  pasteComposer.mount()
  mountQuoteComposer({
    input: els.input,
    mirror: typeof document === "undefined" ? null : document.getElementById("composer-mirror"),
    autosize,
    updateComposer,
    focus: () => els.input.focus(),
  })
  pasteComposer.restoreDraft()
  mountMentionAutocomplete({ input: els.input, state })
  wireQuoteMenu()
  wireRowQuote()
  wireComposerFocus()
}
