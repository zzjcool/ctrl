import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { PANEL_FOCUS_ACCEPT } from "../../src/memory/focus.ts"
import { HttpError } from "../../src/server/http.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { appSources } from "./app-source.ts"
import { rmTreeSync } from "../support/scratch.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const appJs = appSources()

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const start = appJs.slice(Math.max(0, at - 6), at) === "async " ? at - 6 : at
  const open = appJs.indexOf("{", start)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

function constSource(head: string): string {
  const match = new RegExp(`^${head} = .*$`, "m").exec(appJs)
  assert.ok(match !== null, `app.js is missing ${head}`)
  return match[0]
}

interface Sent {
  url: string
  method: string
  body: unknown
}

interface Panel {
  input: { value: string }
  sent: Sent[]
  toasts: string[]
  refreshes: number
  add: (text: string) => Promise<void>
}

function panel(reply: { status: number; body: unknown } = { status: 200, body: { item: { id: "foc-panel" } } }): Panel {
  const input = { value: "" }
  const sent: Sent[] = []
  const toasts: string[] = []
  const counter = { refreshes: 0 }
  const fetchStub = async (url: string, init: { method?: string; body?: string }) => {
    sent.push({
      url: String(url),
      method: String(init.method ?? "GET"),
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    })
    const text = JSON.stringify(reply.body)
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => text }
  }
  const source = [
    functionSource("oneLine"),
    functionSource("messageOf"),
    'const FOCUS_API = "/api/focus"',
    constSource("const REQUEST_TIMEOUT_MS"),
    constSource("const LONG_REQUEST_MS"),
    functionSource("timeoutOf"),
    functionSource("timeoutError"),
    functionSource("abortState"),
    functionSource("exchange"),
    functionSource("request"),
    functionSource("parseFocusInput"),
    functionSource("focusTitleFor"),
    constSource("const FOCUS_TITLE_CHARS"),
    functionSource("addFocus"),
    "return { addFocus }",
  ].join("\n\n")
  const build = new Function("els", "toast", "refreshFocus", "fetch", source) as (
    els: unknown,
    toast: (text: string) => void,
    refreshFocus: () => Promise<boolean>,
    fetch: unknown,
  ) => { addFocus: (text: string) => Promise<void> }
  const built = build(
    { focusInput: input },
    (text) => toasts.push(text),
    async () => {
      counter.refreshes += 1
      return true
    },
    fetchStub,
  )
  return {
    input,
    sent,
    toasts,
    get refreshes() {
      return counter.refreshes
    },
    add: built.addFocus,
  }
}

interface Reply {
  status: number
  json: Record<string, any>
}

interface Harness {
  db: DatabaseSync
  home: string
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "focus-panel-add-"))
  return {
    db: openMemoryDb(":memory:"),
    home,
    close() {
      this.db.close()
      rmTreeSync(home)
    },
  }
}

function fakeRequest(body: unknown): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

async function call(h: Harness, method: string, body?: unknown): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const ctx = { agentHome: h.home, memory: { handle: () => h.db } } as unknown as AppContext
  const url = new URL("http://127.0.0.1/api/focus")
  await handleMemoryRoutes(fakeRequest(body), response, ctx, url, method, ["", "focus"])
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

async function panelItems(h: Harness): Promise<Record<string, any>[]> {
  const reply = await call(h, "GET")
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json.items as Record<string, any>[]
}

test("Enter in the sidebar posts the typed text and the server stores an item the panel reads back", async () => {
  const view = panel()
  await view.add("  整理   面板密度 ")
  assert.equal(view.sent.length, 1, "one Enter is one request")
  const post = view.sent[0]
  assert.ok(post !== undefined)
  assert.equal(post.url, "/api/focus")
  assert.equal(post.method, "POST")
  assert.deepEqual(post.body, { text: "整理 面板密度", title: "整理 面板密度" }, "the panel sends the typed line with the title it derives from it")
  assert.equal(view.input.value, "", "a saved line clears the input")
  assert.equal(view.refreshes, 1, "the saved item is read back into the panel")
  assert.deepEqual(view.toasts, [], "a saved line never toasts an error")

  const h = harness()
  try {
    const created = await call(h, "POST", post.body)
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const item = created.json.item
    assert.equal(item.text, "整理 面板密度")
    assert.equal(item.state, "open")
    assert.equal(typeof item.accept, "string")
    assert.ok(String(item.accept).trim().length > 0, "an open focus carries the accept that says how it lands")

    const listed = await panelItems(h)
    const readBack = listed.find((entry) => entry.id === item.id)
    assert.ok(readBack !== undefined, "the item the Enter key created must be on the panel")
    assert.equal(readBack.accept, item.accept, "focus_get reads the same accept the create answered with")
    assert.equal(readBack.text, "整理 面板密度")
  } finally {
    h.close()
  }
})

test("a declared accept survives, and an update never overwrites the stored one", async () => {
  const h = harness()
  try {
    const declared = await call(h, "POST", { text: "带验收的一条", title: "带验收的一条", accept: "三处实测数字都对上" })
    assert.equal(declared.status, 200, JSON.stringify(declared.json))
    assert.equal(declared.json.item.accept, "三处实测数字都对上", "an explicit accept is stored verbatim")

    const renamed = await call(h, "POST", { id: declared.json.item.id, text: "改过文本的一条" })
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json))
    assert.equal(renamed.json.item.accept, "三处实测数字都对上", "retitling an item keeps the accept it was opened with")

    const adding = panel()
    await adding.add("第二条")
    const second = adding.sent[0]
    assert.ok(second !== undefined)
    const created = await call(h, "POST", second.body)
    assert.equal(created.status, 200, JSON.stringify(created.json))
    assert.notEqual(created.json.item.id, declared.json.item.id, "a second Enter creates a second item")
    assert.equal(created.json.item.accept, PANEL_FOCUS_ACCEPT, "a panel item lands on the declared panel accept")

    const listed = await panelItems(h)
    assert.equal(listed.length, 2, "both items are on the panel")
    assert.deepEqual(
      listed.map((entry) => String(entry.accept ?? "").trim().length > 0),
      [true, true],
      "no panel item is stored without an accept",
    )

    const blocked = await call(h, "POST", {
      text: "等联调",
      title: "等联调",
      state: "blocked",
      why: "等接口",
      blocked_by: [{ kind: "user", note: "等接口" }],
    })
    assert.equal(blocked.status, 200, JSON.stringify(blocked.json))
    assert.equal(blocked.json.item.accept, undefined, "a state that carries its own requirement is not handed the panel accept")
  } finally {
    h.close()
  }
})

test("a line ending in 等到 posts a blocked signal the server parks until that time", async () => {
  const view = panel()
  await view.add("整理周报，等到明天9点")
  const post = view.sent[0]
  assert.ok(post !== undefined)
  const body = post.body as Record<string, any>
  assert.equal(body.text, "整理周报")
  assert.equal(body.state, "blocked")
  assert.equal(body.blocked_by.length, 1)
  assert.equal(body.blocked_by[0].kind, "signal")
  assert.equal(body.blocked_by[0].name, "wait")
  const due = Date.parse(body.blocked_by[0].until)
  assert.ok(Number.isFinite(due) && due > Date.now(), "the wait lands in the future")
  assert.equal(view.input.value, "", "a parsed line clears the input")

  const h = harness()
  try {
    const created = await call(h, "POST", body)
    assert.equal(created.status, 200, JSON.stringify(created.json))
    assert.equal(created.json.item.state, "blocked")
    assert.equal(created.json.item.ready, false)
    assert.equal(created.json.item.blockedBy[0].kind, "signal")
    assert.equal(created.json.item.blockedBy[0].met, false)
  } finally {
    h.close()
  }
})

test("等确认、等 job、等提案 and 等定时 no longer posts an old schedule", async () => {
  const confirm = panel()
  await confirm.add("发版，等用户确认")
  assert.deepEqual((confirm.sent[0] as Sent).body, {
    text: "发版",
    title: "发版",
    state: "blocked",
    blocked_by: [{ kind: "user", note: "用户" }],
  })

  const job = panel()
  await job.add("跟进构建 等 job 20261130T100102Z-104cd5")
  assert.deepEqual((job.sent[0] as Sent).body, {
    text: "跟进构建",
    title: "跟进构建",
    state: "blocked",
    blocked_by: [{ kind: "job", id: "20261130T100102Z-104cd5" }],
  })

  const proposal = panel()
  await proposal.add("合入后回归，等提案 20261130-180102")
  assert.deepEqual((proposal.sent[0] as Sent).body, {
    text: "合入后回归",
    title: "合入后回归",
    state: "blocked",
    blocked_by: [{ kind: "proposal", id: "20261130-180102" }],
  })

  const repeat = panel()
  await repeat.add("每日巡检，定时 @daily")
  assert.deepEqual((repeat.sent[0] as Sent).body, { text: "每日巡检，定时 @daily", title: "每日巡检，定时 @daily" })

  const h = harness()
  try {
    await assert.rejects(
      () => call(h, "POST", { text: "每日巡检", title: "每日巡检", schedule: "@daily" }),
      (error: unknown) => error instanceof HttpError && error.status === 400 && /old focus scheduling was removed/u.test(error.message),
    )
    await assert.rejects(
      () => call(h, "POST", { text: "每日巡检", title: "每日巡检", clear_schedule: true }),
      (error: unknown) => error instanceof HttpError && error.status === 400 && /\/api\/v1\/triggers/u.test(error.message),
    )
    assert.deepEqual(await panelItems(h), [], "a refused schedule lands nothing")
  } finally {
    h.close()
  }
})

test("a wait the panel cannot read never leaves the box", async () => {
  const view = panel()
  await view.add("整理周报，等到下下周")
  assert.equal(view.sent.length, 0, "an unreadable time is not posted")
  assert.equal(view.toasts.length, 1)
  assert.match(view.toasts[0] ?? "", /无法识别时间/u)
})

test("a panel create with no title is refused with the field that is missing", async () => {
  const h = harness()
  try {
    const reply = await call(h, "POST", { text: "没有标题的一条" })
    assert.equal(reply.status, 400, JSON.stringify(reply.json))
    assert.equal(reply.json.code, "missing-field")
    assert.equal(reply.json.field, "title")
    assert.deepEqual(await panelItems(h), [], "a refused create lands nothing")
  } finally {
    h.close()
  }
})
