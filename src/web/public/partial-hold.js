export function createPartialHold(deps) {
  let held = ""
  let heldKey = ""
  return {
    text() {
      return held
    },
    key() {
      return heldKey
    },
    hold() {
      if (held !== "") return
      held = deps.text()
      heldKey = held === "" ? "" : deps.key()
      if (held !== "") deps.showAll()
    },
    release(turnKey) {
      if (held !== "" && turnKey !== undefined && turnKey !== heldKey) return false
      held = ""
      heldKey = ""
      return true
    },
  }
}
