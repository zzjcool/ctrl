export function createInkTable(doc, container) {
  const wrap = doc.createElement("div")
  wrap.className = "table-wrap"
  const table = doc.createElement("table")
  const thead = doc.createElement("thead")
  table.appendChild(thead)
  wrap.appendChild(table)
  container.appendChild(wrap)
  return { el: wrap, table, thead, tbody: null, row: null, cell: null, cells: [], labels: [], phase: "header" }
}

export function inkTableStartRow(doc, table) {
  table.row = doc.createElement("tr")
  table.cell = null
  table.cells = []
  return table.row
}

function inkTableCell(doc, table, header) {
  const cell = doc.createElement(header ? "th" : "td")
  if (!header) {
    const label = table.labels[table.cells.length]
    if (label) cell.setAttribute("data-label", label)
  }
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
    table.thead.appendChild(row)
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
