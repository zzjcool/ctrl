export function errorText(value, t, messageOf) {
  if (!value) return ""
  if (typeof value === "string") return value
  if (typeof value === "object") {
    if (typeof value.key === "string") return t(value.key, value.params)
    if (value.error !== undefined) return messageOf(value.error)
  }
  return String(value)
}

export function resultText(result, t) {
  if (!result) return ""
  if (typeof result.key === "string") return t(result.key, result.params)
  return result.text || ""
}

export function syncLanguageButton(button, locale, label, busy) {
  if (!button) return
  const english = locale === "en-US"
  button.textContent = english ? "Language: English" : "语言：中文"
  button.setAttribute("aria-label", label)
  button.title = label
  button.disabled = busy === true
}

export function syncKeyToggle(input, toggle, t) {
  if (!input || !toggle) return
  const shown = input.type === "text"
  toggle.setAttribute("aria-pressed", shown ? "false" : "true")
  toggle.setAttribute("aria-label", shown ? t("onboarding.hide-api-key") : t("onboarding.show-api-key"))
  toggle.textContent = shown ? t("onboarding.hide") : t("onboarding.show")
}

export function syncProtocolOptions(doc, select, protocols) {
  if (!select || !doc) return
  const current = select.value || "openai-completions"
  const nodes = protocols.map((protocol) => {
    const option = doc.createElement("option")
    option.value = protocol.value
    option.textContent = protocol.label
    return option
  })
  select.replaceChildren(...nodes)
  select.value = protocols.some((protocol) => protocol.value === current) ? current : protocols[0].value
}

export function syncFirstMessageExample(area, first, state) {
  if (!area || !first) return
  if (state.exampleSeed !== "" && area.value === state.exampleSeed) area.value = first.textContent || ""
  state.exampleSeed = first.textContent || ""
}

export async function toggleOnboardingLanguage(options) {
  const { state, getLocale, applyLanguageSetting, waitPersisted, request, settingsApi, clearRequestCache, renderAll } = options
  if (state.languageBusy) return
  const previous = getLocale()
  const next = previous === "en-US" ? "zh-CN" : "en-US"
  state.languageBusy = true
  state.globalError = ""
  applyLanguageSetting(next)
  renderAll()
  try {
    await waitPersisted()
    await request(settingsApi, { method: "POST", body: { values: { language: next } } })
    clearRequestCache()
  } catch (error) {
    applyLanguageSetting(previous)
    state.globalError = { error }
  } finally {
    state.languageBusy = false
    renderAll()
  }
}
