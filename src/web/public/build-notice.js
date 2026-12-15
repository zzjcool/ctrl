import { VERSION_API } from "./constants.js"
import { els } from "./store.js"

export { VERSION_API }

export function buildChanged(loaded, current) {
  const before = typeof loaded === "string" ? loaded.trim() : ""
  const after = typeof current === "string" ? current.trim() : ""
  return before !== "" && after !== "" && before !== after
}

export function metaBuild(doc) {
  if (!doc || typeof doc.querySelector !== "function") return ""
  const meta = doc.querySelector('meta[name="ctrl-build"]')
  if (!meta) return ""
  const content = typeof meta.getAttribute === "function" ? meta.getAttribute("content") : meta.content
  return typeof content === "string" ? content.trim() : ""
}

export function createBuildNotice(options) {
  const banner = options.banner ?? null
  const refresh = options.refresh ?? null
  const later = options.later ?? null
  const reload = typeof options.reload === "function" ? options.reload : () => window.location.reload()
  let loaded = typeof options.loaded === "string" ? options.loaded.trim() : ""
  let dismissed = ""
  let current = ""
  let visible = false

  function paint() {
    if (banner) banner.hidden = !visible
  }

  function apply(payload) {
    const build = payload && typeof payload.build === "string" ? payload.build.trim() : ""
    if (build === "") return false
    current = build
    if (loaded === "") {
      loaded = build
      return false
    }
    const next = buildChanged(loaded, build) && build !== dismissed
    if (next === visible) return visible
    visible = next
    paint()
    return visible
  }

  function reloadPage() {
    reload()
  }

  function dismiss() {
    if (current !== "") dismissed = current
    if (!visible) return
    visible = false
    paint()
  }

  if (refresh && typeof refresh.addEventListener === "function") refresh.addEventListener("click", reloadPage)
  if (later && typeof later.addEventListener === "function") later.addEventListener("click", dismiss)

  return { apply, dismiss, reload: reloadPage, visible: () => visible, loaded: () => loaded }
}

const notice = createBuildNotice({
  banner: els.buildBanner,
  refresh: els.buildRefresh,
  later: els.buildLater,
  loaded: metaBuild(typeof document === "undefined" ? null : document),
})

export function applyVersion(payload) {
  return notice.apply(payload)
}
