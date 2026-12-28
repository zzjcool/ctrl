import { t } from "./i18n.js"
import { el } from "./web-utils.js"

function rootTextInput(name, value, placeholder, className, maxLength) {
  const input = el("input", className ? `machines-input ${className}` : "machines-input")
  input.type = "text"
  input.name = name
  input.value = value
  input.placeholder = placeholder
  input.autocomplete = "off"
  input.spellcheck = false
  if (maxLength) input.maxLength = maxLength
  return input
}

function rootRow(root, onChange, onRemove) {
  const row = el("div", "machine-root-row")
  const path = rootTextInput("rootPath", root.path, "/srv/app", "machine-root-path", 4096)
  path.setAttribute("aria-label", t("machines.remote-directory"))
  path.addEventListener("input", () => onChange({ path: path.value }))
  const access = el("select", "machines-input machines-select machine-root-access")
  access.setAttribute("aria-label", t("machines.access-permissions"))
  for (const value of ["rw", "ro"]) {
    const option = el("option", null, value)
    option.value = value
    access.append(option)
  }
  access.value = root.access === "ro" ? "ro" : "rw"
  access.addEventListener("change", () => onChange({ access: access.value === "ro" ? "ro" : "rw" }))
  const label = rootTextInput("rootLabel", root.label || "", t("machines.tags-optional"), "machine-root-label", 80)
  label.setAttribute("aria-label", t("machines.directory-labels"))
  label.addEventListener("input", () => onChange({ label: label.value }))
  const remove = el("button", "machine-btn machine-root-remove", t("machines.remove"))
  remove.type = "button"
  remove.addEventListener("click", onRemove)
  row.append(path, access, label, remove)
  row._refs = { path, access, label }
  return row
}

export function rootEditor(state, onMutate) {
  const wrap = el("div", "machine-root-editor")
  const refs = []
  const makeRow = (root, index) => {
    const row = rootRow(root, (patch) => Object.assign(root, patch), () => {
      syncRoots(state)
      state.form.roots.splice(index, 1)
      if (state.form.roots.length === 0) state.form.roots.push({ path: "", access: "rw", label: "" })
      onMutate()
    })
    refs.push(row._refs)
    return row
  }
  const syncRoots = (current) => {
    const currentRefs = current.refs
    if (!currentRefs.roots) return
    currentRefs.roots.forEach((rowRefs, index) => {
      const root = current.form.roots[index]
      if (!root) return
      root.path = rowRefs.path.value
      root.access = rowRefs.access.value === "ro" ? "ro" : "rw"
      root.label = rowRefs.label.value
    })
  }
  state.form.roots.forEach((root, index) => wrap.append(makeRow(root, index)))
  state.refs.roots = refs
  const add = el("button", "machine-btn machine-root-add", t("machines.add-directory"))
  add.type = "button"
  add.addEventListener("click", () => {
    syncRoots(state)
    state.form.roots.push({ path: "", access: "rw", label: "" })
    onMutate()
  })
  wrap.append(add)
  return wrap
}
