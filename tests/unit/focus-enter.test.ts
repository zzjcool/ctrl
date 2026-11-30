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
  const open = appJs.indexOf("{", at)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(at, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

interface KeyEvent {
  key: string
  keyCode: number
  isComposing: boolean
}

interface Field {
  submit: (event?: KeyEvent) => void
  down: (event: KeyEvent) => void
  up: (event: KeyEvent) => void
  posts: number
  requested: number
}

function field(): Field {
  const counter = { posts: 0, requested: 0 }
  const source = [
    "let focusEnterHandled = false",
    "let focusComposedEnter = false",
    functionSource("focusEnterKey"),
    functionSource("submitFocusForm"),
    functionSource("noteFocusComposition"),
    functionSource("focusFieldKey"),
    "return { submitFocusForm, noteFocusComposition, focusFieldKey }",
  ].join("\n\n")
  const build = new Function("els", "addFocus", source) as (
    els: { focusInput: { value: string }; focusForm: { requestSubmit: () => void } },
    addFocus: () => void,
  ) => {
    submitFocusForm: () => void
    noteFocusComposition: (event: KeyEvent) => void
    focusFieldKey: (event: KeyEvent) => void
  }
  const built = build(
    {
      focusInput: { value: "一条" },
      focusForm: {
        requestSubmit: () => {
          counter.requested += 1
          built.submitFocusForm()
        },
      },
    },
    () => {
      counter.posts += 1
    },
  )
  const enter = (patch: Partial<KeyEvent> = {}): KeyEvent => ({
    key: "Enter",
    keyCode: 13,
    isComposing: false,
    ...patch,
  })
  return {
    submit: () => built.submitFocusForm(),
    down: (event) => built.noteFocusComposition(event),
    up: (event) => built.focusFieldKey(event),
    get posts() {
      return counter.posts
    },
    get requested() {
      return counter.requested
    },
    enter,
  } as Field & { enter: (patch?: Partial<KeyEvent>) => KeyEvent }
}

test("the focus field is a real form so a phone return key can submit it", () => {
  const form = /<form class="focus-add"[\s\S]*?<\/form>/u.exec(html)
  assert.ok(form !== null)
  assert.match(form[0], /enterkeyhint="done"/u, "the return key is labeled done, not a newline")
  assert.match(form[0], /<button class="focus-submit" type="submit">/u, "iOS only submits a form that owns a submit button")
  assert.equal(
    appJs.includes('els.focusInput.addEventListener("keydown", (event)'),
    false,
    "a keydown preventDefault on Enter is what swallows the phone return key",
  )
})

test("a plain return submits once, and the keyup that follows does not submit again", () => {
  const box = field() as Field & { enter: (patch?: Partial<KeyEvent>) => KeyEvent }
  box.submit()
  box.up(box.enter())
  assert.equal(box.posts, 1)
  assert.equal(box.requested, 0)
})

test("a return the form ignored still submits from keyup", () => {
  const box = field() as Field & { enter: (patch?: Partial<KeyEvent>) => KeyEvent }
  box.up(box.enter({ key: "Unidentified" }))
  assert.equal(box.requested, 1)
  assert.equal(box.posts, 1)
})

test("the return that confirms an IME candidate does not create a focus", () => {
  const box = field() as Field & { enter: (patch?: Partial<KeyEvent>) => KeyEvent }
  const composing = box.enter({ isComposing: true, keyCode: 229 })
  box.down(composing)
  box.up(box.enter())
  assert.equal(box.posts, 0)
  assert.equal(box.requested, 0)
  box.up(box.enter())
  assert.equal(box.posts, 1, "the next return, once composition is over, saves the line")
})
