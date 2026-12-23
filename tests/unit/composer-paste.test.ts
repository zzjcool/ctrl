import assert from "node:assert/strict"
import { test } from "node:test"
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

function makeNode(tag: any = "div"): any {
  const listeners = new Map()
  const classes = new Set()
  const attrs = new Map()
  const node: any = {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset: {},
    hidden: false,
    textContent: "",
    innerHTML: "",
    title: "", type: "", id: "", style: {},
    focused: false,
    get className() {
      return [...classes].join(" ")
    },
    set className(value) {
      classes.clear()
      for (const part of String(value ?? "").split(/\s+/u)) if (part !== "") classes.add(part)
    },
    classList: {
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
    },
    setAttribute: (name: any, value: any) => {
      attrs.set(name, String(value))
    },
    getAttribute: (name: any) => attrs.get(name) ?? null,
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
    addEventListener: (type: any, run: any) => {
      const list = listeners.get(type) ?? []
      list.push(run)
      listeners.set(type, list)
    },
    dispatch: (type: any, event: any = {}) => {
      for (const run of listeners.get(type) ?? []) run(event)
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
    focus: () => {
      node.focused = true
      const globals: any = globalThis
      if (globals.document) globals.document.activeElement = node
    },
  }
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

function installDocument(): any {
  let created: any[] = []
  const doc: any = {
    activeElement: null,
    createElement: (tag: any) => {
      const node = makeNode(tag)
      created.push(node)
      return node
    },
    reset: () => {
      created = []
    },
    all: () => created,
  }
  const globals: any = globalThis
  globals.document = doc
  return doc
}

function controllerSetup(initial: any = "", storage: any = storageFake()): any {
  const doc = installDocument()
  const input = makeInput(initial)
  const container = makeNode("div")
  container.hidden = true
  const events: any[] = []
  const controller = createComposerPaste({
    input,
    container,
    storage,
    hooks: {
      onBlocksChanged: (count: any) => events.push(["blocks", count]),
      onTextReplaced: () => events.push(["text"]),
      captureQuotes: () => [{ kind: "focus", id: "foc-1" }],
      restoreQuotes: (quotes: any) => events.push(["quotes", quotes]),
      onRestored: () => events.push(["restored"]),
    },
  })
  controller.mount()
  return { doc, input, container, controller, storage, events }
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
  assert.equal(adjustBlockAnchors("abcd", "abXcd", blocks)[0].at, 2, "typing at the anchor lands after the block")
  assert.equal(adjustBlockAnchors("abcd", "aXbcd", blocks)[0].at, 3, "typing before the anchor pushes it right")
  assert.equal(adjustBlockAnchors("abcd", "abcXd", blocks)[0].at, 2, "typing after the anchor leaves it alone")
  assert.equal(adjustBlockAnchors("abcd", "acd", blocks)[0].at, 1, "deleting before the anchor pulls it left")
  assert.equal(adjustBlockAnchors("abcd", "aXcd", blocks)[0].at, 2, "replacing around the anchor keeps its slot")
  assert.equal(adjustBlockAnchors("abcd", "ad", blocks)[0].at, 1, "deleting the span before it pulls it left")
  assert.equal(adjustBlockAnchors("abcd", "cd", blocks)[0].at, 0, "deleting across the anchor clamps to the deletion point")
  assert.equal(adjustBlockAnchors("", "abc", [{ id: "b", text: "B", at: 0, order: 1 }])[0].at, 0)
  assert.equal(adjustBlockAnchors("abc", "", [{ id: "b", text: "B", at: 2, order: 1 }])[0].at, 0)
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

test("the draft encoding round-trips text, blocks and quote metadata", () => {
  const blocks = [
    { id: "paste-2", text: LONG, at: 3, order: 2 },
    { id: "paste-1", text: "第二块\n内容", at: 1, order: 1 },
  ]
  const quotes = [{ kind: "focus", id: "foc-9", display: "@focus 【x】" }]
  const raw = encodeDraft("前缀文本", blocks, quotes)
  const parsed = parseDraft(raw)
  assert.ok(parsed)
  assert.equal(parsed.text, "前缀文本")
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
  assert.equal(parseDraft(JSON.stringify({ v: 2, text: "a", blocks: [] })), null)
  const repaired = parseDraft(
    JSON.stringify({
      v: 1,
      text: "abcd",
      blocks: [
        { id: "bad id!", text: "A", at: 99, order: 2 },
        { id: "bad id!", text: "B", at: -5, order: 1 },
        { id: "", text: "", at: 0, order: 0 },
      ],
    }),
  )
  assert.ok(repaired)
  assert.equal(repaired.blocks.length, 2)
  assert.equal(repaired.blocks.every((block) => block.at >= 0 && block.at <= 4), true)
  assert.equal(new Set(repaired.blocks.map((block: any) => block.id)).size, 2)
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

test("a pasted long block never touches the field text, selection or focus", () => {
  const { controller, input, container, doc, events } = controllerSetup("前缀文本")
  doc.activeElement = input
  input.setSelectionRange(2, 2)
  input.focusCalls = 0
  const result = input.dispatch("paste", pasteEvent(LONG))
  assert.equal(result.prevented, true)
  assert.equal(result.stopped, true)
  assert.equal(input.value, "前缀文本")
  assert.equal(input.selectionStart, 2)
  assert.equal(input.selectionEnd, 2)
  assert.equal(input.focusCalls, 0)
  assert.equal(input.blurCalls, 0)
  assert.equal(doc.activeElement, input)
  assert.equal(controller.blockCount(), 1)
  assert.equal(container.hidden, false)
  assert.deepEqual(events[0], ["blocks", 1])
  assert.equal(controller.blocks()[0].at, 2)
  assert.equal(controller.resolveText(input.value), `前缀${LONG}文本`)
  assert.equal(container.children.length, 1)
  const card = container.children[0]
  assert.equal(card.classList.contains("paste-block"), true)
  assert.equal([...card.children[0].children[0].textContent].length <= 56, true)
  assert.equal(card.children[1].textContent, LONG, "the expanded body carries the exact source")
  assert.equal(card.children[1].hidden, true)
  const toggle = card.children[0].children[2]
  const remove = card.children[0].children[3]
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.equal(toggle.getAttribute("aria-label"), "展开粘贴文本块 1")
  assert.match(remove.innerHTML, /svg/u)
})

test("short pastes remain ordinary field edits and never create a block", () => {
  const { controller, input, container } = controllerSetup("")
  const result = input.dispatch("paste", pasteEvent("短文本"))
  assert.equal(result.prevented, false)
  assert.equal(result.stopped, false)
  assert.equal(controller.blockCount(), 0)
  assert.equal(container.hidden, true)
  assert.equal(input.value, "")
})

test("multiple pastes, selection replacement and manual edits keep order and anchors", () => {
  const { controller, input } = controllerSetup("abcd")
  input.setSelectionRange(2, 2)
  input.dispatch("paste", pasteEvent("A".repeat(700)))
  input.dispatch("paste", pasteEvent("B".repeat(700)))
  assert.equal(controller.blockCount(), 2)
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
  assert.equal(input.value, "ad")
  const remaining = controller.blocks()[0].id
  controller.toggleBlock(remaining)
  assert.equal(controller.isExpanded(remaining), true)
  controller.collapseBlock(remaining)
  assert.equal(controller.isExpanded(remaining), false)
  assert.equal(controller.resolveText(input.value), `a${"B".repeat(700)}${"C".repeat(700)}d`, "viewing a block never changes what is sent")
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

test("draft persistence restores text, blocks, anchors and quote metadata after reload", () => {
  const storage = storageFake()
  const first = controllerSetup("hello", storage)
  first.input.setSelectionRange(5, 5)
  first.input.dispatch("paste", pasteEvent(LONG))
  assert.equal(first.controller.blockCount(), 1)
  const saved = JSON.parse(storage.raw())
  assert.equal(saved.text, "hello")
  assert.equal(saved.blocks.length, 1)
  assert.equal(saved.blocks[0].text, LONG)
  assert.deepEqual(saved.quotes, [{ kind: "focus", id: "foc-1" }])
  const second = controllerSetup("", storage)
  assert.equal(second.controller.restoreDraft(), true)
  assert.equal(second.input.value, "hello")
  assert.equal(second.controller.blockCount(), 1)
  assert.equal(second.container.hidden, false)
  assert.equal(second.controller.resolveText(second.input.value), `hello${LONG}`)
  assert.equal(second.events.some((entry: any) => entry[0] === "restored"), true)
  assert.deepEqual(second.events.find((entry: any) => entry[0] === "quotes"), ["quotes", [{ kind: "focus", id: "foc-1" }]])
})

test("a failed send snapshot restores blocks and a successful send clears them and the stored draft", () => {
  const storage = storageFake()
  const { controller, input, container } = controllerSetup("draft", storage)
  input.setSelectionRange(5, 5)
  input.dispatch("paste", pasteEvent(LONG))
  const snapshot = controller.captureBlocks()
  input.value = ""
  controller.clearBlocks()
  assert.equal(controller.blockCount(), 0)
  assert.equal(container.hidden, true)
  assert.equal(storage.raw(), null)
  input.value = "draft"
  controller.restoreBlocks(snapshot)
  assert.equal(controller.blockCount(), 1)
  assert.equal(controller.resolveText(input.value), `draft${LONG}`)
  assert.equal(container.hidden, false)
})
