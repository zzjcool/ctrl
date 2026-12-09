import { api, apiRoot, messageOf, toast } from "./api.js"
import { MAX_INPUT_HEIGHT, POLL_RUNNING_MS } from "./constants.js"
import { attachmentMaxBytes, fileKind, rememberAttachment } from "./images.js"
import { state, els } from "./store.js"
import { createProgress, uploadAttachment } from "./upload.js"
import { setBusy } from "./web-utils.js"

let composerShape = { sync: () => {} }

let renderQueue = () => {}

let requeueMessage = () => {}

let enqueueMessage = () => {}

let insertOptimisticUser = () => null

let dropOptimisticUser = () => {}

let normalizeTurn = (turn) => turn

let schedulePoll = () => {}

let scheduleStickToBottom = () => {}

let syncRunPanel = () => {}

let updateHead = () => {}

let flushQueue = () => {}

function inputMaxHeight(input) {
  if (typeof getComputedStyle !== "function") return MAX_INPUT_HEIGHT
  const cap = Number.parseFloat(getComputedStyle(input).maxHeight)
  return Number.isFinite(cap) && cap > 0 ? cap : MAX_INPUT_HEIGHT
}

function autosize() {
  const input = els.input
  const resting = composerShape.snapshot()
  input.style.height = "auto"
  const cap = inputMaxHeight(input)
  const next = Math.min(input.scrollHeight || 0, cap)
  input.style.height = `${next}px`
  input.style.overflowY = (input.scrollHeight || 0) > cap ? "auto" : "hidden"
  composerShape.sync(resting)
}

function updateComposer() {
  const running = Boolean(state.turn && state.turn.running)
  const label = running ? "排队" : "发送"
  if (els.sendLabel) els.sendLabel.textContent = label
  else els.send.textContent = label
  setBusy(els.send, state.sending)
  els.send.title = running ? "排队，这一轮结束就发出" : "发送（Enter）"
  els.input.placeholder = running ? "说一句，排在这轮之后…" : "输入消息…"
  if (els.queueBar) renderQueue()
}

function insertSnippet(snippet) {
  const input = els.input
  const start = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length
  const end = typeof input.selectionEnd === "number" ? input.selectionEnd : start
  const head = input.value.slice(0, start)
  const tail = input.value.slice(end)
  const lead = head === "" || /[ \t\n]$/.test(head) ? "" : " "
  const trail = tail === "" || /^[ \t\n]/.test(tail) ? "" : " "
  input.value = `${head}${lead}${snippet}${trail}${tail}`
  const caret = head.length + lead.length + snippet.length
  if (typeof input.setSelectionRange === "function") input.setSelectionRange(caret, caret)
  autosize()
  input.focus()
}

function attachProgress() {
  return createProgress({ box: els.composerProgress, bar: els.composerProgressBar, text: els.composerProgressText })
}

async function attachFiles(list) {
  const files = Array.from(list || []).filter((file) => file && typeof file === "object")
  if (files.length === 0) return
  els.composer.classList.add("is-attaching")
  const progress = attachProgress()
  for (const file of files) {
    const limit = attachmentMaxBytes(fileKind(file))
    if (Number(file.size) > limit) {
      toast(`${file.name || "文件"} 超过 ${Math.round(limit / (1024 * 1024))} MB，没有上传`)
      continue
    }
    progress.begin(file.name)
    try {
      const saved = await uploadAttachment(file, progress.feed)
      rememberAttachment(saved.path, saved.bytes)
      insertSnippet(saved.kind === "image" ? `[image:${saved.path}]` : `[file:${saved.path}]`)
    } catch (error) {
      toast(`上传失败：${messageOf(error)}`)
    } finally {
      progress.end()
    }
  }
  els.composer.classList.remove("is-attaching")
}

function pastedImages(data) {
  const files = []
  if (!data) return files
  if (data.files && data.files.length) {
    for (const file of data.files) files.push(file)
    return files
  }
  if (data.items) {
    for (const item of data.items) {
      if (item && item.kind === "file") {
        const file = item.getAsFile ? item.getAsFile() : null
        if (file) files.push(file)
      }
    }
  }
  return files
}

function droppedImages(event) {
  const data = event.dataTransfer
  const files = []
  if (!data || !data.files) return files
  for (const file of data.files) {
    if (file) files.push(file)
  }
  return files
}

async function sendMessage(queued) {
  const fromInput = typeof queued !== "string"
  const text = fromInput ? els.input.value.trim() : queued.trim()
  if (!text || state.sending) return
  if (state.turn && state.turn.running) {
    if (!fromInput) {
      requeueMessage(text)
      return
    }
    enqueueMessage(text)
    els.input.value = ""
    autosize()
    updateComposer()
    return
  }
  state.sending = true
  updateComposer()
  state.stickToBottom = true
  const optimistic = insertOptimisticUser(text)
  try {
    if (fromInput && els.input.value.trim() === text) {
      els.input.value = ""
      autosize()
      updateComposer()
    }
    await api("/messages", { method: "POST", body: { text } })
    state.turn = { running: true, startedAt: new Date().toISOString() }
    state.optimisticUntil = Date.now() + 1500
    state.stickToBottom = true
    scheduleStickToBottom()
    syncRunPanel()
    updateComposer()
    updateHead()
    schedulePoll(0)
  } catch (error) {
    dropOptimisticUser(optimistic)
    if (error && error.status === 409) {
      enqueueMessage(text)
      toast("发送没成功：上一轮还在跑，已排进队列，这轮结束就自动发出")
      if (fromInput && els.input.value.trim() === text) {
        els.input.value = ""
        autosize()
      }
      state.turn = normalizeTurn({ ...(state.turn || {}), running: true })
      state.optimisticUntil = Date.now() + 1500
      syncRunPanel()
      updateComposer()
      schedulePoll(POLL_RUNNING_MS)
    } else {
      els.input.value = text
      autosize()
      updateComposer()
      els.input.focus()
      els.input.setSelectionRange(text.length, text.length)
      toast(`发送失败：${messageOf(error)}`)
    }
  } finally {
    state.sending = false
    updateComposer()
    flushQueue()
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
  if (data && data.stopped) toast(`已停掉 worker ${id}`)
  return Boolean(data && data.stopped)
}

async function stopWorker(id) {
  if (!id) return
  try {
    await stopRunningJob(id)
    schedulePoll(0)
  } catch (error) {
    toast(`停止失败：${messageOf(error)}`)
  }
}

async function stopWork() {
  if (state.aborting) return
  if (!(state.turn && state.turn.running)) {
    toast("现在没有正在跑的一轮")
    return
  }
  state.aborting = true
  updateComposer()
  try {
    const stoppedTurn = await abortTurn()
    if (!stoppedTurn) toast("现在没有正在跑的一轮")
    schedulePoll(0)
  } catch (error) {
    toast(`停止失败：${messageOf(error)}`)
    schedulePoll(POLL_RUNNING_MS)
  } finally {
    state.aborting = false
    updateComposer()
  }
}

function composerKey(event) {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
  if (event.metaKey || event.ctrlKey || event.altKey) return
  event.preventDefault()
  void sendMessage()
}

export { abortTurn, attachFiles, attachProgress, autosize, composerKey, droppedImages, inputMaxHeight, insertSnippet, jobStopPath, pastedImages, sendMessage, stopRunningJob, stopWorker, stopWork, updateComposer }

export function wireComposer(deps) {
  ({ composerShape, renderQueue, requeueMessage, enqueueMessage, insertOptimisticUser, dropOptimisticUser, normalizeTurn, schedulePoll, scheduleStickToBottom, syncRunPanel, updateHead, flushQueue } = deps)
}
