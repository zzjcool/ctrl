import { t, onLocaleChange, applyLanguageSetting, getLocale } from "./i18n.js"
import { apiRoot, request, messageOf, clearRequestCache } from "./api.js"
import { SETTINGS_API, ONBOARDING_API, PROVIDERS_API, AGENT_MESSAGES_API } from "./constants.js"
import { applyThemeMode } from "./theme-mode.js"
import { createOverlay } from "./overlay.js"
import { setBusy } from "./web-utils.js"
import { PROTOCOLS, providerDisplayName } from "./provider-util.js"
import { errorText as localeErrorText, resultText as localeResultText, syncKeyToggle, syncLanguageButton, syncProtocolOptions, syncFirstMessageExample, toggleOnboardingLanguage } from "./onboarding-locale.js"
const STEPS = ["welcome", "provider", "preferences", "first-message"]
const STEP_TITLES = { get welcome() { return t("onboarding.welcome-to-ctrl") }, get provider() { return t("onboarding.connect-a-model") }, get preferences() { return t("onboarding.preferences") }, get "first-message"() { return t("onboarding.send-your-first-message") }, get done() { return t("onboarding.first-message-sent") } }
const THEMES = ["auto", "light", "dark"]; const DEFAULT_BASE_URL = "https://api.openai.com/v1"
const SECRET_INPUT_TYPE = "password"
const state = {
  snapshot: {}, step: "welcome", providers: [], defaultProvider: "",
  providerSummaryLoaded: false, providerSummaryLoading: false, providerExpanded: false,
  providerBusy: false, providerSaved: false, testBusy: false, discoverBusy: false,
  testResult: null, discoverResult: null, providerError: "", providerSaveStatus: "",
  providerInputSeq: 0, theme: "auto", preferencesBusy: false, preferencesError: "",
  preferencesStatus: "", messageSent: false, sendBusy: false, completeBusy: false,
  completeFailed: false, messageError: "", messageStatus: "", messageKey: "",
  messageKeyText: "", messageInitialized: false, globalError: "", globalStatus: "",
  skipBusy: false, enterBusy: false, reopenBusy: false, languageBusy: false, exampleSeed: "",
}
let overlayHandle = null
let writeQueue = Promise.resolve()
let started = false
function byId(id) {
  return typeof document !== "undefined" && typeof document.getElementById === "function" ? document.getElementById(id) : null
}
function setText(id, text) { const node = byId(id); if (node) node.textContent = text === undefined || text === null ? "" : String(text) }; function setHidden(id, hidden) { const node = byId(id); if (node) node.hidden = hidden === true }
function setTextBlock(id, text) { const node = byId(id); if (!node) return; node.textContent = text; node.hidden = text === "" }
function setDisabled(id, disabled) { const node = byId(id); if (node) node.disabled = disabled === true }
const errorText = (value) => localeErrorText(value, t, messageOf)
const resultText = (result) => localeResultText(result, t)
function renderLanguageToggle() { syncLanguageButton(byId("onboarding-language"), getLocale(), t("onboarding.switch-language"), state.languageBusy === true) }
function renderKeyToggle() { syncKeyToggle(byId("onboarding-apikey"), byId("onboarding-key-toggle"), t) }
function renderProtocolOptions() { syncProtocolOptions(document, byId("onboarding-protocol"), PROTOCOLS) }
function overlay() {
  if (overlayHandle !== null) return overlayHandle
  overlayHandle = createOverlay({ surface: () => byId("onboarding"), scrim: () => byId("onboarding-scrim"), escape: false, initialFocus: () => byId("onboarding-title") })
  return overlayHandle
}
function mergeSnapshot(data) {
  if (data && typeof data === "object") state.snapshot = { ...state.snapshot, ...data }
  return state.snapshot
}
function configured() { return state.snapshot !== null && typeof state.snapshot === "object" && state.snapshot.providerConfigured === true }
function normalizeStep(value) { return STEPS.includes(value) ? value : "welcome" }
function putOnboarding(patch) {
  const run = writeQueue.catch(() => {}).then(async () => {
    const data = await apiRoot(ONBOARDING_API, { method: "PUT", body: patch })
    clearRequestCache()
    mergeSnapshot(data)
    return data
  })
  writeQueue = run.catch(() => {})
  return run
}
function showBanner() { setHidden("onboarding-banner", false) }; function hideBanner() { setHidden("onboarding-banner", true) }
function syncBanner() { const skipped = state.snapshot && (state.snapshot.status === "skipped" || state.snapshot.providerSkipped === true); if (!configured() && skipped) showBanner(); else hideBanner() }
function handleBanner() { hideBanner(); if (typeof location !== "undefined") location.hash = "#/settings" }
function clearApiKeyField() { const input = byId("onboarding-apikey"); if (input) { input.value = ""; input.type = SECRET_INPUT_TYPE } renderKeyToggle() }
function currentTheme() {
  const root = typeof document === "undefined" ? null : document.documentElement
  const mode = root && typeof root.getAttribute === "function" ? root.getAttribute("data-theme-mode") : ""
  return THEMES.includes(mode) ? mode : "auto"
}
function resetForOpen() {
  Object.assign(state, {
    providerExpanded: false, providerBusy: false, providerSaved: false,
    testBusy: false, discoverBusy: false, testResult: null, discoverResult: null,
    providerError: "", providerSaveStatus: "", providerSummaryLoaded: false,
    preferencesBusy: false, preferencesError: "", preferencesStatus: "",
    theme: currentTheme(), messageSent: false, sendBusy: false, completeBusy: false,
    completeFailed: false, messageError: "", messageStatus: "", messageKey: "",
    messageKeyText: "", messageInitialized: false, globalError: "", globalStatus: "",
    skipBusy: false, enterBusy: false, languageBusy: false, exampleSeed: "",
  })
  state.providerInputSeq += 1
  for (const id of ["onboarding-message", "onboarding-model"]) { const node = byId(id); if (node) node.value = "" }
  const datalist = byId("onboarding-model-list")
  if (datalist) datalist.replaceChildren()
  const baseUrl = byId("onboarding-baseurl")
  if (baseUrl) baseUrl.value = DEFAULT_BASE_URL
  const protocol = byId("onboarding-protocol")
  if (protocol) protocol.value = "openai-completions"
  clearApiKeyField()
}
function closeOnboarding(options) {
  overlay().close()
  state.skipBusy = false
  state.enterBusy = false
  state.globalError = ""
  state.globalStatus = ""
  clearApiKeyField()
  if (options && options.showBanner === true) showBanner()
  else syncBanner()
}
function renderGlobalFeedback() { setTextBlock("onboarding-global-error", errorText(state.globalError)); setTextBlock("onboarding-global-status", state.globalStatus) }
function renderTitleAndSteps() {
  setText("onboarding-title", STEP_TITLES[state.step] || STEP_TITLES.welcome)
  const currentIndex = STEPS.indexOf(state.step)
  for (const item of document.querySelectorAll("[data-onboarding-step]")) {
    const name = item.getAttribute("data-onboarding-step")
    const index = STEPS.indexOf(name)
    const current = currentIndex >= 0 && name === state.step
    const complete = state.step === "done" || (currentIndex >= 0 && index >= 0 && index < currentIndex)
    item.classList.toggle("is-current", current)
    item.classList.toggle("is-complete", complete && !current)
    if (current) item.setAttribute("aria-current", "step")
    else item.removeAttribute("aria-current")
  }
  const skip = byId("onboarding-skip")
  if (!skip) return
  skip.hidden = state.step === "done"
  setBusy(skip, state.skipBusy)
}
function renderViews() { for (const view of document.querySelectorAll("[data-onboarding-view]")) view.hidden = view.getAttribute("data-onboarding-view") !== state.step }
function renderSnapshotTexts() {
  const snap = state.snapshot || {}
  const container = snap.container === true
  setText("onboarding-data-dir", snap.dataDir || "—")
  setText("onboarding-workspace", snap.workspace || "—")
  const note = byId("onboarding-data-note")
  if (note) {
    note.textContent = container
      ? t("onboarding.container-deployments-store-all-data-in-a-si")
      : t("onboarding.all-chats-memory-and-configuration-are-store")
  }
  const containerHint = byId("onboarding-container-hint")
  if (containerHint) { containerHint.textContent = t("onboarding.single-volume-mount-v-ctrl-data-data-back-up"); containerHint.hidden = !container }
  const localHint = byId("onboarding-local-hint")
  if (localHint) { localHint.textContent = t("onboarding.when-backing-up-copy-the-entire-data-directo", [snap.dataDir || t("onboarding.data-directory")]); localHint.hidden = container }
}
function defaultProviderView() {
  const list = state.providers
  return (
    list.find((item) => item && item.isDefault === true) ||
    list.find((item) => item && item.id === state.defaultProvider) ||
    list.find((item) => item && item.enabled !== false) ||
    list[0] ||
    null
  )
}
function providerSummaryText(provider) {
  if (!provider || typeof provider !== "object") return { name: "—", baseUrl: "—", key: "—" }
  const rawKey = provider.apiKey && typeof provider.apiKey === "object" ? provider.apiKey : {}
  const masked = typeof rawKey.masked === "string" ? rawKey.masked : ""
  return {
    name: providerDisplayName(provider) || t("onboarding.default-endpoint"),
    baseUrl: provider.baseUrl || "—",
    key: masked || (rawKey.configured === true ? t("providers.configured") : t("providers.not-configured")),
  }
}
function renderProviderError() { setTextBlock("onboarding-provider-error", errorText(state.providerError)) }
function renderProviderSummary() {
  setTextBlock("onboarding-summary-note", state.providerSummaryLoading ? t("onboarding.loading-current-endpoint") : "")
  const provider = defaultProviderView()
  if (provider) {
    const summary = providerSummaryText(provider)
    setText("onboarding-summary-name", summary.name)
    setText("onboarding-summary-baseurl", summary.baseUrl)
    setText("onboarding-summary-key", summary.key)
  }
  setBusy(byId("onboarding-provider-continue"), state.providerBusy); setDisabled("onboarding-provider-back", state.providerBusy); setDisabled("onboarding-provider-new", state.providerBusy)
}
function renderFeedback(id, result) {
  const node = byId(id)
  if (!node) return
  node.textContent = resultText(result)
  node.hidden = !result
  node.classList.toggle("is-ok", Boolean(result && result.kind === "ok"))
}
function renderProviderForm() {
  setBusy(byId("onboarding-test"), state.testBusy); setBusy(byId("onboarding-discover"), state.discoverBusy)
  setBusy(byId("onboarding-provider-save"), state.providerBusy)
  setDisabled("onboarding-provider-later", state.providerBusy); setDisabled("onboarding-provider-form-back", state.providerBusy)
  renderFeedback("onboarding-test-result", state.testResult); renderFeedback("onboarding-discover-result", state.discoverResult)
  setTextBlock("onboarding-provider-save-status", state.providerSaveStatus)
  renderKeyToggle()
}
function renderProvider() {
  const showSummary = configured() && !state.providerExpanded
  setHidden("onboarding-provider-summary", !showSummary)
  setHidden("onboarding-provider-form", showSummary)
  renderProviderError()
  renderProviderSummary()
  renderProviderForm()
  if (showSummary && !state.providerSummaryLoaded && !state.providerSummaryLoading) void loadProviderSummary()
}
function renderPreferences() {
  const snap = state.snapshot || {}
  const skipped = snap.providerSkipped === true
  setHidden("onboarding-provider-skip-note", !skipped)
  if (skipped) setText("onboarding-provider-skip-note", configured() ? t("onboarding.you-skipped-adding-an-endpoint-and-will-cont") : t("onboarding.you-chose-to-configure-models-later-you-can"))
  setText("onboarding-workspace", snap.workspace || "—")
  for (const button of document.querySelectorAll("[data-theme-choice]")) {
    button.setAttribute("aria-pressed", button.getAttribute("data-theme-choice") === state.theme ? "true" : "false")
    button.disabled = state.preferencesBusy
  }
  setTextBlock("onboarding-preferences-error", errorText(state.preferencesError)); setTextBlock("onboarding-preferences-status", state.preferencesStatus)
  setBusy(byId("onboarding-preferences-continue"), state.preferencesBusy); setDisabled("onboarding-preferences-back", state.preferencesBusy)
}
function renderFirstMessage() {
  const configuredNow = configured()
  setHidden("onboarding-first-unconfigured", configuredNow); setHidden("onboarding-first-configured", !configuredNow)
  setTextBlock("onboarding-message-error", errorText(state.messageError)); setTextBlock("onboarding-message-status", state.messageStatus)
  const send = byId("onboarding-send")
  if (send) { setBusy(send, state.sendBusy || state.completeBusy); send.disabled = state.sendBusy || state.completeBusy || state.messageSent }
  const retry = byId("onboarding-retry-save")
  if (retry) { retry.hidden = !(state.messageSent && state.completeFailed); setBusy(retry, state.completeBusy) }
  setDisabled("onboarding-first-back", state.sendBusy || state.completeBusy); setDisabled("onboarding-first-configure", state.enterBusy)
  const enter = byId("onboarding-first-enter")
  if (enter) { enter.disabled = state.enterBusy; setBusy(enter, state.enterBusy) }
  for (const example of document.querySelectorAll(".onboarding-example")) example.disabled = state.sendBusy || state.completeBusy
}
function exampleButtons() {
  const host = byId("onboarding-examples")
  return host ? Array.from(host.querySelectorAll("button")) : []
}
function ensureStepDefaults(step) {
  if (step === "preferences") state.theme = currentTheme()
  if (step === "first-message" && !state.messageInitialized) {
    const area = byId("onboarding-message")
    const first = exampleButtons()[0]
    if (area && area.value.trim() === "" && first) area.value = first.textContent || ""
    state.exampleSeed = area && first ? area.value : ""
    state.messageInitialized = true
  }
}
function renderAll() {
  renderTitleAndSteps()
  renderGlobalFeedback()
  renderSnapshotTexts()
  renderLanguageToggle()
  renderProtocolOptions()
  renderKeyToggle()
  renderViews()
  if (state.step === "provider") renderProvider()
  if (state.step === "preferences") renderPreferences()
  if (state.step === "first-message") {
    syncFirstMessageExample(byId("onboarding-message"), exampleButtons()[0], state)
    renderFirstMessage()
  }
}
function focusTitle() {
  const title = byId("onboarding-title")
  if (title && typeof title.focus === "function") title.focus()
}
function enterStep(step, options) {
  state.step = normalizeStep(step)
  ensureStepDefaults(state.step)
  renderAll()
  if (!options || options.focus !== false) focusTitle()
}
function goStep(next) {
  state.globalError = ""
  state.globalStatus = ""
  enterStep(next)
  void putOnboarding({ step: state.step }).catch(() => {})
}
async function loadProviderSummary() {
  if (state.providerSummaryLoaded || state.providerSummaryLoading) return
  state.providerSummaryLoading = true
  renderProviderSummary()
  try {
    const data = await apiRoot(PROVIDERS_API)
    state.providers = data && Array.isArray(data.providers) ? data.providers : []
    state.defaultProvider = data && typeof data.defaultProvider === "string" ? data.defaultProvider : ""
    state.providerSummaryLoaded = true
    state.providerError = ""
  } catch (error) {
    state.providerError = { error }
  } finally {
    state.providerSummaryLoading = false
    renderProviderSummary()
    renderProviderError()
  }
}
function readProviderForm() {
  const protocol = byId("onboarding-protocol")
  const baseUrl = byId("onboarding-baseurl")
  const apiKey = byId("onboarding-apikey")
  const model = byId("onboarding-model")
  return {
    protocol: protocol ? protocol.value : "openai-completions",
    baseUrl: baseUrl ? baseUrl.value.trim() : "",
    apiKey: apiKey ? apiKey.value.trim() : "",
    model: model ? model.value.trim() : "",
  }
}
function validHttpUrl(value) {
  try {
    const parsed = new URL(value)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}
function validateConnectionFields(fields) {
  if (fields.baseUrl === "") return { key: "onboarding.enter-a-base-url" }
  if (!validHttpUrl(fields.baseUrl)) return { key: "onboarding.base-url-must-be-an-http-or-https-address" }
  if (fields.apiKey === "") return { key: "onboarding.enter-an-api-key" }
  return null
}
function validateSaveFields(fields) {
  const connection = validateConnectionFields(fields)
  if (connection !== null) return connection
  if (fields.model === "") return { key: "onboarding.enter-a-model-id" }
  return null
}
function handleProviderFieldInput(event) {
  state.providerInputSeq += 1
  state.providerError = ""
  state.testResult = null
  state.discoverResult = null
  if (state.providerSaved) {
    state.providerSaved = false
    clearApiKeyField()
  }
  if (event && event.target && event.target.id !== "onboarding-model") {
    const datalist = byId("onboarding-model-list")
    if (datalist) datalist.replaceChildren()
  }
  renderProviderError()
  renderProviderForm()
}
function handleToggleKey() {
  const input = byId("onboarding-apikey")
  if (!input) return
  const shown = input.type === "text"
  input.type = shown ? SECRET_INPUT_TYPE : "text"
  renderKeyToggle()
}
function fillModelOptions(models) {
  const list = byId("onboarding-model-list")
  if (!list) return
  const nodes = []
  for (const item of models) {
    const rawId = typeof item === "string" ? item : item && typeof item.id === "string" ? item.id : ""
    const id = rawId.trim()
    if (id === "") continue
    const option = document.createElement("option")
    option.value = id
    const name = item && typeof item === "object" && typeof item.name === "string" ? item.name.trim() : ""
    if (name !== "" && name !== id) option.label = name
    nodes.push(option)
  }
  list.replaceChildren(...nodes)
}
async function handleDiscoverModels() {
  if (state.discoverBusy || state.providerBusy) return
  const fields = readProviderForm()
  const issue = validateConnectionFields(fields)
  state.providerError = issue
  state.discoverResult = issue === null ? { kind: "busy", key: "onboarding.fetching-model-list" } : null
  state.testResult = null
  if (issue !== null) { renderProviderError(); renderProviderForm(); return }
  state.discoverBusy = true
  const seq = state.providerInputSeq
  renderProviderError(); renderProviderForm()
  try {
    const body = { protocol: fields.protocol, baseUrl: fields.baseUrl, apiKey: fields.apiKey }
    const result = await apiRoot(`${PROVIDERS_API}/discover-models`, { method: "POST", body })
    if (seq !== state.providerInputSeq) return
    const models = result && Array.isArray(result.models) ? result.models : []
    fillModelOptions(models)
    const count = result && Number.isFinite(Number(result.modelCount)) ? Number(result.modelCount) : models.length
    const first = models[0]
    const firstId = first && typeof first === "object" ? first.id : first
    const modelInput = byId("onboarding-model")
    if (modelInput && modelInput.value.trim() === "" && typeof firstId === "string" && firstId.trim() !== "") modelInput.value = firstId.trim()
    state.discoverResult = { kind: "ok", key: "onboarding.found-0-models", params: [count] }
  } catch (error) {
    if (seq !== state.providerInputSeq) return
    state.discoverResult = null
    state.providerError = { error }
  } finally { state.discoverBusy = false; renderProviderError(); renderProviderForm() }
}
async function handleTestConnection() {
  if (state.testBusy || state.providerBusy) return
  const fields = readProviderForm()
  const issue = validateConnectionFields(fields)
  state.providerError = issue
  state.testResult = issue === null ? { kind: "busy", key: "machines.testing-connection" } : null
  state.discoverResult = null
  if (issue !== null) { renderProviderError(); renderProviderForm(); return }
  state.testBusy = true
  const seq = state.providerInputSeq
  renderProviderError(); renderProviderForm()
  try {
    const body = { protocol: fields.protocol, baseUrl: fields.baseUrl, apiKey: fields.apiKey }
    const result = await apiRoot(`${PROVIDERS_API}/test`, { method: "POST", body })
    if (seq !== state.providerInputSeq) return
    const latency = result && Number.isFinite(Number(result.latencyMs)) ? Number(result.latencyMs) : 0
    const count = result && Number.isFinite(Number(result.modelCount)) ? Number(result.modelCount) : 0
    state.testResult = { kind: "ok", key: "providers.connected-0-ms-1-models", params: [latency, count] }
  } catch (error) {
    if (seq !== state.providerInputSeq) return
    state.testResult = null
    state.providerError = { error }
  } finally { state.testBusy = false; renderProviderError(); renderProviderForm() }
}
function providerNameFrom(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname
    if (host !== "") return host.slice(0, 80)
  } catch {}
  return t("onboarding.default-endpoint")
}
async function handleProviderSave() {
  if (state.providerBusy) return
  const fields = readProviderForm()
  if (!state.providerSaved) {
    const issue = validateSaveFields(fields)
    state.providerError = issue
    if (issue !== null) { renderProviderError(); renderProviderForm(); return }
  }
  state.providerError = ""
  state.providerBusy = true
  state.providerSaveStatus = state.providerSaved ? t("onboarding.saving-onboarding-progress") : t("onboarding.saving-endpoint")
  renderProviderError(); renderProviderForm()
  try {
    if (!state.providerSaved) {
      const model = fields.model
      const body = {
        name: providerNameFrom(fields.baseUrl), protocol: fields.protocol, baseUrl: fields.baseUrl,
        apiKey: fields.apiKey, headers: {}, models: [model], defaultModel: model, enabled: true, default: true,
      }
      await apiRoot(PROVIDERS_API, { method: "POST", body })
      clearRequestCache()
      state.providerSaved = true
      clearApiKeyField()
      state.providerSummaryLoaded = false
      mergeSnapshot({ providerConfigured: true })
    }
    await putOnboarding({ step: "preferences", providerSkipped: false })
    mergeSnapshot({ providerConfigured: true, providerSkipped: false })
    state.providerExpanded = false
    state.providerSaved = false
    state.providerSaveStatus = ""
    state.preferencesError = ""
    state.preferencesStatus = ""
    enterStep("preferences")
  } catch (error) {
    state.providerError = { error }
    state.providerSaveStatus = ""
  } finally { state.providerBusy = false; renderProviderError(); renderProviderForm() }
}
async function handleProviderLater() {
  if (state.providerBusy) return
  state.providerError = ""
  state.providerBusy = true
  renderProviderError()
  renderProviderForm()
  try {
    await putOnboarding({ step: "preferences", providerSkipped: true })
    mergeSnapshot({ providerSkipped: true })
    state.providerExpanded = false
    state.providerSaved = false
    state.preferencesError = ""
    state.preferencesStatus = ""
    enterStep("preferences")
  } catch (error) {
    state.providerError = { error }
  } finally { state.providerBusy = false; renderProviderError(); renderProviderForm() }
}
async function handleProviderContinue() {
  if (state.providerBusy) return
  state.providerError = ""
  state.providerBusy = true
  renderProviderError()
  renderProviderSummary()
  try {
    await putOnboarding({ step: "preferences", providerSkipped: false })
    mergeSnapshot({ providerSkipped: false })
    state.providerExpanded = false
    state.preferencesError = ""
    state.preferencesStatus = ""
    enterStep("preferences")
  } catch (error) {
    state.providerError = { error }
  } finally { state.providerBusy = false; renderProviderError(); renderProviderSummary() }
}
function handleProviderNew() {
  if (state.providerBusy) return
  state.providerError = ""
  state.providerExpanded = true
  renderProvider()
  const protocol = byId("onboarding-protocol")
  if (protocol && typeof protocol.focus === "function") protocol.focus()
}
function handleProviderBack() {
  if (state.providerBusy) return
  state.providerExpanded = false
  state.providerError = ""
  state.testResult = null
  state.discoverResult = null
  goStep("welcome")
}
function handleThemeChoice(mode) {
  if (!THEMES.includes(mode) || state.preferencesBusy) return
  state.theme = mode
  applyThemeMode(mode)
  renderPreferences()
}
async function handlePreferencesContinue() {
  if (state.preferencesBusy) return
  state.preferencesError = ""
  state.preferencesStatus = t("onboarding.saving-preferences")
  state.preferencesBusy = true
  renderPreferences()
  try {
    await request(SETTINGS_API, { method: "POST", body: { values: { theme: state.theme } } })
    clearRequestCache()
    await putOnboarding({ step: "first-message" })
    mergeSnapshot({ step: "first-message" })
    state.preferencesStatus = ""
    state.preferencesError = ""
    enterStep("first-message")
  } catch (error) {
    state.preferencesError = { error }
    state.preferencesStatus = ""
  } finally {
    state.preferencesBusy = false
    renderPreferences()
  }
}
function handlePreferencesBack() {
  if (state.preferencesBusy) return
  state.preferencesError = ""
  state.preferencesStatus = ""
  state.providerExpanded = false
  goStep("provider")
}
function handleExampleClick(event) {
  const target = event && event.currentTarget ? event.currentTarget : null
  const area = byId("onboarding-message")
  if (!target || !area) return
  area.value = target.textContent || ""
  state.exampleSeed = area.value
  if (typeof area.focus === "function") area.focus()
  if (state.messageError !== "") state.messageError = ""
  renderFirstMessage()
}
function handleMessageInput() {
  if (state.messageError === "") return
  state.messageError = ""
  renderFirstMessage()
}
async function saveCompletion() {
  if (state.completeBusy) return
  state.completeBusy = true
  state.completeFailed = false
  state.messageError = ""
  state.messageStatus = t("onboarding.saving-onboarding-status")
  renderFirstMessage()
  try {
    await putOnboarding({ status: "completed", step: "first-message", providerSkipped: false })
    mergeSnapshot({ status: "completed", step: "first-message", providerSkipped: false })
    state.messageStatus = ""
    state.messageError = ""
    state.completeFailed = false
    state.completeBusy = false
    state.step = "done"
    renderAll()
    focusTitle()
  } catch (error) {
    state.completeFailed = true
    state.messageError = { error }
    state.messageStatus = ""
    state.completeBusy = false
    renderFirstMessage()
  }
}
async function handleSendMessage() {
  if (state.sendBusy || state.completeBusy || state.messageSent) return
  const area = byId("onboarding-message")
  const text = area ? area.value.trim() : ""
  if (text === "") {
    state.messageError = { key: "onboarding.please-enter-a-message-to-send-first" }
    state.messageStatus = ""
    renderFirstMessage()
    return
  }
  state.messageError = ""
  state.messageStatus = t("onboarding.sending-first-message")
  state.sendBusy = true
  renderFirstMessage()
  let key = state.messageKey
  if (key === "" || state.messageKeyText !== text) {
    const random =
      typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`
    key = `onboarding-${random}`
    state.messageKey = key
    state.messageKeyText = text
  }
  try {
    await request(AGENT_MESSAGES_API, { method: "POST", body: { text, idempotencyKey: key } })
    state.sendBusy = false
    state.messageSent = true
    state.messageStatus = t("onboarding.first-message-sent-finishing-onboarding")
    renderFirstMessage()
    await saveCompletion()
  } catch (error) {
    state.sendBusy = false
    state.messageError = { error }
    state.messageStatus = ""
    renderFirstMessage()
  }
}
function handleRetrySave() { void saveCompletion() }
function handleFirstConfigure() {
  if (state.enterBusy) return
  state.messageError = ""
  state.messageStatus = ""
  state.providerExpanded = false
  goStep("provider")
}
async function handleFirstEnter() {
  if (state.enterBusy) return
  state.enterBusy = true
  state.messageError = ""
  state.messageStatus = t("onboarding.entering-the-main-view")
  renderFirstMessage()
  try {
    await putOnboarding({ status: "completed", step: "first-message", providerSkipped: true })
    mergeSnapshot({ status: "completed", step: "first-message", providerSkipped: true })
    state.enterBusy = false
    state.messageStatus = ""
    state.messageError = ""
    closeOnboarding({ showBanner: true })
  } catch (error) {
    state.enterBusy = false
    state.messageError = { error }
    state.messageStatus = ""
    renderFirstMessage()
  }
}
function handleFirstBack() {
  if (state.sendBusy || state.completeBusy) return
  state.messageError = ""
  state.messageStatus = ""
  goStep("preferences")
}
function handleDoneEnter() { closeOnboarding({ showBanner: false }) }
function handleDoneSettings() {
  closeOnboarding({ showBanner: false })
  if (typeof location !== "undefined") location.hash = "#/settings"
}
function handleLanguageToggle() { return toggleOnboardingLanguage({ state, getLocale, applyLanguageSetting, waitPersisted: () => writeQueue.catch(() => {}), request, settingsApi: SETTINGS_API, clearRequestCache, renderAll }) }
async function handleSkip() {
  if (state.skipBusy || state.step === "done") return
  state.skipBusy = true
  state.globalError = ""
  state.globalStatus = t("onboarding.skipping-onboarding")
  renderTitleAndSteps()
  renderGlobalFeedback()
  const step = STEPS.includes(state.step) ? state.step : "welcome"
  const providerSkipped = !configured()
  try {
    await putOnboarding({ status: "skipped", step, providerSkipped })
    mergeSnapshot({ status: "skipped", step, providerSkipped })
    state.skipBusy = false
    state.globalStatus = ""
    closeOnboarding({ showBanner: providerSkipped })
  } catch (error) {
    state.skipBusy = false
    state.globalStatus = ""
    state.globalError = { error }
    renderTitleAndSteps()
    renderGlobalFeedback()
  }
}
async function handleReopen() {
  if (state.reopenBusy) return
  const button = byId("onboarding-reopen")
  state.reopenBusy = true
  if (button) button.disabled = true
  try {
    await putOnboarding({ status: "pending", step: "welcome", providerSkipped: false })
    mergeSnapshot({ status: "pending", step: "welcome", providerSkipped: false })
    clearRequestCache()
    const snapshot = await apiRoot(ONBOARDING_API)
    mergeSnapshot(snapshot)
    resetForOpen()
    hideBanner()
    state.step = "welcome"
    ensureStepDefaults(state.step)
    renderAll()
    overlay().open()
    focusTitle()
  } catch (error) {
    if (error && error.status === 401) return
  } finally {
    state.reopenBusy = false
    if (button) button.disabled = false
  }
}
async function bootOnboarding() {
  let snapshot
  try {
    snapshot = await apiRoot(ONBOARDING_API)
  } catch (error) {
    if (error && error.status === 401) return
    return
  }
  if (!snapshot || typeof snapshot !== "object") return
  state.snapshot = { ...snapshot }
  if (snapshot.needsOnboarding === true) {
    resetForOpen()
    hideBanner()
    state.step = normalizeStep(snapshot.step)
    ensureStepDefaults(state.step)
    renderAll()
    overlay().open()
    focusTitle()
    void putOnboarding({ step: state.step }).catch(() => {})
    return
  }
  syncBanner()
}
function wireProvider() {
  const form = byId("onboarding-provider-form")
  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault()
      void handleProviderSave()
    })
  }
  for (const id of ["onboarding-protocol", "onboarding-baseurl", "onboarding-apikey", "onboarding-model"]) {
    const node = byId(id)
    if (!node) continue
    node.addEventListener("input", handleProviderFieldInput)
    node.addEventListener("change", handleProviderFieldInput)
  }
  byId("onboarding-key-toggle")?.addEventListener("click", handleToggleKey)
  byId("onboarding-discover")?.addEventListener("click", () => void handleDiscoverModels())
  byId("onboarding-test")?.addEventListener("click", () => void handleTestConnection())
  byId("onboarding-provider-save")?.addEventListener("click", (event) => {
    event.preventDefault()
    void handleProviderSave()
  })
  byId("onboarding-provider-later")?.addEventListener("click", () => void handleProviderLater())
  byId("onboarding-provider-continue")?.addEventListener("click", () => void handleProviderContinue())
  byId("onboarding-provider-new")?.addEventListener("click", handleProviderNew)
  byId("onboarding-provider-back")?.addEventListener("click", handleProviderBack)
  byId("onboarding-provider-form-back")?.addEventListener("click", handleProviderBack)
}
function wirePreferences() {
  for (const button of document.querySelectorAll("[data-theme-choice]")) {
    const mode = button.getAttribute("data-theme-choice") || "auto"
    button.addEventListener("click", () => handleThemeChoice(mode))
  }
  byId("onboarding-preferences-continue")?.addEventListener("click", () => void handlePreferencesContinue())
  byId("onboarding-preferences-back")?.addEventListener("click", handlePreferencesBack)
}
function wireFirstMessage() {
  for (const button of document.querySelectorAll(".onboarding-example")) button.addEventListener("click", handleExampleClick)
  byId("onboarding-message")?.addEventListener("input", handleMessageInput)
  byId("onboarding-send")?.addEventListener("click", () => void handleSendMessage())
  byId("onboarding-retry-save")?.addEventListener("click", handleRetrySave)
  byId("onboarding-first-configure")?.addEventListener("click", handleFirstConfigure)
  byId("onboarding-first-enter")?.addEventListener("click", () => void handleFirstEnter())
  byId("onboarding-first-back")?.addEventListener("click", handleFirstBack)
  byId("onboarding-done-enter")?.addEventListener("click", handleDoneEnter)
  byId("onboarding-done-settings")?.addEventListener("click", handleDoneSettings)
}
function focusablesIn(root) { return Array.from(root.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[href],[tabindex]:not([tabindex="-1"])')).filter((node) => !node.hidden && node.getClientRects().length > 0) }
function trapTab(event) {
  if (!event || event.key !== "Tab" || event.defaultPrevented || !overlay().isOpen()) return
  const root = byId("onboarding"), items = root ? focusablesIn(root) : []
  if (items.length === 0) return
  const first = items[0], last = items[items.length - 1], active = document.activeElement
  if (event.shiftKey && active === first) { event.preventDefault(); last.focus() } else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus() }
}
function wire() {
  document.addEventListener("keydown", trapTab)
  byId("onboarding-start")?.addEventListener("click", () => goStep("provider"))
  byId("onboarding-skip")?.addEventListener("click", () => void handleSkip())
  byId("onboarding-language")?.addEventListener("click", () => void handleLanguageToggle())
  byId("onboarding-reopen")?.addEventListener("click", () => void handleReopen())
  byId("onboarding-banner")?.addEventListener("click", handleBanner)
  wireProvider()
  wirePreferences()
  wireFirstMessage()
}
function start() {
  if (started) return
  started = true
  wire()
  void bootOnboarding()
}
onLocaleChange(() => { if (typeof document !== "undefined" && document.getElementById("onboarding")) renderAll() })
if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true })
  else start()
}
