const detailScroll = new Map()
let activeId = ""
let rootNode = null
let asideNode = null

function nodeOf(name) {
  if (typeof document === "undefined") return null
  if (name === "aside-scroll") return typeof document.querySelector === "function" ? document.querySelector(".aside-scroll") : null
  return typeof document.getElementById === "function" ? document.getElementById(name) : null
}

function recordDetailScroll() {
  if (activeId === "") return
  const box = nodeOf("focus-detail")
  const aside = nodeOf("aside-scroll")
  detailScroll.set(activeId, {
    box: box !== null && typeof box.scrollTop === "number" ? box.scrollTop : 0,
    aside: aside !== null && typeof aside.scrollTop === "number" ? aside.scrollTop : 0,
  })
}

export function setDetailScrollId(id) {
  activeId = String(id ?? "")
}

export function wireDetailScroll() {
  const box = nodeOf("focus-detail")
  const aside = nodeOf("aside-scroll")
  if (box !== null && box !== rootNode && typeof box.addEventListener === "function") {
    box.addEventListener("scroll", recordDetailScroll, { passive: true })
    rootNode = box
  }
  if (aside !== null && aside !== asideNode && typeof aside.addEventListener === "function") {
    aside.addEventListener("scroll", recordDetailScroll, { passive: true })
    asideNode = aside
  }
}

export function unwireDetailScroll() {
  if (rootNode !== null && typeof rootNode.removeEventListener === "function") rootNode.removeEventListener("scroll", recordDetailScroll)
  if (asideNode !== null && typeof asideNode.removeEventListener === "function") asideNode.removeEventListener("scroll", recordDetailScroll)
  rootNode = null
  asideNode = null
}

export function restoreDetailScroll(id) {
  const saved = detailScroll.get(String(id ?? "")) || { box: 0, aside: 0 }
  const box = nodeOf("focus-detail")
  const aside = nodeOf("aside-scroll")
  if (box !== null) box.scrollTop = saved.box
  if (aside !== null) aside.scrollTop = saved.aside
}
