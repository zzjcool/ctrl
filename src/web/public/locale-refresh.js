import { onLocaleChange } from "./i18n.js"

let refreshHandler = null

export function connectLocaleRefresh(handler) {
  refreshHandler = typeof handler === "function" ? handler : null
}

onLocaleChange((locale) => {
  if (refreshHandler === null) return
  try {
    refreshHandler(locale)
  } catch {}
})
