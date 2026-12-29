const DECODER = new TextDecoder()
const ENCODER = new TextEncoder()
const DEFAULT_WASM_URL = new URL("./vendor/ghostty/ghostty-vt.wasm", import.meta.url).href
const MODE_BRACKETED_PASTE = 2004
const MODIFIER_CODES = new Set([
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "CapsLock",
  "NumLock",
  "Fn",
  "FnLock",
])

async function loadWasmBytes(options) {
  const bytes = options && options.wasmBytes
  if (bytes instanceof Uint8Array) return bytes
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes)
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const url = options && typeof options.wasmUrl === "string" && options.wasmUrl !== "" ? options.wasmUrl : DEFAULT_WASM_URL
  const response = await fetch(url)
  if (!response || !response.ok) throw new Error(`ghostty wasm load failed: ${response ? response.status : 0}`)
  return new Uint8Array(await response.arrayBuffer())
}

function buildRuntime(instance) {
  const ex = instance.exports
  const memory = ex.memory
  const jsonPtr = ex.ghostty_type_json()
  const raw = new Uint8Array(memory.buffer).subarray(jsonPtr)
  const layout = JSON.parse(DECODER.decode(raw).split("\0")[0])
  if (!layout.abi || layout.abi.pointer_size !== 4 || layout.abi.endian !== "little") {
    throw new Error("unsupported ghostty wasm abi")
  }
  const types = layout.types
  const cellBits = types.GhosttyCell.bits
  const contentField = cellBits.content
  const codepointArm = contentField.arms.CODEPOINT.bits.codepoint
  const cursorStyleNames = new Map()
  for (const [name, value] of Object.entries(types.GhosttyCursorStyle.values)) {
    if (name.endsWith("MAX_VALUE")) continue
    cursorStyleNames.set(value, name.toLowerCase().replace(/_/g, "-"))
  }
  return {
    ex,
    layout,
    types,
    usizeSize: layout.abi.usize_size,
    cell: {
      tagLsb: cellBits.content_tag.lsb,
      tagWidth: cellBits.content_tag.width,
      contentLsb: contentField.lsb,
      cpLsb: contentField.lsb + codepointArm.lsb,
      cpWidth: codepointArm.width,
      wideLsb: cellBits.wide.lsb,
      wideWidth: cellBits.wide.width,
    },
    contentTags: types.GhosttyCellContentTag.values,
    cellWide: types.GhosttyCellWide.values,
    cursorStyleNames,
  }
}

function enumVal(rt, typeName, name) {
  const entry = rt.types[typeName]
  if (!entry || !entry.values || !Object.prototype.hasOwnProperty.call(entry.values, name)) {
    throw new Error(`unknown enum ${typeName}.${name}`)
  }
  return entry.values[name]
}

function hasEnumVal(rt, typeName, name) {
  const entry = rt.types[typeName]
  return Boolean(entry && entry.values && Object.prototype.hasOwnProperty.call(entry.values, name))
}

function fieldOffset(rt, typeName, fieldName) {
  const entry = rt.types[typeName]
  const field = entry && entry.fields && entry.fields[fieldName]
  if (!field || typeof field.offset !== "number") throw new Error(`unknown field ${typeName}.${fieldName}`)
  return field.offset
}

function viewU8(rt) {
  return new Uint8Array(rt.ex.memory.buffer)
}

function viewDV(rt) {
  return new DataView(rt.ex.memory.buffer)
}

function readU16(rt, ptr) {
  return viewDV(rt).getUint16(ptr, true)
}

function readU32(rt, ptr) {
  return viewDV(rt).getUint32(ptr, true)
}

function writeU32(rt, ptr, value) {
  viewDV(rt).setUint32(ptr, value, true)
}

function readUsize(rt, ptr) {
  const dv = viewDV(rt)
  return rt.usizeSize === 4 ? dv.getUint32(ptr, true) : Number(dv.getBigUint64(ptr, true))
}

function writeUsize(rt, ptr, value) {
  const dv = viewDV(rt)
  if (rt.usizeSize === 4) dv.setUint32(ptr, value, true)
  else dv.setBigUint64(ptr, BigInt(value), true)
}

function alloc(rt, length) {
  if (length <= 0) return 0
  const ptr = rt.ex.ghostty_wasm_alloc(length)
  if (!ptr) throw new Error("ghostty wasm out of memory")
  return ptr
}

function free(rt, ptr, length) {
  if (ptr) rt.ex.ghostty_wasm_free(ptr, length)
}

function allocOpaqueSlot(rt) {
  const slot = rt.ex.ghostty_wasm_alloc_opaque()
  if (!slot) throw new Error("ghostty wasm out of memory")
  return slot
}

function freeOpaqueSlot(rt, slot) {
  if (slot) rt.ex.ghostty_wasm_free_opaque(slot)
}

function check(result, what) {
  if (result !== 0) throw new Error(`ghostty ${what} failed: ${result}`)
}

function setTerminalOptionUsize(rt, terminal, optionName, value) {
  if (!hasEnumVal(rt, "GhosttyTerminalOption", optionName)) return
  const option = enumVal(rt, "GhosttyTerminalOption", optionName)
  const ptr = alloc(rt, 8)
  try {
    writeUsize(rt, ptr, value)
    rt.ex.ghostty_terminal_set(terminal, option, ptr)
  } finally {
    free(rt, ptr, 8)
  }
}

function createTerminalHandle(rt, cols, rows) {
  const slot = allocOpaqueSlot(rt)
  let terminal = 0
  try {
    check(rt.ex.ghostty_terminal_new(0, slot, cols, rows), "terminal_new")
    terminal = rt.ex.ghostty_wasm_take_opaque(slot)
  } finally {
    freeOpaqueSlot(rt, slot)
  }
  if (!terminal) throw new Error("ghostty terminal_new returned null")
  setTerminalOptionUsize(rt, terminal, "SCROLLBACK_MAX_LINES", 5000)
  setTerminalOptionUsize(rt, terminal, "SCROLLBACK_MAX_BYTES", 4 * 1024 * 1024)
  return terminal
}

function createEncoderHandle(rt) {
  const slot = allocOpaqueSlot(rt)
  let encoder = 0
  try {
    check(rt.ex.ghostty_key_encoder_new(0, slot), "key_encoder_new")
    encoder = rt.ex.ghostty_wasm_take_opaque(slot)
  } finally {
    freeOpaqueSlot(rt, slot)
  }
  if (!encoder) throw new Error("ghostty key_encoder_new returned null")
  return encoder
}

function createRenderStateHandle(rt) {
  const slot = allocOpaqueSlot(rt)
  let renderState = 0
  try {
    check(rt.ex.ghostty_render_state_new(0, slot), "render_state_new")
    renderState = rt.ex.ghostty_wasm_take_opaque(slot)
  } finally {
    freeOpaqueSlot(rt, slot)
  }
  if (!renderState) throw new Error("ghostty render_state_new returned null")
  return renderState
}

function createScratch(rt) {
  const renderState = createRenderStateHandle(rt)
  const iterPtr = alloc(rt, 4)
  check(rt.ex.ghostty_render_state_row_iterator_new(0, iterPtr), "row_iterator_new")
  const iterator = readU32(rt, iterPtr)
  const cellsPtr = alloc(rt, 4)
  check(rt.ex.ghostty_render_state_row_cells_new(0, cellsPtr), "row_cells_new")
  const cells = readU32(rt, cellsPtr)
  const glyphCap = 256
  return {
    renderState,
    iterPtr,
    iterator,
    cellsPtr,
    cells,
    scalar: alloc(rt, 8),
    cursor: alloc(rt, rt.types.GhosttyRenderStateCursor.size),
    color: alloc(rt, 3),
    style: alloc(rt, rt.types.GhosttyStyle.size),
    raw: alloc(rt, rt.types.GhosttyCell.size),
    glyph: alloc(rt, glyphCap),
    glyphCap,
    buffer: alloc(rt, rt.types.GhosttyBuffer.size),
    string: alloc(rt, rt.types.GhosttyString.size),
    mode: alloc(rt, rt.types.GhosttyTerminalModeConfig.size),
    scroll: alloc(rt, rt.types.GhosttyTerminalScrollViewport.size),
  }
}

function disposeScratch(rt, scratch) {
  const ex = rt.ex
  if (scratch.cells) ex.ghostty_render_state_row_cells_free(scratch.cells)
  if (scratch.iterator) ex.ghostty_render_state_row_iterator_free(scratch.iterator)
  if (scratch.renderState) ex.ghostty_render_state_free(scratch.renderState)
  free(rt, scratch.scroll, rt.types.GhosttyTerminalScrollViewport.size)
  free(rt, scratch.mode, rt.types.GhosttyTerminalModeConfig.size)
  free(rt, scratch.string, rt.types.GhosttyString.size)
  free(rt, scratch.buffer, rt.types.GhosttyBuffer.size)
  free(rt, scratch.glyph, scratch.glyphCap)
  free(rt, scratch.raw, rt.types.GhosttyCell.size)
  free(rt, scratch.style, rt.types.GhosttyStyle.size)
  free(rt, scratch.color, 3)
  free(rt, scratch.cursor, rt.types.GhosttyRenderStateCursor.size)
  free(rt, scratch.scalar, 8)
  free(rt, scratch.cellsPtr, 4)
  free(rt, scratch.iterPtr, 4)
}

function writeTerminal(rt, state, bytes) {
  if (!bytes) return
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (input.length === 0) return
  const ptr = alloc(rt, input.length)
  try {
    viewU8(rt).set(input, ptr)
    rt.ex.ghostty_terminal_vt_write(state.terminal, ptr, input.length)
  } finally {
    free(rt, ptr, input.length)
  }
}

function resizeTerminal(rt, state, cols, rows, cellWidthPx, cellHeightPx) {
  const width = Number.isFinite(Number(cols)) ? Math.max(1, Math.min(65535, Math.trunc(Number(cols)))) : state.cols
  const height = Number.isFinite(Number(rows)) ? Math.max(1, Math.min(65535, Math.trunc(Number(rows)))) : state.rows
  const cw = Number.isFinite(Number(cellWidthPx)) ? Math.max(0, Math.trunc(Number(cellWidthPx))) : 0
  const ch = Number.isFinite(Number(cellHeightPx)) ? Math.max(0, Math.trunc(Number(cellHeightPx))) : 0
  check(rt.ex.ghostty_terminal_resize(state.terminal, width, height, cw, ch), "terminal_resize")
  state.cols = width
  state.rows = height
}

function scrollTerminal(rt, state, kind, delta) {
  const scratch = state.scratch
  const ptr = scratch.scroll
  const size = rt.types.GhosttyTerminalScrollViewport.size
  viewU8(rt).fill(0, ptr, ptr + size)
  const tagOffset = fieldOffset(rt, "GhosttyTerminalScrollViewport", "tag")
  const valueOffset = fieldOffset(rt, "GhosttyTerminalScrollViewport", "value")
  const dv = viewDV(rt)
  dv.setUint32(ptr + tagOffset, enumVal(rt, "GhosttyTerminalScrollViewportTag", kind), true)
  if (kind === "DELTA") {
    const deltaOffset = valueOffset + fieldOffset(rt, "GhosttyTerminalScrollViewportValue", "delta")
    dv.setInt32(ptr + deltaOffset, Math.trunc(delta), true)
  }
  check(rt.ex.ghostty_terminal_scroll_viewport(state.terminal, ptr), "scroll_viewport")
}

function readRenderU16(rt, renderState, dataName, scratch) {
  const data = enumVal(rt, "GhosttyRenderStateData", dataName)
  check(rt.ex.ghostty_render_state_get(renderState, data, scratch.scalar), `render_state_get ${dataName}`)
  return readU16(rt, scratch.scalar)
}

function readRenderColor(rt, renderState, dataName, scratch) {
  const data = enumVal(rt, "GhosttyRenderStateData", dataName)
  check(rt.ex.ghostty_render_state_get(renderState, data, scratch.color), `render_state_get ${dataName}`)
  const bytes = viewU8(rt)
  const p = scratch.color
  return [bytes[p], bytes[p + 1], bytes[p + 2]]
}

function readCursorColor(rt, renderState, scratch) {
  const hasData = enumVal(rt, "GhosttyRenderStateData", "COLOR_CURSOR_HAS_VALUE")
  check(rt.ex.ghostty_render_state_get(renderState, hasData, scratch.scalar), "render_state_get COLOR_CURSOR_HAS_VALUE")
  if (viewU8(rt)[scratch.scalar] === 0) return null
  return readRenderColor(rt, renderState, "COLOR_CURSOR", scratch)
}

function readCursor(rt, renderState, scratch) {
  const type = rt.types.GhosttyRenderStateCursor
  const fields = type.fields
  const sizeOffset = fields.size.offset
  writeU32(rt, scratch.cursor + sizeOffset, type.size)
  const data = enumVal(rt, "GhosttyRenderStateData", "CURSOR")
  check(rt.ex.ghostty_render_state_get(renderState, data, scratch.cursor), "render_state_get CURSOR")
  const dv = viewDV(rt)
  const ptr = scratch.cursor
  const style = dv.getUint32(ptr + fields.visual_style.offset, true)
  return {
    x: dv.getUint16(ptr + fields.viewport_x.offset, true),
    y: dv.getUint16(ptr + fields.viewport_y.offset, true),
    visible: dv.getUint8(ptr + fields.visible.offset) !== 0,
    blinking: dv.getUint8(ptr + fields.blinking.offset) !== 0,
    visualStyle: rt.cursorStyleNames.get(style) || "block",
    hasValue: dv.getUint8(ptr + fields.viewport_has_value.offset) !== 0,
  }
}

function readTerminalMeta(rt, terminal, scratch) {
  const ex = rt.ex
  const totalData = enumVal(rt, "GhosttyTerminalData", "TOTAL_ROWS")
  check(ex.ghostty_terminal_get(terminal, totalData, scratch.scalar), "terminal_get TOTAL_ROWS")
  const totalRows = readU32(rt, scratch.scalar)
  const scrollData = enumVal(rt, "GhosttyTerminalData", "SCROLLBACK_ROWS")
  check(ex.ghostty_terminal_get(terminal, scrollData, scratch.scalar), "terminal_get SCROLLBACK_ROWS")
  const scrollbackRows = readU32(rt, scratch.scalar)
  const activeData = enumVal(rt, "GhosttyTerminalData", "VIEWPORT_ACTIVE")
  check(ex.ghostty_terminal_get(terminal, activeData, scratch.scalar), "terminal_get VIEWPORT_ACTIVE")
  const viewportActive = viewU8(rt)[scratch.scalar] !== 0
  return { totalRows, scrollbackRows, viewportActive }
}

function readCellRaw(rt, cells, scratch) {
  const data = enumVal(rt, "GhosttyRenderStateRowCellsData", "RAW")
  const res = rt.ex.ghostty_render_state_row_cells_get(cells, data, scratch.raw)
  if (res !== 0) return { tag: 0, codepoint: 0, wide: 0 }
  const raw = viewDV(rt).getBigUint64(scratch.raw, true)
  const info = rt.cell
  const tag = Number((raw >> BigInt(info.tagLsb)) & ((1n << BigInt(info.tagWidth)) - 1n))
  const codepoint = Number((raw >> BigInt(info.cpLsb)) & ((1n << BigInt(info.cpWidth)) - 1n))
  const wide = Number((raw >> BigInt(info.wideLsb)) & ((1n << BigInt(info.wideWidth)) - 1n))
  return { tag, codepoint, wide }
}

function setGhosttyBuffer(rt, ptr, dataPtr, capacity, length) {
  const dv = viewDV(rt)
  dv.setUint32(ptr + fieldOffset(rt, "GhosttyBuffer", "ptr"), dataPtr, true)
  dv.setUint32(ptr + fieldOffset(rt, "GhosttyBuffer", "cap"), capacity, true)
  dv.setUint32(ptr + fieldOffset(rt, "GhosttyBuffer", "len"), length, true)
}

function readCellGrapheme(rt, cells, scratch) {
  const data = enumVal(rt, "GhosttyRenderStateRowCellsData", "GRAPHEMES_UTF8")
  const buf = scratch.buffer
  const lenOffset = fieldOffset(rt, "GhosttyBuffer", "len")
  setGhosttyBuffer(rt, buf, 0, 0, 0)
  rt.ex.ghostty_render_state_row_cells_get(cells, data, buf)
  const needed = readU32(rt, buf + lenOffset)
  if (needed === 0) return ""
  let tempPtr = 0
  let dataPtr = scratch.glyph
  let capacity = scratch.glyphCap
  if (needed > capacity) {
    tempPtr = alloc(rt, needed)
    dataPtr = tempPtr
    capacity = needed
  }
  try {
    setGhosttyBuffer(rt, buf, dataPtr, capacity, 0)
    const res = rt.ex.ghostty_render_state_row_cells_get(cells, data, buf)
    if (res !== 0) return ""
    const written = readU32(rt, buf + lenOffset)
    if (written === 0) return ""
    return DECODER.decode(viewU8(rt).subarray(dataPtr, dataPtr + written))
  } finally {
    if (tempPtr) free(rt, tempPtr, capacity)
  }
}

function readCellColor(rt, cells, scratch, dataName) {
  const data = enumVal(rt, "GhosttyRenderStateRowCellsData", dataName)
  const res = rt.ex.ghostty_render_state_row_cells_get(cells, data, scratch.color)
  if (res !== 0) return null
  const bytes = viewU8(rt)
  const p = scratch.color
  return [bytes[p], bytes[p + 1], bytes[p + 2]]
}

function readCellStyle(rt, cells, scratch) {
  let flags = 0
  const styleData = enumVal(rt, "GhosttyRenderStateRowCellsData", "STYLE")
  if (rt.ex.ghostty_render_state_row_cells_get(cells, styleData, scratch.style) === 0) {
    flags = viewDV(rt).getUint16(scratch.style + fieldOffset(rt, "GhosttyStyle", "flags"), true)
  }
  const bits = rt.types.GhosttyStyleFlags.bits
  const bit = (name) => {
    const field = bits[name]
    if (!field) return 0
    return (flags >> field.lsb) & ((1 << field.width) - 1)
  }
  return {
    fg: readCellColor(rt, cells, scratch, "FG_COLOR"),
    bg: readCellColor(rt, cells, scratch, "BG_COLOR"),
    bold: bit("bold") !== 0,
    italic: bit("italic") !== 0,
    faint: bit("faint") !== 0,
    inverse: bit("inverse") !== 0,
    invisible: bit("invisible") !== 0,
    strikethrough: bit("strikethrough") !== 0,
    underline: bit("underline") !== 0,
  }
}

function blankCell() {
  return {
    text: " ",
    fg: null,
    bg: null,
    bold: false,
    italic: false,
    underline: false,
    strikethrough: false,
    inverse: false,
    faint: false,
    invisible: false,
    wide: false,
    spacer: false,
  }
}

function readOneCell(rt, cells, scratch) {
  const raw = readCellRaw(rt, cells, scratch)
  const spacer = raw.wide === rt.cellWide.SPACER_TAIL || raw.wide === rt.cellWide.SPACER_HEAD
  const wide = raw.wide === rt.cellWide.WIDE
  const blank = spacer || (raw.tag === rt.contentTags.CODEPOINT && raw.codepoint === 0)
  let text = " "
  if (!blank) {
    const grapheme = readCellGrapheme(rt, cells, scratch)
    if (grapheme !== "") text = grapheme
  }
  const style = readCellStyle(rt, cells, scratch)
  return {
    text,
    fg: style.fg,
    bg: style.bg,
    bold: style.bold,
    italic: style.italic,
    underline: style.underline,
    strikethrough: style.strikethrough,
    inverse: style.inverse,
    faint: style.faint,
    invisible: style.invisible,
    wide,
    spacer,
  }
}

function readRow(rt, state, cols) {
  const scratch = state.scratch
  const rowData = enumVal(rt, "GhosttyRenderStateRowData", "CELLS")
  check(rt.ex.ghostty_render_state_row_get(state.iterator, rowData, scratch.cellsPtr), "row_get CELLS")
  const cellsHandle = readU32(rt, scratch.cellsPtr)
  const cells = []
  while (rt.ex.ghostty_render_state_row_cells_next(cellsHandle)) {
    cells.push(readOneCell(rt, cellsHandle, scratch))
  }
  while (cells.length < cols) cells.push(blankCell())
  if (cells.length > cols) cells.length = cols
  return { cells }
}

function readLines(rt, state, cols) {
  const lines = []
  while (rt.ex.ghostty_render_state_row_iterator_next(state.iterator)) {
    lines.push(readRow(rt, state, cols))
  }
  while (lines.length < state.rows) lines.push({ cells: Array.from({ length: cols }, () => blankCell()) })
  if (lines.length > state.rows) lines.length = state.rows
  return lines
}

function snapshotTerminal(rt, state) {
  const ex = rt.ex
  const scratch = state.scratch
  const renderState = scratch.renderState
  check(ex.ghostty_render_state_update(renderState, state.terminal), "render_state_update")
  const cols = readRenderU16(rt, renderState, "COLS", scratch)
  const rows = readRenderU16(rt, renderState, "ROWS", scratch)
  const iterData = enumVal(rt, "GhosttyRenderStateData", "ROW_ITERATOR")
  check(ex.ghostty_render_state_get(renderState, iterData, scratch.iterPtr), "render_state_get ROW_ITERATOR")
  state.iterator = readU32(rt, scratch.iterPtr)
  state.cols = cols
  state.rows = rows
  const defaultBg = readRenderColor(rt, renderState, "COLOR_BACKGROUND", scratch)
  const defaultFg = readRenderColor(rt, renderState, "COLOR_FOREGROUND", scratch)
  const cursorColor = readCursorColor(rt, renderState, scratch) || defaultFg
  const cursor = readCursor(rt, renderState, scratch)
  const lines = readLines(rt, state, cols)
  const meta = readTerminalMeta(rt, state.terminal, scratch)
  return {
    cols,
    rows,
    cursor,
    defaultFg,
    defaultBg,
    cursorColor,
    lines,
    totalRows: meta.totalRows,
    scrollbackRows: meta.scrollbackRows,
    viewportActive: meta.viewportActive,
  }
}

function isModifierCode(code) {
  return MODIFIER_CODES.has(code)
}

function keyNameForCode(code) {
  if (typeof code !== "string" || code === "") return ""
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return "DIGIT_" + code.slice(5)
  if (/^Numpad[0-9]$/.test(code)) return "NUMPAD_" + code.slice(6)
  if (/^F([1-9]|1[0-9]|2[0-5])$/.test(code)) return code
  return code
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toUpperCase()
}

function modsForEvent(event) {
  let mods = 0
  if (event.shiftKey) mods |= 1
  if (event.ctrlKey) mods |= 2
  if (event.altKey) mods |= 4
  if (event.metaKey) mods |= 8
  return mods
}

function unshiftedCodepointFor(event) {
  const code = typeof event.code === "string" ? event.code : ""
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase().codePointAt(0)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5).codePointAt(0)
  if (code === "Space") return 32
  const symbols = {
    Backquote: "`",
    Minus: "-",
    Equal: "=",
    BracketLeft: "[",
    BracketRight: "]",
    Backslash: "\\",
    Semicolon: ";",
    Quote: "'",
    Comma: ",",
    Period: ".",
    Slash: "/",
  }
  if (Object.prototype.hasOwnProperty.call(symbols, code)) return symbols[code].codePointAt(0)
  const key = typeof event.key === "string" ? event.key : ""
  const points = Array.from(key)
  if (points.length !== 1) return 0
  const cp = points[0].codePointAt(0)
  return cp >= 32 && cp !== 127 ? cp : 0
}

function keyUtf8For(event) {
  const key = typeof event.key === "string" ? event.key : ""
  const points = Array.from(key)
  if (points.length !== 1) return ""
  const cp = points[0].codePointAt(0)
  if (cp < 32 || cp === 127) return ""
  return key
}

function writeGhosttyString(rt, structPtr, dataPtr, byteLen) {
  const ptrOffset = fieldOffset(rt, "GhosttyString", "ptr")
  const lenOffset = fieldOffset(rt, "GhosttyString", "len")
  writeU32(rt, structPtr + ptrOffset, dataPtr)
  writeU32(rt, structPtr + lenOffset, byteLen)
}

function encodeKeyEvent(rt, state, eventLike) {
  const event = eventLike && typeof eventLike === "object" ? eventLike : {}
  const code = typeof event.code === "string" ? event.code : ""
  if (isModifierCode(code)) return new Uint8Array(0)
  const keyValues = rt.types.GhosttyKey && rt.types.GhosttyKey.values
  if (!keyValues) return new Uint8Array(0)
  const keyName = keyNameForCode(code)
  const keyVal = keyName !== "" && keyValues[keyName] !== undefined ? keyValues[keyName] : keyValues.UNIDENTIFIED
  const utf8 = keyUtf8For(event)
  if (keyVal === keyValues.UNIDENTIFIED && utf8 === "") return new Uint8Array(0)
  const actionName = event.repeat ? "REPEAT" : "PRESS"
  const actionVal = enumVal(rt, "GhosttyKeyAction", actionName)
  const ex = rt.ex
  if (ex.ghostty_key_encoder_set_from_terminal(state.encoder, state.terminal) !== 0) return new Uint8Array(0)
  const slot = allocOpaqueSlot(rt)
  let keyEvent = 0
  try {
    if (ex.ghostty_key_event_new(0, slot) !== 0) return new Uint8Array(0)
    keyEvent = ex.ghostty_wasm_take_opaque(slot)
  } finally {
    freeOpaqueSlot(rt, slot)
  }
  let utf8Ptr = 0
  let utf8Len = 0
  let strPtr = 0
  let bufPtr = 0
  let bufLen = 0
  try {
    ex.ghostty_key_event_set_action(keyEvent, actionVal)
    ex.ghostty_key_event_set_key(keyEvent, keyVal)
    ex.ghostty_key_event_set_mods(keyEvent, modsForEvent(event))
    if (utf8 !== "") {
      const bytes = ENCODER.encode(utf8)
      utf8Len = bytes.length
      utf8Ptr = alloc(rt, utf8Len)
      viewU8(rt).set(bytes, utf8Ptr)
      strPtr = alloc(rt, rt.types.GhosttyString.size)
      writeGhosttyString(rt, strPtr, utf8Ptr, utf8Len)
      ex.ghostty_key_event_set_utf8(keyEvent, strPtr)
    }
    const codepoint = unshiftedCodepointFor(event)
    if (codepoint !== 0) ex.ghostty_key_event_set_unshifted_codepoint(keyEvent, codepoint)
    const outPtr = state.scratch.scalar
    ex.ghostty_key_encoder_encode(state.encoder, keyEvent, 0, 0, outPtr)
    const needed = readUsize(rt, outPtr)
    if (needed === 0) return new Uint8Array(0)
    bufLen = needed
    bufPtr = alloc(rt, needed)
    if (ex.ghostty_key_encoder_encode(state.encoder, keyEvent, bufPtr, needed, outPtr) !== 0) {
      return new Uint8Array(0)
    }
    const written = readUsize(rt, outPtr)
    return viewU8(rt).slice(bufPtr, bufPtr + written)
  } finally {
    free(rt, bufPtr, bufLen)
    free(rt, strPtr, rt.types.GhosttyString.size)
    free(rt, utf8Ptr, utf8Len)
    ex.ghostty_key_event_free(keyEvent)
  }
}

function bracketedPasteEnabled(rt, state) {
  const cfg = state.scratch.mode
  const modeOffset = fieldOffset(rt, "GhosttyTerminalModeConfig", "mode")
  const valueOffset = fieldOffset(rt, "GhosttyTerminalModeConfig", "value")
  const dv = viewDV(rt)
  dv.setUint16(cfg + modeOffset, MODE_BRACKETED_PASTE, true)
  dv.setUint8(cfg + valueOffset, 0)
  const data = enumVal(rt, "GhosttyTerminalData", "MODE")
  if (rt.ex.ghostty_terminal_get(state.terminal, data, cfg) !== 0) return false
  return viewU8(rt)[cfg + valueOffset] !== 0
}

function encodePasteText(rt, state, text) {
  const source = String(text === undefined || text === null ? "" : text)
  if (source === "") return new Uint8Array(0)
  const bracketed = bracketedPasteEnabled(rt, state)
  const original = ENCODER.encode(source)
  const ex = rt.ex
  const outWritten = state.scratch.scalar
  const success = enumVal(rt, "GhosttyResult", "SUCCESS")
  const noSpace = enumVal(rt, "GhosttyResult", "OUT_OF_SPACE")
  let dataPtr = 0
  let dataLen = 0
  let outPtr = 0
  let outCap = 0
  try {
    dataLen = original.length
    dataPtr = alloc(rt, dataLen)
    viewU8(rt).set(original, dataPtr)
    outCap = dataLen + 16
    outPtr = alloc(rt, outCap)
    let result = ex.ghostty_paste_encode(dataPtr, dataLen, bracketed, outPtr, outCap, outWritten)
    if (result === noSpace) {
      const needed = readUsize(rt, outWritten)
      free(rt, outPtr, outCap)
      outCap = needed > 0 ? needed : dataLen + 16
      outPtr = alloc(rt, outCap)
      free(rt, dataPtr, dataLen)
      dataPtr = alloc(rt, dataLen)
      viewU8(rt).set(original, dataPtr)
      result = ex.ghostty_paste_encode(dataPtr, dataLen, bracketed, outPtr, outCap, outWritten)
    }
    if (result !== success) return new Uint8Array(0)
    const written = readUsize(rt, outWritten)
    if (written === 0) return new Uint8Array(0)
    return viewU8(rt).slice(outPtr, outPtr + written)
  } finally {
    free(rt, outPtr, outCap)
    free(rt, dataPtr, dataLen)
  }
}

function disposeState(rt, state) {
  if (state.scratch) {
    disposeScratch(rt, state.scratch)
    state.scratch = null
  }
  if (state.encoder) {
    rt.ex.ghostty_key_encoder_free(state.encoder)
    state.encoder = 0
  }
  if (state.terminal) {
    rt.ex.ghostty_terminal_free(state.terminal)
    state.terminal = 0
  }
}

export async function createGhosttyTerminal(options) {
  if (typeof WebAssembly === "undefined") throw new Error("WebAssembly is unavailable")
  const config = options && typeof options === "object" ? options : {}
  const bytes = await loadWasmBytes(config)
  const { instance } = await WebAssembly.instantiate(bytes, { env: { log: () => {} } })
  const rt = buildRuntime(instance)
  const cols = Number.isFinite(Number(config.cols)) ? Math.max(1, Math.min(65535, Math.trunc(Number(config.cols)))) : 80
  const rows = Number.isFinite(Number(config.rows)) ? Math.max(1, Math.min(65535, Math.trunc(Number(config.rows)))) : 24
  const terminal = createTerminalHandle(rt, cols, rows)
  const encoder = createEncoderHandle(rt)
  const scratch = createScratch(rt)
  const state = {
    terminal,
    encoder,
    scratch,
    cols,
    rows,
    iterator: scratch.iterator,
    disposed: false,
  }
  return {
    write(input) {
      if (state.disposed) return
      writeTerminal(rt, state, input)
    },
    resize(nextCols, nextRows, cellWidthPx, cellHeightPx) {
      if (state.disposed) return
      resizeTerminal(rt, state, nextCols, nextRows, cellWidthPx, cellHeightPx)
    },
    snapshot() {
      if (state.disposed) throw new Error("terminal disposed")
      return snapshotTerminal(rt, state)
    },
    scrollBy(delta) {
      if (state.disposed) return
      const amount = Number(delta)
      if (!Number.isFinite(amount) || amount === 0) return
      scrollTerminal(rt, state, "DELTA", amount)
    },
    scrollToBottom() {
      if (state.disposed) return
      scrollTerminal(rt, state, "BOTTOM")
    },
    scrollToTop() {
      if (state.disposed) return
      scrollTerminal(rt, state, "TOP")
    },
    encodeKey(eventLike) {
      if (state.disposed) return new Uint8Array(0)
      return encodeKeyEvent(rt, state, eventLike)
    },
    encodePaste(text) {
      if (state.disposed) return new Uint8Array(0)
      return encodePasteText(rt, state, text)
    },
    dispose() {
      if (state.disposed) return
      state.disposed = true
      disposeState(rt, state)
    },
  }
}
