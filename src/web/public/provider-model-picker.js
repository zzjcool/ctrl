import { t } from "./i18n.js"
import { el } from "./web-utils.js"
import { iconMarkup } from "./icons.js"
import { messageOf } from "./api.js"
import { textOf, makeInput, fieldWrap, validateModelId, normalizeChoices, mergeChoices, pickDefault } from "./provider-util.js"

function safeId(value) {
  return textOf(value).replace(/[^A-Za-z0-9_-]/g, "-")
}

function buildModelHead(provider) {
  const head = el("div", "provider-field-label-row")
  const label = el("span", "provider-field-label", t("providers.model-list"))
  label.id = "provider-models-label"
  const count = el("span", "provider-field-hint", t("observe.0", [(provider.models || []).length]))
  count.id = "provider-model-count"
  head.append(label, count)
  return { head, label, count }
}

function buildCatalogTools() {
  const tools = el("div", "provider-model-tools")
  const search = makeInput("provider-model-search", "search", "", { placeholder: t("providers.search-model-id") })
  search.classList.add("provider-model-search-input")
  search.setAttribute("aria-label", t("providers.search-available-models"))
  const refresh = el("button", "provider-btn provider-model-refresh", "")
  refresh.type = "button"
  refresh.id = "provider-refresh"
  refresh.dataset.action = "refresh"
  const refreshLabel = el("span", "provider-model-refresh-label", t("providers.refresh-model-list"))
  refreshLabel.id = "provider-refresh-label"
  refresh.append(refreshLabel)
  tools.append(search, refresh)
  return { tools, search, refresh, refreshLabel }
}

function buildCatalogFeedback() {
  const status = el("p", "provider-model-status", "")
  status.id = "provider-model-status"
  status.setAttribute("role", "status")
  status.setAttribute("aria-live", "polite")
  const refreshError = el("p", "provider-model-error", "")
  refreshError.id = "provider-model-refresh-error"
  refreshError.setAttribute("role", "alert")
  refreshError.hidden = true
  const refreshErrorText = el("span", "provider-model-error-text", "")
  const retry = el("button", "provider-link provider-model-retry", t("boot.retry"))
  retry.type = "button"
  retry.id = "provider-model-retry"
  refreshError.append(refreshErrorText, retry)
  const options = el("div", "provider-model-options")
  options.id = "provider-model-options"
  options.setAttribute("role", "group")
  options.setAttribute("aria-labelledby", "provider-models-label")
  const optionsEmpty = el("p", "provider-model-empty", "")
  optionsEmpty.id = "provider-model-options-empty"
  const message = el("p", "provider-model-message", "")
  message.id = "provider-model-message"
  message.setAttribute("role", "status")
  message.setAttribute("aria-live", "polite")
  message.hidden = true
  return { status, refreshError, refreshErrorText, retry, options, optionsEmpty, message }
}

function buildCustomModel() {
  const customDetails = el("details", "provider-custom-model")
  customDetails.id = "provider-custom-model"
  const summary = el("summary", "provider-custom-summary", t("providers.custom-model-id"))
  summary.id = "provider-custom-summary"
  const body = el("div", "provider-custom-body")
  const row = el("div", "provider-input-row")
  const modelAddInput = makeInput("provider-model-add", "text", "", { placeholder: t("providers.enter-a-custom-model-id-e-g-vendor-model") })
  modelAddInput.classList.add("provider-model-custom-input")
  modelAddInput.setAttribute("aria-label", t("providers.custom-model-id"))
  const addModelButton = el("button", "provider-btn provider-add-model", t("providers.add"))
  addModelButton.type = "button"
  addModelButton.id = "provider-add-model"
  row.append(modelAddInput, addModelButton)
  const hint = el("span", "provider-field-hint", t("providers.used-when-the-upstream-list-is-unavailable-o"))
  const customError = el("p", "provider-model-error provider-model-custom-error", "")
  customError.id = "provider-model-custom-error"
  customError.setAttribute("role", "alert")
  customError.hidden = true
  body.append(row, hint, customError)
  customDetails.append(summary, body)
  return { customDetails, modelAddInput, addModelButton, customError }
}

function buildModelDom(provider) {
  const modelField = el("div", "provider-field provider-models-field")
  const modelHead = buildModelHead(provider)
  const modelChips = el("div", "provider-chips")
  modelChips.id = "provider-model-chips"
  modelChips.setAttribute("aria-labelledby", "provider-models-label")
  const searchLabel = el("label", "provider-field-label", t("providers.available-models"))
  searchLabel.setAttribute("for", "provider-model-search")
  const tools = buildCatalogTools()
  const feedback = buildCatalogFeedback()
  const custom = buildCustomModel()
  modelField.append(
    modelHead.head,
    modelChips,
    searchLabel,
    tools.tools,
    feedback.status,
    feedback.refreshError,
    feedback.options,
    feedback.message,
    custom.customDetails,
  )
  const defaultSelect = el("select", "provider-select provider-default-select")
  defaultSelect.id = "provider-default-model"
  defaultSelect.setAttribute("aria-describedby", "provider-default-model-hint")
  const defaultField = fieldWrap(t("providers.default-model"), defaultSelect, null)
  const defaultModelHint = el("span", "provider-field-hint", t("providers.choose-the-default-model-from-the-added-mode"))
  defaultModelHint.id = "provider-default-model-hint"
  defaultField.append(defaultModelHint)
  const refs = {
    modelChips,
    modelCount: modelHead.count,
    modelSearch: tools.search,
    refresh: tools.refresh,
    refreshLabel: tools.refreshLabel,
    modelStatus: feedback.status,
    refreshError: feedback.refreshError,
    refreshErrorText: feedback.refreshErrorText,
    retry: feedback.retry,
    options: feedback.options,
    optionsEmpty: feedback.optionsEmpty,
    message: feedback.message,
    customDetails: custom.customDetails,
    modelAddInput: custom.modelAddInput,
    addModelButton: custom.addModelButton,
    customError: custom.customError,
    defaultModel: defaultSelect,
    defaultModelHint,
  }
  return { modelField, defaultField, refs }
}

function setModelMessage(context, text) {
  const node = context.refs.message
  node.textContent = text
  node.hidden = text === ""
}

function setCustomError(context, text) {
  const { refs, local } = context
  local.customError = text
  refs.customError.textContent = text
  refs.customError.hidden = text === ""
  refs.modelAddInput.setAttribute("aria-invalid", text === "" ? "false" : "true")
}

function clearRefreshError(context) {
  const { refs, local } = context
  local.refreshError = ""
  refs.refreshErrorText.textContent = ""
  refs.refreshError.hidden = true
}

function renderChips(context) {
  const { state, refs } = context
  const chips = []
  for (const id of state.draftModels) {
    const chip = el("span", "provider-chip")
    chip.append(el("span", "provider-chip-id", id))
    const remove = el("button", "provider-chip-remove")
    remove.type = "button"
    remove.dataset.model = id
    remove.setAttribute("aria-label", t("providers.remove-model-0", [id]))
    remove.innerHTML = iconMarkup("x")
    remove.addEventListener("click", () => removeModel(context, id))
    chip.append(remove)
    chips.push(chip)
  }
  if (chips.length === 0) chips.push(el("span", "provider-empty-models", t("providers.no-models-configured-yet")))
  refs.modelChips.replaceChildren(...chips)
  refs.modelCount.textContent = t("observe.0", [state.draftModels.length])
}

function renderDefaultOptions(context, desired) {
  const { state, refs } = context
  const current = desired !== undefined ? textOf(desired).trim() : textOf(refs.defaultModel.value).trim()
  const models = state.draftModels
  const selected = pickDefault(models, current)
  refs.defaultModel.replaceChildren()
  if (models.length === 0) {
    const option = el("option", "", t("providers.add-a-model-first"))
    option.value = ""
    option.disabled = true
    option.selected = true
    refs.defaultModel.append(option)
  } else {
    for (const id of models) {
      const option = el("option", "", id)
      option.value = id
      refs.defaultModel.append(option)
    }
  }
  refs.defaultModel.disabled = models.length === 0
  refs.defaultModel.required = models.length > 0
  refs.defaultModel.value = selected
  refs.defaultModelHint.textContent = models.length === 0
    ? t("providers.add-a-model-before-selecting-a-default-model")
    : t("providers.choose-the-default-model-from-the-added-mode")
  return selected
}

function renderOptionStates(context) {
  const { state, refs } = context
  if (typeof refs.options.querySelectorAll !== "function") return
  for (const label of Array.from(refs.options.querySelectorAll(".provider-model-option"))) {
    const id = textOf(label.dataset && label.dataset.model)
    const added = state.draftModels.includes(id)
    label.classList.toggle("is-added", added)
    const input = typeof label.querySelector === "function" ? label.querySelector("input") : null
    if (input) {
      input.checked = added
      input.disabled = added
    }
    const tag = typeof label.querySelector === "function" ? label.querySelector(".provider-model-tag") : null
    if (tag) {
      tag.textContent = added ? t("providers.added") : ""
      tag.hidden = !added
    }
  }
}

function buildOptionNode(context, choice) {
  const added = context.state.draftModels.includes(choice.id)
  const label = el("label", `provider-model-option${added ? " is-added" : ""}`)
  label.dataset.model = choice.id
  const input = el("input", "provider-model-option-input")
  input.type = "checkbox"
  input.value = choice.id
  input.id = `provider-model-option-${safeId(choice.id)}`
  input.checked = added
  input.disabled = added
  input.setAttribute("aria-label", t("providers.select-model-0", [choice.id]))
  label.append(input, el("span", "provider-model-option-id", choice.id))
  if (choice.name) label.append(el("span", "provider-model-option-name", choice.name))
  const tag = el("span", "provider-model-tag", added ? t("providers.added") : "")
  tag.hidden = !added
  label.append(tag)
  input.addEventListener("change", () => {
    if (input.checked) addChoiceModel(context, choice.id)
  })
  return label
}

function emptyOptionsText(context) {
  const { local } = context
  if (local.query !== "") return t("providers.no-matching-models")
  if (local.catalog === "loading") return t("providers.loading-available-models")
  if (local.catalog === "error") return t("providers.failed-to-fetch-model-list-retry-or-use-a-cu")
  if (local.catalog === "empty") return t("providers.the-provider-returned-no-available-models-us")
  if (local.choices.length === 0) return t("providers.click-refresh-model-list-to-fetch-available")
  return t("providers.no-models-available")
}

function renderChoiceList(context) {
  const { refs, local } = context
  const query = local.query.toLowerCase()
  const choices = local.choices.filter((choice) => {
    if (query === "") return true
    if (choice.id.toLowerCase().includes(query)) return true
    return textOf(choice.name).toLowerCase().includes(query)
  })
  const nodes = choices.map((choice) => buildOptionNode(context, choice))
  refs.options.replaceChildren()
  if (nodes.length === 0) {
    refs.optionsEmpty.textContent = emptyOptionsText(context)
    refs.optionsEmpty.hidden = false
    refs.options.append(refs.optionsEmpty)
    return
  }
  refs.options.append(...nodes)
}

function renderCatalogStatus(context) {
  const { provider, local, refs } = context
  let text = t("providers.click-refresh-model-list-to-fetch-available-2")
  if (local.catalog === "loading") text = t("providers.fetching-available-models-from-upstream")
  else if (local.catalog === "ready") text = t("providers.fetched-0-available-models", [local.fetched])
  else if (local.catalog === "empty") text = t("providers.the-provider-returned-no-available-models-ad")
  else if (local.catalog === "error") text = t("providers.failed-to-fetch-model-list-retry-or-use-a-cu-2")
  else if ((provider.models || []).length > 0) text = t("providers.0-models-available-click-refresh-model-list", [provider.models.length])
  refs.modelStatus.textContent = text
}

function setCatalogLoading(context, loading) {
  const { state, refs, hooks } = context
  state.modelLoading = loading
  refs.refresh.disabled = loading
  refs.refresh.setAttribute("aria-busy", loading ? "true" : "false")
  refs.refreshLabel.textContent = loading ? t("providers.refreshing") : t("providers.refresh-model-list")
  refs.retry.disabled = loading
  if (typeof hooks.updateChrome === "function") hooks.updateChrome()
}

function isCurrentPicker(context) {
  return context.ctx.refs !== null && context.ctx.refs.modelChips === context.refs.modelChips
}

function showRefreshError(context, error) {
  const { refs, local } = context
  const message = typeof error === "string" ? error : messageOf(error)
  local.catalog = "error"
  local.refreshError = message
  refs.refreshErrorText.textContent = message
  refs.refreshError.hidden = false
  refs.retry.hidden = false
  if (refs.customDetails) refs.customDetails.open = true
  renderChoiceList(context)
  renderCatalogStatus(context)
}

async function refreshCatalog(context) {
  const { state, refs, local, hooks, api } = context
  if (state.modelLoading) return
  const connection = hooks.connectionPayload()
  if (connection.error) {
    showRefreshError(context, connection.error)
    return
  }
  local.catalog = "loading"
  clearRefreshError(context)
  setCatalogLoading(context, true)
  renderChoiceList(context)
  renderCatalogStatus(context)
  try {
    const data = await api.discover(connection.body)
    if (!isCurrentPicker(context)) return
    const fetched = normalizeChoices(data && data.models)
    local.fetched = fetched.length
    local.catalog = fetched.length === 0 ? "empty" : "ready"
    local.choices = mergeChoices(fetched, local.choices, state.draftModels)
    setCatalogLoading(context, false)
    renderChoiceList(context)
    renderCatalogStatus(context)
    if (local.catalog === "empty" && refs.customDetails) refs.customDetails.open = true
  } catch (error) {
    if (!isCurrentPicker(context)) return
    setCatalogLoading(context, false)
    showRefreshError(context, error)
  }
}

function focusNode(node) {
  if (node && typeof node.focus === "function") node.focus()
}

function syncDraftUi(context, desiredDefault) {
  renderChips(context)
  const selected = renderDefaultOptions(context, desiredDefault)
  renderOptionStates(context)
  return selected
}

function addChoiceModel(context, id) {
  const { state, hooks } = context
  if (state.draftModels.includes(id)) return
  state.draftModels.push(id)
  hooks.markEditing()
  syncDraftUi(context)
  setModelMessage(context, t("providers.added-model-0", [id]))
}

function addCustomModel(context) {
  const { state, refs, local, hooks } = context
  const checked = validateModelId(refs.modelAddInput.value, state.draftModels)
  if (checked.error) {
    setCustomError(context, checked.error)
    focusNode(refs.modelAddInput)
    return
  }
  const id = checked.id
  setCustomError(context, "")
  refs.modelAddInput.value = ""
  if (!local.choices.some((choice) => choice.id === id)) local.choices = [{ id }, ...local.choices]
  state.draftModels.push(id)
  hooks.markEditing()
  syncDraftUi(context)
  renderChoiceList(context)
  setModelMessage(context, t("providers.added-model-0", [id]))
}

function focusAfterRemove(context) {
  const { refs } = context
  if (typeof refs.modelChips.querySelector === "function") {
    const next = refs.modelChips.querySelector(".provider-chip-remove")
    if (next) {
      focusNode(next)
      return
    }
  }
  focusNode(refs.modelSearch)
}

function removeModel(context, id) {
  const { state, refs, hooks } = context
  const wasDefault = textOf(refs.defaultModel.value).trim() === id
  state.draftModels = state.draftModels.filter((model) => model !== id)
  hooks.markEditing()
  const selected = syncDraftUi(context)
  if (wasDefault && selected !== "") setModelMessage(context, t("providers.removed-model-0-default-model-switched-to-1", [id, selected]))
  else if (wasDefault) setModelMessage(context, t("providers.removed-model-0-please-add-a-model-first", [id]))
  else setModelMessage(context, t("providers.removed-model-0", [id]))
  focusAfterRemove(context)
}

function onDefaultChange(context) {
  context.hooks.markEditing()
  setModelMessage(context, "")
}

function onSearchInput(context) {
  context.local.query = textOf(context.refs.modelSearch.value).trim()
  renderChoiceList(context)
}

function onCustomInput(context) {
  if (context.local.customError !== "") setCustomError(context, "")
}

function bindPickerEvents(context) {
  const { refs } = context
  refs.modelSearch.addEventListener("input", () => onSearchInput(context))
  refs.refresh.addEventListener("click", () => { void refreshCatalog(context) })
  refs.retry.addEventListener("click", () => { void refreshCatalog(context) })
  refs.addModelButton.addEventListener("click", () => addCustomModel(context))
  refs.modelAddInput.addEventListener("input", () => onCustomInput(context))
  refs.modelAddInput.addEventListener("keydown", (event) => {
    if (!event || event.key !== "Enter") return
    if (typeof event.preventDefault === "function") event.preventDefault()
    addCustomModel(context)
  })
  refs.defaultModel.addEventListener("change", () => onDefaultChange(context))
}

export function createModelPicker(ctx, provider, hooks) {
  const dom = buildModelDom(provider)
  const local = {
    choices: normalizeChoices(provider.models || []),
    query: "",
    catalog: "idle",
    fetched: 0,
    refreshError: "",
    customError: "",
  }
  const context = { ctx, state: ctx.state, provider, refs: dom.refs, local, hooks, api: ctx.api }
  bindPickerEvents(context)
  renderChips(context)
  renderDefaultOptions(context, provider.defaultModel)
  renderChoiceList(context)
  renderCatalogStatus(context)
  const snapshot = () => ({
    choices: local.choices.map((choice) => ({ ...choice })),
    query: local.query,
    catalog: local.catalog === "loading" ? "idle" : local.catalog,
    fetched: local.fetched,
    modelAddInput: dom.refs.modelAddInput.value,
    customOpen: dom.refs.customDetails ? dom.refs.customDetails.open === true : false,
    defaultModel: dom.refs.defaultModel.value,
  })
  const restore = (saved) => {
    if (!saved) return
    local.choices = Array.isArray(saved.choices) ? saved.choices.map((choice) => ({ ...choice })) : []
    local.query = typeof saved.query === "string" ? saved.query : ""
    local.catalog = typeof saved.catalog === "string" ? saved.catalog : "idle"
    local.fetched = typeof saved.fetched === "number" ? saved.fetched : 0
    local.refreshError = ""
    local.customError = ""
    dom.refs.modelSearch.value = local.query
    dom.refs.modelAddInput.value = typeof saved.modelAddInput === "string" ? saved.modelAddInput : ""
    if (dom.refs.customDetails) dom.refs.customDetails.open = saved.customOpen === true
    renderChips(context)
    renderDefaultOptions(context, typeof saved.defaultModel === "string" ? saved.defaultModel : "")
    renderChoiceList(context)
    renderCatalogStatus(context)
    setModelMessage(context, "")
    setCustomError(context, "")
    clearRefreshError(context)
  }
  return { modelField: dom.modelField, defaultField: dom.defaultField, refs: dom.refs, snapshot, restore }
}

