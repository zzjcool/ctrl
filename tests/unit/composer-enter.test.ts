import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources, composerHintText } from "./app-source.ts"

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

function keySandbox(opts: { turnRunning: boolean; sending?: boolean }): KeySandbox {
  const sent: string[] = []
  const toasts: string[] = []
  const source = [functionSource("isEnterKey"), functionSource("isComposingEnter"), functionSource("composerKey"), "return { composerKey }"].join("\n\n")
  const build = new Function("state", "toast", "sendMessage", source) as (
    state: { turn: { running: boolean }; sending: boolean },
    toast: (message: string) => void,
    sendMessage: () => void,
  ) => { composerKey: (event: KeyEvent) => void }
  const built = build(
    { turn: { running: opts.turnRunning }, sending: Boolean(opts.sending) },
    (message: string) => {
      toasts.push(message)
    },
    () => {
      sent.push("send")
    },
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

test("Enter alone sends and swallows the newline", () => {
  const sandbox = keySandbox({ turnRunning: false })
  const event = sandbox.press({ key: "Enter" })
  assert.deepEqual(sandbox.sent, ["send"], "a bare Enter is the send chord")
  assert.equal(event.prevented, true, "the send must not also insert a line break")
})

test("Shift+Enter is the textarea's newline", () => {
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

test("a modifier chord is left to the browser", () => {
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

test("the composer wires the key handler and the hint names the chord", () => {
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

test("index.html is the footnote's only source, so the runtime cannot shadow it", () => {
  assert.doesNotMatch(
    functionSource("updateComposer"),
    /els\.hint/,
    "updateComposer must leave the footnote text to index.html",
  )
  const hint = composerHintText()
  assert.equal(
    `${appJs}\n${html}`.split(hint).length - 1,
    1,
    `the footnote text lives in index.html alone, a module repeats it: ${hint}`,
  )
})

test("the footnote names the files the composer takes, not the old images-only chant", () => {
  const hint = composerHintText()
  assert.match(hint, /图片/, `the footnote must name images: ${hint}`)
  assert.match(hint, /文件/, `the composer takes files too, the footnote must say so: ${hint}`)
  assert.doesNotMatch(hint, /粘图|拖图|选图/, `the footnote still chants the images-only gestures: ${hint}`)
  assert.ok(hint.length <= 48, `the footnote is one nowrap line under the box, keep it short: ${hint}`)
})
