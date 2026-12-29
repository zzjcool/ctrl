import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
const { createGhosttyTerminal } = (await import(new URL("../../src/web/public/terminal-ghostty.js", import.meta.url).href)) as {
  createGhosttyTerminal: (options: { wasmBytes: Uint8Array; cols?: number; rows?: number }) => Promise<any>
}

const wasmPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/web/public/vendor/ghostty/ghostty-vt.wasm")
const wasmBytes = new Uint8Array(readFileSync(wasmPath))
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function bytesOf(text: string) {
  return encoder.encode(text)
}

async function makeCore(cols = 40, rows = 8): Promise<any> {
  return createGhosttyTerminal({ wasmBytes, cols, rows })
}

function lineText(line: any): string {
  return line.cells.filter((cell: any) => !cell.spacer).map((cell: any) => cell.text).join("").trimEnd()
}

test("feeds hello and colored red output, reports default colors and cursor", async () => {
  const core = await makeCore(40, 8)
  try {
    core.write(bytesOf("hello\r\n\x1b[31mred\x1b[0m"))
    const snap = core.snapshot()
    assert.equal(snap.cols, 40)
    assert.equal(snap.rows, 8)
    assert.equal(lineText(snap.lines[0]), "hello")
    assert.equal(lineText(snap.lines[1]), "red")
    assert.deepEqual(snap.lines[0].cells[0].fg, null)
    assert.deepEqual(snap.lines[1].cells[0].fg, [204, 102, 102])
    assert.deepEqual(snap.defaultFg, [255, 255, 255])
    assert.deepEqual(snap.defaultBg, [0, 0, 0])
    assert.equal(snap.cursor.x, 3)
    assert.equal(snap.cursor.y, 1)
    assert.equal(snap.cursor.visible, true)
    assert.equal(snap.cursor.hasValue, true)
  } finally {
    core.dispose()
  }
})

test("reports bold underline inverse flags and clears the screen", async () => {
  const core = await makeCore(20, 4)
  try {
    core.write(bytesOf("\x1b[1;4;7mX\x1b[0m"))
    let snap = core.snapshot()
    const cell = snap.lines[0].cells[0]
    assert.equal(cell.text, "X")
    assert.equal(cell.bold, true)
    assert.equal(cell.underline, true)
    assert.equal(cell.inverse, true)
    assert.equal(cell.italic, false)
    core.write(bytesOf("\x1b[2J\x1b[H"))
    snap = core.snapshot()
    assert.equal(lineText(snap.lines[0]), "")
    const cleared = snap.lines[0].cells[0]
    assert.equal(cleared.text, " ")
    assert.equal(cleared.bold, false)
    assert.equal(cleared.inverse, false)
    assert.equal(snap.cursor.x, 0)
    assert.equal(snap.cursor.y, 0)
  } finally {
    core.dispose()
  }
})

test("resizes the terminal and reports new dimensions", async () => {
  const core = await makeCore(80, 24)
  try {
    core.write(bytesOf("resize"))
    core.resize(40, 12, 8, 16)
    const snap = core.snapshot()
    assert.equal(snap.cols, 40)
    assert.equal(snap.rows, 12)
    assert.equal(snap.lines.length, 12)
    assert.equal(lineText(snap.lines[0]), "resize")
  } finally {
    core.dispose()
  }
})

test("scrolls through scrollback and returns to bottom", async () => {
  const core = await makeCore(20, 4)
  try {
    const payload = Array.from({ length: 30 }, (_, index) => `line${index}`).join("\r\n") + "\r\n"
    core.write(bytesOf(payload))
    let snap = core.snapshot()
    assert.ok(snap.totalRows > snap.rows)
    assert.ok(snap.scrollbackRows > 0)
    assert.equal(snap.viewportActive, true)
    const bottomTop = lineText(snap.lines[0])
    core.scrollBy(-5)
    snap = core.snapshot()
    assert.equal(snap.viewportActive, false)
    const scrolledTop = lineText(snap.lines[0])
    assert.notEqual(scrolledTop, bottomTop)
    core.scrollToTop()
    snap = core.snapshot()
    assert.equal(snap.viewportActive, false)
    assert.equal(lineText(snap.lines[0]), "line0")
    core.scrollToBottom()
    snap = core.snapshot()
    assert.equal(snap.viewportActive, true)
    assert.equal(lineText(snap.lines[0]), bottomTop)
  } finally {
    core.dispose()
  }
})

test("keeps wide Chinese and emoji cells aligned with spacer cells", async () => {
  const core = await makeCore(12, 2)
  try {
    core.write(bytesOf("a你😀b"))
    const snap = core.snapshot()
    const cells = snap.lines[0].cells
    assert.equal(cells.length, 12)
    assert.equal(cells[0].text, "a")
    assert.equal(cells[1].text, "你")
    assert.equal(cells[1].wide, true)
    assert.equal(cells[1].spacer, false)
    assert.equal(cells[2].spacer, true)
    assert.equal(cells[3].text, "😀")
    assert.equal(cells[3].wide, true)
    assert.equal(cells[4].spacer, true)
    assert.equal(cells[5].text, "b")
    assert.equal(cells[5].wide, false)
    assert.equal(snap.cursor.x, 6)
  } finally {
    core.dispose()
  }
})

test("encodes control keys, navigation keys and modifier keys", async () => {
  const core = await makeCore(40, 8)
  try {
    assert.deepEqual(Array.from(core.encodeKey({ code: "KeyC", key: "c", ctrlKey: true })), [3])
    assert.deepEqual(Array.from(core.encodeKey({ code: "KeyD", key: "d", ctrlKey: true })), [4])
    assert.deepEqual(Array.from(core.encodeKey({ code: "KeyL", key: "l", ctrlKey: true })), [12])
    assert.deepEqual(Array.from(core.encodeKey({ code: "Enter", key: "Enter" })), [13])
    assert.deepEqual(Array.from(core.encodeKey({ code: "Backspace", key: "Backspace" })), [127])
    assert.deepEqual(Array.from(core.encodeKey({ code: "Tab", key: "Tab" })), [9])
    assert.deepEqual(Array.from(core.encodeKey({ code: "ArrowUp", key: "ArrowUp" })), [27, 91, 65])
    assert.deepEqual(Array.from(core.encodeKey({ code: "ShiftLeft", key: "Shift", shiftKey: true })), [])
    assert.deepEqual(Array.from(core.encodeKey({ code: "KeyA", key: "A", shiftKey: true })), [65])
    core.write(bytesOf("\x1b[?1h"))
    assert.deepEqual(Array.from(core.encodeKey({ code: "ArrowUp", key: "ArrowUp" })), [27, 79, 65])
  } finally {
    core.dispose()
  }
})

test("encodes plain and bracketed paste text", async () => {
  const core = await makeCore(40, 8)
  try {
    assert.equal(decoder.decode(core.encodePaste("hello")), "hello")
    assert.equal(decoder.decode(core.encodePaste("a\nb")), "a\rb")
    assert.equal(core.encodePaste("").length, 0)
    core.write(bytesOf("\x1b[?2004h"))
    assert.equal(decoder.decode(core.encodePaste("hello")), "\x1b[200~hello\x1b[201~")
    assert.equal(decoder.decode(core.encodePaste("a\nb")), "\x1b[200~a\nb\x1b[201~")
    core.write(bytesOf("\x1b[?2004l"))
    assert.equal(decoder.decode(core.encodePaste("hello")), "hello")
  } finally {
    core.dispose()
  }
})

test("dispose is idempotent and later calls do not crash", async () => {
  const core = await makeCore(20, 4)
  core.dispose()
  assert.doesNotThrow(() => core.dispose())
  assert.doesNotThrow(() => core.write(bytesOf("after")))
  assert.deepEqual(Array.from(core.encodeKey({ code: "Enter", key: "Enter" })), [])
  assert.deepEqual(Array.from(core.encodePaste("after")), [])
})
