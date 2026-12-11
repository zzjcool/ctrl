import { cardParse } from "./markdown.js"

const CARD_SRC = "data-card-src"
const CARD_STATE = "data-card-state"
const CARD_TYPE = "data-card-type"
const CARD_VARIANT = "data-card-variant"
const CARD_NOTE_CLASS = "fence-note disclosure-label"

function cardDoc(host) {
  return host.ownerDocument ?? document
}

function cardEl(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function cardCell(doc, tag, text, label) {
  const node = doc.createElement(tag)
  node.appendChild(doc.createTextNode(String(text)))
  if (label !== undefined && label !== "") node.setAttribute("data-label", String(label))
  return node
}

function cardTable(doc, card) {
  const table = doc.createElement("table")
  const head = doc.createElement("thead")
  const headRow = doc.createElement("tr")
  for (const header of card.headers) headRow.appendChild(cardCell(doc, "th", header))
  head.appendChild(headRow)
  const body = doc.createElement("tbody")
  for (const row of card.rows) {
    const tr = doc.createElement("tr")
    for (const [index, cell] of row.entries()) tr.appendChild(cardCell(doc, "td", cell, card.headers[index]))
    body.appendChild(tr)
  }
  table.appendChild(head)
  table.appendChild(body)
  return table
}

function cardListAt(doc, items) {
  const list = doc.createElement("ul")
  for (const item of items) {
    const li = doc.createElement("li")
    li.appendChild(doc.createTextNode(String(item.text)))
    if (item.items) li.appendChild(cardListAt(doc, item.items))
    list.appendChild(li)
  }
  return list
}

function cardCalloutLines(doc, card) {
  const lines = []
  if (card.title !== null) lines.push(cardEl(doc, "p", "card-callout-title", card.title))
  lines.push(cardEl(doc, "p", "card-callout-body", card.body))
  return lines
}

function cardShape(doc, card) {
  if (card.type === "table") return { className: "table-wrap", nodes: [cardTable(doc, card)] }
  if (card.type === "list") return { className: "", nodes: [cardListAt(doc, card.items)] }
  return { className: "prose card-callout", nodes: cardCalloutLines(doc, card) }
}

function cardInvalid(host, note) {
  host.setAttribute(CARD_STATE, "invalid")
  host.removeAttribute(CARD_SRC)
  const shown = host.querySelector(".fence-note")
  if (shown) {
    shown.textContent = note
    return
  }
  host.insertBefore(cardEl(cardDoc(host), "p", CARD_NOTE_CLASS, note), host.firstChild)
}

export function cardPaint(host) {
  if (!host || typeof host.getAttribute !== "function") return
  if (!host.hasAttribute(CARD_SRC)) return
  const checked = cardParse(String(host.getAttribute(CARD_SRC) ?? ""))
  if (!checked.ok) {
    cardInvalid(host, checked.note)
    return
  }
  const shape = cardShape(cardDoc(host), checked.card)
  host.className = shape.className
  host.setAttribute(CARD_TYPE, checked.card.type)
  if (checked.card.type === "callout") host.setAttribute(CARD_VARIANT, checked.card.variant)
  host.setAttribute(CARD_STATE, "ok")
  host.removeAttribute(CARD_SRC)
  host.replaceChildren(...shape.nodes)
}
