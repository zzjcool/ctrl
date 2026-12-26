import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources, composerHintText } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const start = at >= 6 && appJs.slice(at - 6, at) === "async " ? at - 6 : at
  const open = appJs.indexOf("{", at)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

interface KeyEvent {
  key: string
  keyCode: number
  shiftKey: boolean
  isComposing: boolean
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  prevented: boolean
  preventDefault: () => void
}

interface KeySandbox {
  press: (patch: Partial<Omit<KeyEvent, "prevented" | "preventDefault">>) => KeyEvent
  sent: string[]
  toasts: string[]
}

function keySandbox(opts: { turnRunning: boolean; sending?: boolean; wide?: boolean }): KeySandbox {
  const sent: string[] = []
  const toasts: string[] = []
  const source = [
    functionSource("wideOpen"),
    functionSource("isEnterKey"),
    functionSource("isComposingEnter"),
    functionSource("composerKey"),
    "return { composerKey }",
  ].join("\n\n")
  const build = new Function("state", "toast", "sendMessage", "els", "setWide", source) as (
    state: { turn: { running: boolean }; sending: boolean },
    toast: (message: string) => void,
    sendMessage: () => void,
    els: { composer: { classList: { contains: (name: string) => boolean } } },
    setWide: (open: boolean) => void,
  ) => { composerKey: (event: KeyEvent) => void }
  const els = {
    composer: {
      classList: {
        contains: (name: string) => opts.wide === true && name === "is-wide",
      },
    },
  }
  const built = build(
    { turn: { running: opts.turnRunning }, sending: Boolean(opts.sending) },
    (message: string) => {
      toasts.push(message)
    },
    () => {
      sent.push("send")
    },
    els,
    () => {},
  )
  return {
    press: (patch) => {
      const event: KeyEvent = {
        key: "Enter",
        keyCode: 13,
        shiftKey: false,
        isComposing: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        prevented: false,
        preventDefault: () => {
          event.prevented = true
        },
        ...patch,
      }
      built.composerKey(event)
      return event
    },
    sent,
    toasts,
  }
}

function constSource(name: string): string {
  const match = new RegExp(`const ${name} = \\{[\\s\\S]*?\\n\\}`).exec(appJs)
  assert.ok(match, `app.js is missing const ${name}`)
  return match[0]
}

function hintTextOf(open: boolean): string {
  const source = [functionSource("hintText"), "return hintText"].join("\n\n")
  return (new Function(source)() as (wide: boolean) => string)(open)
}

function sendTitleOf(open: boolean): string {
  const source = [functionSource("sendTitle"), "return sendTitle"].join("\n\n")
  return (new Function(source)() as (wide: boolean) => string)(open)
}

test("Enter alone sends and swallows the newline when folded", () => {
  const sandbox = keySandbox({ turnRunning: false })
  const event = sandbox.press({ key: "Enter" })
  assert.deepEqual(sandbox.sent, ["send"], "a bare Enter is the send chord")
  assert.equal(event.prevented, true, "the send must not also insert a line break")
})

test("Shift+Enter is the textarea's newline when folded", () => {
  const sandbox = keySandbox({ turnRunning: false })
  const event = sandbox.press({ key: "Enter", shiftKey: true })
  assert.deepEqual(sandbox.sent, [], "Shift+Enter must not send")
  assert.equal(event.prevented, false, "Shift+Enter must reach the textarea, which inserts the line break")
})

test("Enter while a turn runs hands the line to the queue instead of starting a second turn", () => {
  const sandbox = keySandbox({ turnRunning: true })
  const event = sandbox.press({ key: "Enter" })
  assert.deepEqual(sandbox.sent, ["send"], "the composer takes the line; sendMessage queues it while a turn runs")
  assert.deepEqual(sandbox.toasts, [], "a queued line is not an error and needs no warning")
  assert.equal(event.prevented, true, "the newline is still swallowed")
})

test("an IME composition never sends", () => {
  const sandbox = keySandbox({ turnRunning: false })
  const event = sandbox.press({ key: "Enter", shiftKey: false, isComposing: true })
  assert.deepEqual(sandbox.sent, [])
  assert.equal(event.prevented, false, "the IME owns the key while it composes")
})

test("a keyCode 229 Enter never sends, and the next plain Enter does", () => {
  const sandbox = keySandbox({ turnRunning: false })
  const composing = sandbox.press({ key: "Enter", keyCode: 229, isComposing: false })
  assert.deepEqual(sandbox.sent, [], "the IME owns that Enter to confirm its candidate")
  assert.equal(composing.prevented, false)
  const plain = sandbox.press({ key: "Enter", keyCode: 13, isComposing: false })
  assert.deepEqual(sandbox.sent, ["send"], "the next real Enter sends as usual")
  assert.equal(plain.prevented, true)
})

test("a modifier chord is left to the browser when folded", () => {
  const plain = keySandbox({ turnRunning: false })
  plain.press({ key: "Enter", shiftKey: false, metaKey: true })
  plain.press({ key: "Enter", shiftKey: false, ctrlKey: true })
  plain.press({ key: "Enter", shiftKey: false, altKey: true })
  assert.deepEqual(plain.sent, [])
})

test("Shift+Enter is not mistaken for the send chord", () => {
  const sandbox = keySandbox({ turnRunning: false })
  sandbox.press({ key: "Enter", shiftKey: false })
  sandbox.press({ key: "Enter", shiftKey: true })
  assert.deepEqual(sandbox.sent, ["send"], "only the bare Enter sends")
})

test("a bare Enter inserts a newline and never sends when expanded", () => {
  const sandbox = keySandbox({ turnRunning: false, wide: true })
  const event = sandbox.press({ key: "Enter" })
  assert.deepEqual(sandbox.sent, [], "the expanded field treats Enter as a newline")
  assert.equal(event.prevented, false, "the textarea keeps the Enter and inserts the line break")
})

test("Shift+Enter still inserts a newline when expanded", () => {
  const sandbox = keySandbox({ turnRunning: false, wide: true })
  const event = sandbox.press({ key: "Enter", shiftKey: true })
  assert.deepEqual(sandbox.sent, [])
  assert.equal(event.prevented, false)
})

test("Ctrl+Enter sends when expanded and swallows the newline", () => {
  const sandbox = keySandbox({ turnRunning: false, wide: true })
  const event = sandbox.press({ key: "Enter", ctrlKey: true })
  assert.deepEqual(sandbox.sent, ["send"], "Ctrl+Enter is the expanded send chord")
  assert.equal(event.prevented, true)
})

test("Cmd+Enter sends when expanded and swallows the newline", () => {
  const sandbox = keySandbox({ turnRunning: false, wide: true })
  const event = sandbox.press({ key: "Enter", metaKey: true })
  assert.deepEqual(sandbox.sent, ["send"], "Cmd+Enter is the expanded send chord on macOS")
  assert.equal(event.prevented, true)
})

test("other modifier chords stay newlines when expanded", () => {
  const sandbox = keySandbox({ turnRunning: false, wide: true })
  const alt = sandbox.press({ key: "Enter", altKey: true })
  const shifted = sandbox.press({ key: "Enter", ctrlKey: true, shiftKey: true })
  assert.deepEqual(sandbox.sent, [], "Alt+Enter and Ctrl+Shift+Enter are not the send chord")
  assert.equal(alt.prevented, false)
  assert.equal(shifted.prevented, false)
})

test("an IME Enter in the expanded field never sends and is not swallowed", () => {
  const sandbox = keySandbox({ turnRunning: false, wide: true })
  const composing = sandbox.press({ key: "Enter", isComposing: true })
  const keyCode = sandbox.press({ key: "Enter", keyCode: 229 })
  assert.deepEqual(sandbox.sent, [])
  assert.equal(composing.prevented, false)
  assert.equal(keyCode.prevented, false)
})

test("the composer wires the key handler and the folded hint names the chord", () => {
  assert.match(
    appJs,
    /els\.input\.addEventListener\("keydown", composerKey\)/,
    "the textarea's key handler must be the tested one",
  )
  assert.match(html, /Enter 发送/, "index.html must tell the user the send chord")
  assert.equal(
    html.includes("Shift+Enter 发送 · Enter 换行"),
    false,
    "the old ordering still claims the shifted chord sends",
  )
  assert.equal(
    html.includes("Enter 发送 · Shift+Enter 换行"),
    true,
    "index.html must name Enter as the send chord and Shift+Enter as the newline",
  )
  assert.match(
    html,
    /composer-hint[^>]*>Enter 发送 · Shift\+Enter 换行/,
    "the static hint in index.html must match",
  )
})

test("the folded hint matches the page and the expanded hint names its own chords", () => {
  assert.equal(hintTextOf(false), composerHintText(), "the resting script hint agrees with index.html")
  assert.notEqual(hintTextOf(true), hintTextOf(false), "expanding changes the footnote")
  assert.match(hintTextOf(true), /Enter 换行/, "expanded Enter is named as the newline")
  assert.match(hintTextOf(true), /Cmd\/Ctrl\+Enter 发送/, "expanded send names the chord")
  assert.equal(sendTitleOf(false), "发送（Enter）")
  assert.equal(sendTitleOf(true), "发送（Cmd/Ctrl+Enter）")
})

test("paintWide swaps the hint and the send title with the expanded state", () => {
  const source = [
    constSource("WIDE_MARKS"),
    functionSource("wideOpen"),
    functionSource("sendTitle"),
    functionSource("hintText"),
    functionSource("paintWide"),
    "return { paintWide }",
  ].join("\n\n")
  const build = new Function("els", source) as (els: Record<string, unknown>) => {
    paintWide: (open: boolean) => void
  }
  const attributes: Record<string, string> = {}
  const expand = {
    title: "",
    setAttribute: (name: string, value: string) => {
      attributes[name] = value
    },
  }
  const send = { title: "" }
  const hint = { textContent: "" }
  const { paintWide } = build({ expand, send, hint })
  paintWide(true)
  assert.equal(attributes["aria-expanded"], "true")
  assert.equal(send.title, "发送（Cmd/Ctrl+Enter）")
  assert.equal(hint.textContent, hintTextOf(true))
  paintWide(false)
  assert.equal(attributes["aria-expanded"], "false")
  assert.equal(send.title, "发送（Enter）")
  assert.equal(hint.textContent, hintTextOf(false))
  assert.equal(hint.textContent, composerHintText())
})

test("updateComposer leaves the footnote to paintWide", () => {
  assert.doesNotMatch(
    functionSource("updateComposer"),
    /els\.hint/,
    "updateComposer must leave the footnote text to paintWide",
  )
  assert.match(
    functionSource("paintWide"),
    /els\.hint\.textContent = hintText\(open\)/,
    "paintWide owns the expanded and folded footnote swap",
  )
  assert.match(
    functionSource("composerKey"),
    /if \(wideOpen\(\)\) \{\s*if \(!\(event\.metaKey \|\| event\.ctrlKey\) \|\| event\.altKey \|\| event\.shiftKey\) return\s*event\.preventDefault\(\)\s*void sendMessage\(\)/,
    "the expanded send chord lives in composerKey",
  )
})

test("the footnote names the files the composer takes, not the old images-only chant", () => {
  for (const hint of [hintTextOf(false), hintTextOf(true)]) {
    assert.match(hint, /图片/, `the footnote must name images: ${hint}`)
    assert.match(hint, /文件/, `the composer takes files too, the footnote must say so: ${hint}`)
    assert.doesNotMatch(hint, /粘图|拖图|选图/, `the footnote still chants the images-only gestures: ${hint}`)
    assert.ok(hint.length <= 48, `the footnote is one nowrap line under the box, keep it short: ${hint}`)
  }
})
