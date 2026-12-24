import assert from "node:assert/strict"
import { test } from "node:test"
import {
  __resetAttachments,
  addAttachment,
  attachmentList,
  composeMessage,
  composeMessageExact,
  pasteBlocks,
  setAttachChange,
  setPasteFormatter,
  setQuoteFormatter,
  takeAttachments,
  putAttachments,
} from "../../src/web/public/composer-attach.js"
import {
  PASTE_COLLAPSE_CHARS,
  PASTE_COLLAPSE_LINES,
  PASTE_DRAFT_KEY,
  adjustBlockAnchors,
  createComposerPaste,
  encodeDraft,
  parseDraft,
  pasteCharCount,
  pasteLineCount,
  pasteMeta,
  pastePreview,
  readStoredDraft,
  resolvePasteText,
  shouldCollapsePaste,
  writeStoredDraft,
} from "../../src/web/public/composer-paste.js"

function storageFake(initial: any = ""): any {
  const map = new Map()
  if (initial !== "") map.set(PASTE_DRAFT_KEY, initial)
  return {
    getItem: (key: any) => (map.has(key) ? map.get(key) : null),
    setItem: (key: any, value: any) => {
      map.set(key, String(value))
    },
    removeItem: (key: any) => {
      map.delete(key)
    },
    raw: () => map.get(PASTE_DRAFT_KEY) ?? null,
  }
}

function classApi(classes: Set<string>): any {
  return {
    add: (...names: any[]) => {
      for (const name of names) classes.add(name)
    },
    remove: (...names: any[]) => {
      for (const name of names) classes.delete(name)
    },
    contains: (name: any) => classes.has(name),
    toggle: (name: any, force: any) => {
      const next = force === undefined ? !classes.has(name) : Boolean(force)
      if (next) classes.add(name)
      else classes.delete(name)
      return next
    },
  }
}

function eventApi(node: any, listeners: Map<string, any[]>): any {
  return {
    addEventListener: (type: any, run: any) => {
      const list = listeners.get(type) ?? []
      list.push(run)
      listeners.set(type, list)
    },
    dispatch: (type: any, event: any = {}) => {
      let prevented = false
      let stopped = false
      const full: any = {
        type,
        isComposing: false,
        preventDefault: () => {
          prevented = true
        },
        stopPropagation: () => {
          stopped = true
        },
        stopImmediatePropagation: () => {
          stopped = true
        },
        ...event,
      }
      for (const run of listeners.get(type) ?? []) {
        if (stopped) break
        run(full)
      }
      return { event: full, prevented, stopped }
    },
    focus: () => {
      node.focused = true
      const globals: any = globalThis
      if (globals.document) globals.document.activeElement = node
    },
  }
}

function attrApi(attrs: Map<string, string>): any {
  return {
    setAttribute: (name: any, value: any) => {
      attrs.set(name, String(value))
    },
    getAttribute: (name: any) => attrs.get(name) ?? null,
  }
}

function childApi(node: any): any {
  return {
    children: [],
    append: (...nodes: any[]) => {
      for (const child of nodes) node.children.push(child)
    },
    appendChild: (child: any) => {
      node.children.push(child)
      return child
    },
    replaceChildren: (...nodes: any[]) => {
      node.children = [...nodes]
    },
    contains: (other: any) => {
      if (other === node) return true
      return node.children.some((child: any) => child && typeof child.contains === "function" && child.contains(other))
    },
    querySelector: (selector: any) => {
      const name = String(selector).replace(/^\./u, "")
      for (const child of node.children) {
        if (child && child.classList && child.classList.contains(name)) return child
        if (child && typeof child.querySelector === "function") {
          const found = child.querySelector(selector)
          if (found) return found
        }
      }
      return null
    },
  }
}

function makeNode(tag: any = "div"): any {
  const listeners = new Map()
  const classes = new Set<string>()
  const attrs = new Map()
  const node: any = {
    tagName: String(tag).toUpperCase(),
    dataset: {},
    hidden: false,
    textContent: "",
    innerHTML: "",
    title: "",
    type: "",
    id: "",
    style: {},
    focused: false,
    get className() {
      return [...classes].join(" ")
    },
    set className(value) {
      classes.clear()
      for (const part of String(value ?? "").split(/\s+/u)) if (part !== "") classes.add(part)
    },
    classList: classApi(classes),
  }
  Object.assign(node, eventApi(node, listeners), attrApi(attrs), childApi(node))
  return node
}

function makeInput(value: any = ""): any {
  const listeners = new Map()
  const input: any = {
    value,
    selectionStart: value.length,
    selectionEnd: value.length,
    focusCalls: 0,
    blurCalls: 0,
    addEventListener: (type: any, run: any) => {
      const list: any[] = listeners.get(type) ?? []
      list.push(run)
      listeners.set(type, list)
    },
    dispatch: (type: any, event: any = {}) => {
      let prevented = false
      let stopped = false
      const full: any = {
        type,
        isComposing: false,
        preventDefault: () => {
          prevented = true
        },
        stopPropagation: () => {
          stopped = true
        },
        stopImmediatePropagation: () => {
          stopped = true
        },
        ...event,
      }
      for (const run of (listeners.get(type) ?? []) as any[]) {
        if (stopped) break
        run(full)
      }
      return { event: full, prevented, stopped }
    },
    setRangeText: (text: any, start: any, end: any, mode: any) => {
      const from = Number.isFinite(start) ? start : input.selectionStart
      const to = Number.isFinite(end) ? end : input.selectionEnd
      input.value = `${input.value.slice(0, from)}${text}${input.value.slice(to)}`
      const caret = mode === "end" ? from + text.length : from
      input.selectionStart = caret
      input.selectionEnd = caret
    },
    setSelectionRange: (start: any, end: any) => {
      input.selectionStart = start
      input.selectionEnd = end
    },
    focus: () => {
      input.focusCalls += 1
      const globals: any = globalThis
      if (globals.document) globals.document.activeElement = input
    },
    blur: () => {
      input.blurCalls += 1
    },
  }
  return input
}

function pasteEvent(text: any): any {
  const data = {
    files: [],
    items: [],
    types: ["text/plain"],
    getData: (kind: any) => (kind === "text/plain" ? text : ""),
  }
  return { clipboardData: data }
}

function beforeInputEvent(text: any): any {
  const data = {
    files: [],
    items: [],
    types: ["text/plain"],
    getData: (kind: any) => (kind === "text/plain" ? text : ""),
  }
  return { inputType: "insertFromPaste", data, dataTransfer: data }
}

function installDocument(input: any, box: any): any {
  const ids = new Map([
    ["composer-attach", box],
    ["input", input],
  ])
  const doc: any = {
    activeElement: input,
    createElement: (tag: any) => makeNode(tag),
    getElementById: (id: any) => ids.get(id) ?? null,
  }
  const globals: any = globalThis
  globals.document = doc
  return doc
}

function findClass(root: any, name: any): any[] {
  const found: any[] = []
  for (const child of root.children || []) {
    if (child.classList && child.classList.contains(name)) found.push(child)
    found.push(...findClass(child, name))
  }
  return found
}

function textClass(root: any, name: any): string {
  return String(findClass(root, name)[0]?.textContent ?? "")
}

function childClass(root: any, name: any): any {
  return findClass(root, name)[0] ?? null
}

function controllerSetup(initial: any = "", storage: any = storageFake()): any {
  __resetAttachments()
  const doc = installDocument(null, null)
  const box = makeNode("div")
  box.hidden = true
  box.id = "composer-attach"
  const input = makeInput(initial)
  doc.getElementById = (id: any) => (id === "composer-attach" ? box : id === "input" ? input : null)
  doc.activeElement = input
  const events: any[] = []
  let controller: any = null
  setAttachChange((count: any) => {
    events.push(["attach", count])
    if (controller) controller.flush()
  })
  controller = createComposerPaste({
    input,
    storage,
    hooks: {
      captureAttachments: () => attachmentList(),
      onTextReplaced: () => events.push(["text"]),
      captureQuotes: () => [{ kind: "focus", id: "foc-1" }],
      restoreQuotes: (quotes: any) => events.push(["quotes", quotes]),
      onRestored: () => events.push(["restored"]),
    },
  })
  controller.mount()
  return { doc, input, box, controller, storage, events }
}

function pasteChip(box: any, index: any = 0): any {
  return findClass(box, "composer-chip-paste")[index]
}

const LONG = "长文本内容测试 😀 <>&\"'\n".repeat(40) + "THE-END"

test("the paste threshold splits short puffs from long dumps by characters or lines", () => {
  assert.equal(PASTE_COLLAPSE_CHARS, 600)
  assert.equal(PASTE_COLLAPSE_LINES, 8)
  assert.equal(shouldCollapsePaste(""), false)
  assert.equal(shouldCollapsePaste("短文本"), false)
  assert.equal(shouldCollapsePaste("a".repeat(600)), false, "exactly 600 characters stays in the field")
  assert.equal(shouldCollapsePaste("a".repeat(601)), true, "one past the character ceiling folds")
  assert.equal(shouldCollapsePaste(Array.from({ length: 8 }, (_, index) => `line${index}`).join("\n")), false)
  assert.equal(shouldCollapsePaste(Array.from({ length: 9 }, (_, index) => `line${index}`).join("\n")), true)
  assert.equal(shouldCollapsePaste("a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni"), true, "CRLF counts as one break")
  assert.equal(shouldCollapsePaste(" ".repeat(601)), true, "a long blank dump is still a block")
  assert.equal(shouldCollapsePaste(null), false)
  assert.equal(pasteCharCount("a😀b"), 3)
  assert.equal(pasteLineCount("a\r\nb\rc\nd"), 4)
})

test("the block preview and meta stay compact and name the exact measure", () => {
  assert.equal(pastePreview("第一行\n第二行"), "第一行 第二行")
  assert.equal(pastePreview(" ".repeat(20)), "空白文本")
  assert.equal(pastePreview("x".repeat(80)).endsWith("…"), true)
  assert.equal([...pastePreview("x".repeat(80))].length, 56)
  assert.equal(pasteMeta("你好\n世界"), "5 字 · 2 行")
})

test("anchors ride insertions and deletions without crossing or inventing text", () => {
  const blocks = [{ id: "a", text: "A", at: 2, order: 1 }]
  assert.equal(adjustBlockAnchors("abcd", "abXcd", blocks)[0].at, 2)
  assert.equal(adjustBlockAnchors("abcd", "aXbcd", blocks)[0].at, 3)
  assert.equal(adjustBlockAnchors("abcd", "abcXd", blocks)[0].at, 2)
  assert.equal(adjustBlockAnchors("abcd", "acd", blocks)[0].at, 1)
  assert.equal(adjustBlockAnchors("abcd", "aXcd", blocks)[0].at, 2)
  assert.equal(adjustBlockAnchors("abcd", "ad", blocks)[0].at, 1)
  assert.equal(adjustBlockAnchors("abcd", "cd", blocks)[0].at, 0)
  assert.equal(adjustBlockAnchors("", "abc", [{ id: "b", text: "B", at: 0, order: 1 }])[0].at, 0)
  assert.equal(adjustBlockAnchors("abc", "", [{ id: "b", text: "B", at: 2, order: 1 }])[0].at, 0)
  assert.equal(adjustBlockAnchors("abcd", "abXcd", [{ id: "a", text: "A", at: 4, order: 1 }])[0].at, 5)
  assert.equal(blocks[0].at, 2, "the input list is not mutated")
})

test("resolving blocks preserves the exact source bytes and anchor order", () => {
  const text = "12345"
  const long = "第一行\n\n  空白\t保留\t😀 <>&\"'\r\n末行  "
  assert.equal(resolvePasteText("AB", [{ id: "1", text: long, at: 1, order: 1 }]), `A${long}B`)
  assert.equal(resolvePasteText("", [{ id: "1", text: long, at: 0, order: 1 }]), long)
  assert.equal(resolvePasteText(text, [{ id: "1", text: "X", at: 99, order: 1 }]), `${text}X`)
  assert.equal(
    resolvePasteText("abcd", [
      { id: "2", text: "TWO", at: 2, order: 2 },
      { id: "1", text: "ONE", at: 2, order: 1 },
      { id: "3", text: "START", at: 0, order: 3 },
    ]),
    "STARTabONETWOcd",
  )
  const huge = "超大文本".repeat(5000) + "\n" + "x".repeat(5000)
  assert.equal(resolvePasteText("前缀", [{ id: "1", text: huge, at: 0, order: 1 }]), `${huge}前缀`)
  assert.equal(resolvePasteText("无块", []), "无块")
})

test("the draft encoding round-trips unified items and legacy blocks", () => {
  const items: any[] = [
    { kind: "image", path: "/m/shot.png", bytes: 2048 },
    { kind: "paste", id: "paste-1", text: "第二块\n内容", at: 1, order: 1 },
    { kind: "file", path: "/m/notes.md", bytes: 33 },
    { kind: "paste", id: "paste-2", text: LONG, at: 3, order: 2 },
  ]
  const quotes = [{ kind: "focus", id: "foc-9", display: "@focus 【x】" }]
  const raw = encodeDraft("前缀文本", items, quotes)
  const parsed = parseDraft(raw)
  assert.ok(parsed)
  assert.equal(parsed.text, "前缀文本")
  assert.deepEqual(parsed.items, items)
  assert.deepEqual(
    parsed.blocks.map((block: any) => [block.id, block.at, block.order, block.text]),
    [
      ["paste-1", 1, 1, "第二块\n内容"],
      ["paste-2", 3, 2, LONG],
    ],
  )
  assert.deepEqual(parsed.quotes, quotes)
  assert.equal(parseDraft(""), null)
  assert.equal(parseDraft("not json"), null)
  assert.equal(parseDraft(JSON.stringify({ v: 99, text: "a", items: [] })), null)
  const legacy = parseDraft(JSON.stringify({ v: 1, text: "abcd", blocks: [{ id: "bad id!", text: "A", at: 99, order: 2 }] }))
  assert.ok(legacy)
  const legacyFirst: any = legacy.items[0]
  assert.equal(legacyFirst.kind, "paste")
  assert.equal(legacyFirst.at, 4)
  assert.equal(legacy.blocks.length, 1)
  const repaired = parseDraft(
    JSON.stringify({
      v: 2,
      text: "abcd",
      items: [{ kind: "paste", id: "bad id!", text: "B", at: -5, order: 1 }, { kind: "file", path: "/m/a.txt", bytes: 2 }],
    }),
  )
  assert.ok(repaired)
  const repairedFirst: any = repaired.items[0]
  assert.equal(repairedFirst.at, 0)
  assert.match(repairedFirst.id, /^paste-restored-/u)
  assert.equal(repaired.items[1].kind, "file")
})

test("draft storage survives blocked storage and removes the key when empty", () => {
  const storage = storageFake()
  assert.equal(writeStoredDraft(storage, "abc", []), true)
  assert.equal(JSON.parse(storage.raw()).text, "abc")
  assert.equal(writeStoredDraft(storage, "", []), true)
  assert.equal(storage.raw(), null, "an empty field leaves no stale draft")
  assert.equal(writeStoredDraft(null, "a", []), false)
  const blocked = {
    getItem: () => {
      throw new Error("blocked")
    },
    setItem: () => {
      throw new Error("blocked")
    },
    removeItem: () => {
      throw new Error("blocked")
    },
  }
  assert.equal(readStoredDraft(blocked), null)
  assert.equal(writeStoredDraft(blocked, "a", []), false)
})

test("pasted text joins one unified chip strip with preview metadata and no old overlay", () => {
  const { input, box, controller } = controllerSetup("前缀文本")
  input.setSelectionRange(2, 2)
  input.dispatch("paste", pasteEvent(LONG))
  addAttachment({ path: "/m/shot.png", kind: "image", bytes: 2048 })
  addAttachment({ path: "/m/notes.md", kind: "file", bytes: 33 })
  assert.equal(box.hidden, false)
  assert.equal(attachmentList().map((item: any) => item.kind).join(","), "paste,image,file")
  assert.equal(findClass(box, "paste-block").length, 0)
  assert.equal(findClass(box, "composer-chip").length, 3)
  const chip = pasteChip(box)
  assert.equal(chip.classList.contains("composer-chip"), true)
  assert.equal(chip.classList.contains("user-file"), true)
  assert.equal(chip.dataset.kind, "paste")
  assert.equal(chip.dataset.previewKind, "paste")
  assert.equal(textClass(chip, "composer-chip-text"), pastePreview(LONG))
  assert.equal(textClass(chip, "composer-chip-size"), pasteMeta(LONG))
  const main = childClass(chip, "composer-chip-main")
  assert.equal(main.getAttribute("data-preview-kind"), "paste")
  assert.equal(main.getAttribute("data-preview-text"), LONG)
  assert.equal(main.getAttribute("data-preview-meta"), pasteMeta(LONG))
  assert.match(main.getAttribute("data-preview-title"), /^粘贴文本 · /u)
  assert.match(main.getAttribute("aria-label"), /预览 粘贴文本/u)
  assert.equal(childClass(chip, "composer-chip-x").getAttribute("aria-label"), "移除粘贴文本块 1")
  assert.equal(controller.resolveText(input.value), `前缀${LONG}文本`)
  assert.equal(input.value, "前缀文本")
  assert.equal(input.selectionStart, 2)
  assert.equal(input.focusCalls, 0)
})

test("removing one unified chip leaves every other attachment and the field intact", () => {
  const { input, box, doc } = controllerSetup("保留文本")
  input.setSelectionRange(2, 2)
  input.dispatch("paste", pasteEvent(LONG))
  addAttachment({ path: "/m/shot.png", kind: "image", bytes: 2048 })
  addAttachment({ path: "/m/notes.md", kind: "file", bytes: 33 })
  const chip = pasteChip(box)
  childClass(chip, "composer-chip-x").dispatch("click", {})
  assert.equal(attachmentList().map((item: any) => item.kind).join(","), "image,file")
  assert.equal(input.value, "保留文本")
  assert.equal(doc.activeElement, input)
  assert.equal(input.focusCalls, 1)
  const imageCard = findClass(box, "composer-chip").find((card: any) => card.dataset.kind === "image")
  childClass(imageCard, "composer-chip-x").dispatch("click", {})
  assert.equal(attachmentList().map((item: any) => item.kind).join(","), "file")
  assert.equal(input.value, "保留文本")
})

test("composition expands text around anchors and keeps image/file markers unchanged", () => {
  const { input, controller } = controllerSetup("甲乙丙丁")
  input.setSelectionRange(2, 2)
  input.dispatch("paste", pasteEvent(LONG))
  addAttachment({ path: "/m/shot.png", kind: "image", bytes: 2048 })
  addAttachment({ path: "/m/notes.md", kind: "file", bytes: 33 })
  setPasteFormatter((text: any) => controller.resolveText(text))
  try {
    assert.equal(composeMessage(input.value), `[image:/m/shot.png] [file:/m/notes.md] 甲乙${LONG}丙丁`)
    assert.equal(composeMessageExact(input.value), `[image:/m/shot.png] [file:/m/notes.md] 甲乙${LONG}丙丁`)
    input.value = "  甲乙丙丁"
    input.dispatch("input", { inputType: "insertText" })
    input.value = "  甲乙丙丁  "
    input.dispatch("input", { inputType: "insertText" })
    assert.equal(composeMessageExact(input.value), `[image:/m/shot.png] [file:/m/notes.md]   甲乙${LONG}丙丁  `)
  } finally {
    setPasteFormatter(null)
    setQuoteFormatter(null)
  }
})

test("short pastes remain ordinary field edits and never create a chip", () => {
  const { controller, input, box } = controllerSetup("")
  const result = input.dispatch("paste", pasteEvent("短文本"))
  assert.equal(result.prevented, false)
  assert.equal(result.stopped, false)
  assert.equal(controller.blockCount(), 0)
  assert.equal(box.hidden, true)
  assert.equal(input.value, "")
})

test("multiple pastes, selection replacement and manual edits keep unified order and anchors", () => {
  const { controller, input, box, storage } = controllerSetup("abcd")
  input.setSelectionRange(2, 2)
  input.dispatch("paste", pasteEvent("A".repeat(700)))
  input.dispatch("paste", pasteEvent("B".repeat(700)))
  assert.equal(controller.blockCount(), 2)
  assert.equal(attachmentList().map((item: any) => item.text.slice(0, 1)).join(","), "A,B")
  assert.equal(controller.resolveText("abcd"), `ab${"A".repeat(700)}${"B".repeat(700)}cd`)
  input.value = "aXbcd"
  input.dispatch("input", { inputType: "insertText" })
  assert.equal(controller.resolveText("aXbcd"), `aXb${"A".repeat(700)}${"B".repeat(700)}cd`)
  input.value = "abcd"
  input.dispatch("input", { inputType: "deleteContentBackward" })
  input.setSelectionRange(1, 3)
  input.dispatch("paste", pasteEvent("C".repeat(700)))
  assert.equal(input.value, "ad")
  assert.equal(controller.blockCount(), 3)
  assert.equal(controller.resolveText(input.value), `a${"A".repeat(700)}${"B".repeat(700)}${"C".repeat(700)}d`)
  const firstId = controller.blocks()[0].id
  assert.equal(controller.removeBlock(firstId), true)
  assert.equal(controller.blockCount(), 2)
  assert.equal(controller.resolveText(input.value), `a${"B".repeat(700)}${"C".repeat(700)}d`)
  assert.equal(findClass(box, "composer-chip").length, 2)
  const saved = JSON.parse(storage.raw())
  assert.equal(saved.items.length, 2)
  assert.equal(saved.items.every((item: any) => item.kind === "paste"), true)
})

test("the beforeinput paste path folds once and a duplicate paste event is ignored", () => {
  const { controller, input } = controllerSetup("ab")
  input.setSelectionRange(1, 1)
  const first = input.dispatch("beforeinput", beforeInputEvent(LONG))
  assert.equal(first.prevented, true)
  assert.equal(controller.blockCount(), 1)
  assert.equal(controller.resolveText("ab"), `a${LONG}b`)
  input.dispatch("paste", pasteEvent(LONG))
  const duplicate = input.dispatch("beforeinput", beforeInputEvent(LONG))
  assert.equal(duplicate.prevented, true)
  assert.equal(controller.blockCount(), 2, "only the explicit second paste adds its own block")
  const fresh = controllerSetup("xy")
  fresh.input.setSelectionRange(1, 1)
  fresh.input.dispatch("paste", pasteEvent(LONG))
  fresh.input.dispatch("beforeinput", beforeInputEvent(LONG))
  assert.equal(fresh.controller.blockCount(), 1, "one paste seen by both paths lands one block")
  assert.equal(fresh.input.value, "xy")
})

test("an input insertFromPaste that slips through collapses back out of the field", () => {
  const { controller, input } = controllerSetup("ab")
  input.setSelectionRange(1, 1)
  input.value = `a${LONG}b`
  input.setSelectionRange(1 + LONG.length, 1 + LONG.length)
  const result = input.dispatch("input", { inputType: "insertFromPaste" })
  assert.equal(result.prevented, false)
  assert.equal(input.value, "ab")
  assert.equal(controller.blockCount(), 1)
  assert.equal(controller.resolveText("ab"), `a${LONG}b`)
  assert.equal(input.selectionStart, 1)
})

test("a beforeinput that is followed by its input event does not duplicate the block", () => {
  const { controller, input } = controllerSetup("ab")
  input.setSelectionRange(1, 1)
  input.dispatch("beforeinput", beforeInputEvent(LONG))
  input.value = `a${LONG}b`
  input.setSelectionRange(1 + LONG.length, 1 + LONG.length)
  input.dispatch("input", { inputType: "insertFromPaste" })
  assert.equal(controller.blockCount(), 1)
  assert.equal(input.value, "ab")
  assert.equal(controller.resolveText("ab"), `a${LONG}b`)
})

test("composition is never interrupted: a paste during IME waits for compositionend", () => {
  const { controller, input, doc } = controllerSetup("")
  doc.activeElement = input
  input.setSelectionRange(0, 0)
  input.dispatch("compositionstart", {})
  input.value = "ni"
  input.selectionStart = 2
  input.selectionEnd = 2
  input.dispatch("input", { inputType: "insertCompositionText", isComposing: true })
  const pasted = input.dispatch("paste", pasteEvent(LONG))
  assert.equal(pasted.prevented, true)
  assert.equal(controller.blockCount(), 0, "nothing is folded while the IME owns the field")
  assert.equal(input.value, "ni", "the composing pinyin stays exactly as typed")
  assert.equal(input.selectionStart, 2)
  assert.equal(input.focusCalls, 0)
  input.value = "你好"
  input.selectionStart = 2
  input.selectionEnd = 2
  input.dispatch("input", { inputType: "insertCompositionText", isComposing: true })
  input.dispatch("compositionend", {})
  assert.equal(input.value, "你好")
  assert.equal(controller.blockCount(), 1)
  assert.equal(controller.resolveText("你好"), `你好${LONG}`)
  assert.equal(input.selectionStart, 2)
  assert.equal(input.focusCalls, 0)
})

test("draft persistence restores text, unified attachments, anchors and quote metadata", () => {
  const storage = storageFake()
  const first = controllerSetup("hello", storage)
  first.input.setSelectionRange(5, 5)
  addAttachment({ path: "/m/shot.png", kind: "image", bytes: 2048 })
  first.input.dispatch("paste", pasteEvent(LONG))
  addAttachment({ path: "/m/notes.md", kind: "file", bytes: 33 })
  assert.equal(first.controller.blockCount(), 1)
  const saved = JSON.parse(storage.raw())
  assert.equal(saved.v, 2)
  assert.equal(saved.text, "hello")
  assert.deepEqual(saved.items.map((item: any) => item.kind), ["image", "paste", "file"])
  assert.equal(saved.items[1].text, LONG)
  assert.deepEqual(saved.quotes, [{ kind: "focus", id: "foc-1" }])
  const second = controllerSetup("", storage)
  assert.equal(second.controller.restoreDraft(), true)
  assert.equal(second.input.value, "hello")
  assert.equal(second.controller.blockCount(), 1)
  assert.equal(second.box.hidden, false)
  assert.deepEqual(attachmentList().map((item: any) => item.kind), ["image", "paste", "file"])
  assert.equal(findClass(second.box, "composer-chip").length, 3)
  assert.equal(second.controller.resolveText(second.input.value), `hello${LONG}`)
  assert.equal(second.events.some((entry: any) => entry[0] === "restored"), true)
  assert.deepEqual(second.events.find((entry: any) => entry[0] === "quotes"), ["quotes", [{ kind: "focus", id: "foc-1" }]])
})

test("take and put attachments round-trip the unified list and clearing paste keeps files", () => {
  const storage = storageFake()
  const { controller, input, box } = controllerSetup("draft", storage)
  input.setSelectionRange(5, 5)
  addAttachment({ path: "/m/shot.png", kind: "image", bytes: 2048 })
  input.dispatch("paste", pasteEvent(LONG))
  const taken = takeAttachments()
  assert.deepEqual(taken.map((item: any) => item.kind), ["image", "paste"])
  assert.equal(box.hidden, true)
  assert.equal(storage.raw() === null || JSON.parse(storage.raw()).items.length === 0, true)
  input.value = "draft"
  putAttachments(taken)
  assert.deepEqual(attachmentList().map((item: any) => item.kind), ["image", "paste"])
  assert.equal(controller.resolveText(input.value), `draft${LONG}`)
  assert.equal(box.hidden, false)
  assert.equal(controller.clearBlocks(), true)
  assert.deepEqual(attachmentList().map((item: any) => item.kind), ["image"])
  assert.equal(controller.resolveText(input.value), "draft")
})

test("a failed send restores text then attachments without shifting restored anchors", () => {
  const storage = storageFake()
  const { controller, input } = controllerSetup("甲乙丙丁", storage)
  input.setSelectionRange(2, 2)
  input.dispatch("paste", pasteEvent(LONG))
  addAttachment({ path: "/m/shot.png", kind: "image", bytes: 2048 })
  input.dispatch("paste", pasteEvent("SECOND".repeat(120)))
  const taken = takeAttachments()
  input.value = ""
  controller.syncValue("")
  input.value = "甲乙丙丁"
  controller.syncValue("甲乙丙丁")
  putAttachments(taken)
  assert.equal(controller.resolveText(input.value), `甲乙${LONG}${"SECOND".repeat(120)}丙丁`)
  assert.deepEqual(attachmentList().map((item: any) => item.kind), ["paste", "image", "paste"])
  assert.equal(controller.blocks()[0].at, 2)
  assert.equal(controller.blocks()[1].at, 2)
})
