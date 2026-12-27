import { t, hasTranslation } from "./i18n.js"

function languageViewOf(data) {
  const list = data && Array.isArray(data.settings) ? data.settings : []
  for (const item of list) {
    if (item && item.key === "language") return item
  }
  return null
}

function localizeSetting(setting) {
  if (!setting || typeof setting.key !== "string") return setting
  const label = `setting.${setting.key}.label`
  if (hasTranslation(label)) setting.label = t(label)
  const notes = `setting.${setting.key}.notes`
  if (hasTranslation(notes)) setting.notes = t(notes)
  if (typeof setting.unit === "string") {
    const unit = `setting.${setting.key}.unit`
    if (hasTranslation(unit)) setting.unit = t(unit)
  }
  return setting
}

function localizeSettings(settings) {
  if (!Array.isArray(settings)) return
  for (const setting of settings) localizeSetting(setting)
}

function settingsBoundsError(setting, value) {
  const lo = typeof setting.min === "number" ? setting.min : null
  const hi = typeof setting.max === "number" ? setting.max : null
  if ((lo !== null && value < lo) || (hi !== null && value > hi)) {
    if (lo !== null && hi !== null) return t("settings.must-be-between-0-and-1", [lo, hi])
    if (lo !== null) return t("settings.must-be-at-least-0", [lo])
    return t("settings.must-be-0", [hi])
  }
  return ""
}

function settingValuePatch(setting, raw) {
  if (setting.kind !== "int") return raw
  if (String(raw).trim() === "") return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return null
  return Math.trunc(parsed)
}

async function persistLanguage(options, current, onConfirmed) {
  const url = current.mode === "delete" ? `${options.settingsApi}?key=language` : options.settingsApi
  const init = current.mode === "delete" ? { method: "DELETE" } : { method: "POST", body: { values: { language: current.value } } }
  const data = await options.request(url, init)
  const view = languageViewOf(data)
  const fallback = current.mode === "delete" ? options.fallbackOf() : current.value
  onConfirmed(String(view ? view.value : fallback), Boolean(view ? view.overridden === true : current.mode !== "delete"))
  options.applyLanguageView(view, current.mode)
}

function createSettingsLanguage(options) {
  const { state, applyLanguageSetting, flash, setError, syncMeta, render } = options
  const clearTransient = options.clearAllTransient
  let confirmed = "auto"
  let confirmedOverridden = false
  let initialized = false
  let intent = null
  let running = false
  let sequence = 0

  function reconcile(settings, adopt) {
    const list = Array.isArray(settings) ? settings : []
    const setting = list.find((item) => item && item.key === "language")
    if (!setting) return
    const quiet = intent === null && !running
    if (!initialized || (adopt === true && quiet)) {
      confirmed = String(setting.value ?? options.fallbackOf())
      confirmedOverridden = setting.overridden === true
      initialized = true
    }
    setting.value = confirmed
    if (adopt !== true) setting.overridden = confirmedOverridden
  }

  function start(mode, value) {
    state.settingsDrafts.language = value
    clearTransient()
    intent = { mode, value, id: (sequence += 1) }
    applyLanguageSetting(value)
    syncMeta()
    render()
    if (!running) {
      running = true
      void drain()
    }
  }

  function fail(current, error) {
    const key = current.mode === "delete" ? "settings.failed-to-restore-please-try-again" : "settings.save-failed-please-try-again"
    delete state.settingsDrafts.language
    applyLanguageSetting(confirmed)
    const message = error && error.status === 400 ? options.messageOf(error) : t(key)
    setError("language", message)
    render()
  }

  async function drain() {
    try {
      while (intent !== null) {
        const current = intent
        try {
          await persistLanguage(options, current, (value, overridden) => { confirmed = value; confirmedOverridden = overridden })
        } catch (error) {
          if (intent !== current) continue
          fail(current, error)
          intent = null
          continue
        }
        if (intent !== current) continue
        delete state.settingsDrafts.language
        setError("language", "")
        render()
        flash("language", t(current.mode === "delete" ? "settings.restored-to-default" : "machines.saved"), current.mode === "delete" ? 1800 : 2400)
        intent = null
      }
    } finally {
      running = false
    }
  }

  return {
    choose: (value) => start("set", typeof value === "string" && value !== "" ? value : "auto"),
    reset: () => start("delete", options.fallbackOf()),
    reconcile,
  }
}

export { localizeSettings, createSettingsLanguage, settingsBoundsError, settingValuePatch }
