import { els } from "./store.js"
import { setWorkVisibilityHook } from "./work.js"
import { clampPendingUnread, noteProgrammaticScroll } from "./reading-apply.js"
import { refreshReadingUnreadCount } from "./reading-progress.js"

function bindWindowEvents(win, deps) {
  win.__ctrlReadingProgrammatic = noteProgrammaticScroll
  win.__ctrlReadingClampUnread = () => {
    clampPendingUnread()
    refreshReadingUnreadCount()
  }
  win.addEventListener("online", deps.onOnline)
  win.addEventListener("pagehide", deps.onPageHide)
  win.addEventListener("popstate", () => {
    if (typeof location !== "undefined" && (location.hash === "" || location.hash === "#/")) deps.onRestore()
  })
  win.addEventListener("hashchange", () => {
    if (typeof location !== "undefined" && (location.hash === "" || location.hash === "#/")) deps.onRestore()
  })
  win.addEventListener("beforeunload", deps.onBeforeUnload)
  win.addEventListener("storage", deps.onStorage)
}

function bindDocumentEvents(doc, deps) {
  doc.addEventListener("keydown", deps.onKey)
  doc.addEventListener("click", deps.onJump)
  doc.addEventListener("selectionchange", deps.onSelectionChange)
  doc.addEventListener("focusin", deps.onFocusIn)
  doc.addEventListener("focusout", deps.onResume)
  doc.addEventListener("pointerup", deps.onPointerUp)
  doc.addEventListener("pointercancel", deps.onPointerCancel)
  doc.addEventListener("click", deps.onResume)
  doc.addEventListener("keydown", deps.onResume)
  doc.addEventListener("visibilitychange", deps.onVisibilityChange)
}

function bindTimelineEvents(timeline, deps) {
  timeline.addEventListener("scroll", deps.onScroll, { passive: true })
  timeline.addEventListener("wheel", deps.onInput, { passive: true })
  timeline.addEventListener("touchmove", deps.onInput, { passive: true })
  timeline.addEventListener("pointerdown", deps.onTimelinePointer, { passive: true })
}

export function bindReadingPosition(deps) {
  if (typeof window !== "undefined") bindWindowEvents(window, deps)
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") bindDocumentEvents(document, deps)
  setWorkVisibilityHook((page) => {
    if (page === "") deps.onRestore()
  })
  if (els.timeline && typeof els.timeline.addEventListener === "function") bindTimelineEvents(els.timeline, deps)
}
