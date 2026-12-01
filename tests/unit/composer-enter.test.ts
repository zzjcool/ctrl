import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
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
  const source = [functionSource("composerKey"), "return { composerKey }"].join("\n\n")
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

test("the composer wires the key handler and both hint lines name the chord", () => {
  assert.match(
    appJs,
    /els\.input\.addEventListener\("keydown", composerKey\)/,
    "the textarea's key handler must be the tested one",
  )
  assert.match(appJs, /Enter 发送/, "app.js must tell the user the send chord")
  assert.equal(
    appJs.includes("Shift+Enter 发送 · Enter 换行"),
    false,
    "the old ordering still claims the shifted chord sends",
  )
  assert.equal(
    appJs.includes("Enter 发送 · Shift+Enter 换行"),
    true,
    "app.js must name Enter as the send chord and Shift+Enter as the newline",
  )
  assert.match(
    html,
    /composer-hint[^>]*>Enter 发送 · Shift\+Enter 换行/,
    "the static hint in index.html must match",
  )
})
