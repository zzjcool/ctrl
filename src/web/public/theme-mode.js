const THEME_KEY = "ctrl-theme"
const THEME_MODES = ["auto", "light", "dark"]
const THEME_SETTING_KEY = "theme"
const PALETTE_KEY = "ctrl-palette"
const PALETTES = ["candy", "terracotta", "forest", "dusk"]
const PALETTE_SETTING_KEY = "palette"

function applyThemeMode(mode) {
  const next = THEME_MODES.includes(mode) ? mode : "auto"
  const root = document.documentElement
  if (next === "auto") root.removeAttribute("data-theme")
  else root.setAttribute("data-theme", next)
  root.setAttribute("data-theme-mode", next)
  try {
    if (next === "auto") window.localStorage.removeItem(THEME_KEY)
    else window.localStorage.setItem(THEME_KEY, next)
  } catch {}
  return next
}

function applyPalette(name) {
  const next = PALETTES.includes(name) ? name : "candy"
  const root = document.documentElement
  if (next === "candy") root.removeAttribute("data-palette")
  else root.setAttribute("data-palette", next)
  try {
    if (next === "candy") window.localStorage.removeItem(PALETTE_KEY)
    else window.localStorage.setItem(PALETTE_KEY, next)
  } catch {}
  return next
}

function applySettingsTheme(settings) {
  const setting = settings.find((entry) => entry.key === THEME_SETTING_KEY)
  if (setting !== undefined) applyThemeMode(setting.value)
  const chosen = settings.find((entry) => entry.key === PALETTE_SETTING_KEY)
  if (chosen !== undefined) applyPalette(chosen.value)
}

export { applyPalette, applySettingsTheme, applyThemeMode }
