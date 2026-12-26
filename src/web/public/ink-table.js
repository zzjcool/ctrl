export function createInkTable(doc, container) {
  const wrap = doc.createElement("div")
  wrap.className = "table-wrap"
  wrap.hidden = true
  const table = doc.createElement("table")
  const thead = doc.createElement("thead")
  table.appendChild(thead)
  wrap.appendChild(table)
  container.appendChild(wrap)
  return { el: wrap, table, thead, tbody: null, row: null, cell: null, cells: [], labels: [], headerCells: [], aligns: [], pendingHeader: null, leading: true, spaces: "", phase: "header" }
}

export function inkTableStartRow(doc, table) {
  table.row = doc.createElement("tr")
  table.cell = null
  table.cells = []
  return table.row
}

function inkTableCell(doc, table, header) {
  const cell = doc.createElement(header ? "th" : "td")
  const index = table.cells.length
  if (!header) {
    const label = table.labels[index]
    if (label) cell.setAttribute("data-label", label)
  }
  const align = table.aligns[index]
  if (align) cell.setAttribute("style", `text-align:${align}`)
  if (table.row) table.row.appendChild(cell)
  table.cells.push(cell)
  table.cell = cell
  return cell
}

export function inkTablePipe(doc, table, header) {
  if (!table.row) inkTableStartRow(doc, table)
  return inkTableCell(doc, table, header)
}

export function inkTableFinishRow(doc, table) {
  if (!table.row) return null
  const cells = table.cells
  if (cells.length > 1) {
    const last = cells[cells.length - 1]
    const text = String(last.textContent ?? "").trim()
    if (text === "") {
      if (last.parentNode === table.row) last.remove()
      cells.pop()
    }
  }
  const row = table.row
  if (table.phase === "header") {
    table.labels = cells.map((cell) => String(cell.textContent ?? "").trim())
    table.headerCells = cells.slice()
    table.pendingHeader = row
    table.phase = "need-separator"
  } else {
    if (!table.tbody) {
      table.tbody = doc.createElement("tbody")
      table.table.appendChild(table.tbody)
    }
    table.tbody.appendChild(row)
  }
  table.row = null
  table.cell = null
  table.cells = []
  return row
}

export function inkTableLineIsSeparator(line) {
  const text = String(line ?? "").trim()
  if (!text.includes("|") || !text.includes("-")) return false
  const body = text.replace(/^\|/, "").replace(/\|$/, "")
  const cells = body.split("|").map((cell) => cell.trim()).filter((cell) => cell !== "")
  if (cells.length === 0) return false
  return cells.every((cell) => /^:?-+:?$/.test(cell))
}

function tableAlignments(line) {
  const body = String(line ?? "").trim().replace(/^\|/, "").replace(/\|$/, "")
  return body.split("|").map((cell) => {
    const value = cell.trim()
    if (value.startsWith(":") && value.endsWith(":")) return "center"
    if (value.endsWith(":")) return "right"
    if (value.startsWith(":")) return "left"
    return ""
  })
}

export function inkTableCommitHeader(table) {
  if (!table || !table.pendingHeader) return
  if (table.thead) table.thead.appendChild(table.pendingHeader)
  table.pendingHeader = null
  if (table.el) table.el.hidden = false
}

export function inkTableApplyAlignments(table, line) {
  if (!table) return
  table.aligns = tableAlignments(line)
  const cells = table.headerCells || []
  for (let index = 0; index < cells.length; index += 1) {
    const align = table.aligns[index]
    if (align && cells[index]) cells[index].setAttribute("style", `text-align:${align}`)
  }
  inkTableCommitHeader(table)
}
