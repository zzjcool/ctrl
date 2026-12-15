import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { injectBuildMeta, readBuildInfo } from "../../src/server/build-stamp.ts"
import { serveStatic } from "../../src/server/http.ts"
import { loadApp } from "./app-module.ts"
import { rmTree } from "../support/scratch.ts"

await loadApp()

const { buildChanged, createBuildNotice, metaBuild } = (await import(
  new URL("../../src/web/public/build-notice.js", import.meta.url).href
)) as Record<string, any>

const roots: string[] = []

after(async () => {
  for (const root of roots) await rmTree(root)
})

interface Button {
  hidden: boolean
  handlers: Map<string, Array<() => void>>
  addEventListener: (type: string, handler: () => void) => void
  click: () => void
}

function button(): Button {
  const handlers = new Map<string, Array<() => void>>()
  const element: Button = {
    hidden: true,
    handlers,
    addEventListener: (type, handler) => {
      const list = handlers.get(type) ?? []
      list.push(handler)
      handlers.set(type, list)
    },
    click: () => {
      for (const handler of [...(handlers.get("click") ?? [])]) handler()
    },
  }
  return element
}

function noticeHarness(loaded: string | undefined) {
  const banner = button()
  const refresh = button()
  const later = button()
  let reloads = 0
  const notice = createBuildNotice({
    banner,
    refresh,
    later,
    loaded,
    reload: () => {
      reloads += 1
    },
  })
  return { banner, refresh, later, notice, reloads: () => reloads }
}

test("a build that matches the loaded page shows nothing and a different one is flagged", () => {
  assert.equal(buildChanged("aaa111", "aaa111"), false)
  assert.equal(buildChanged("aaa111", "bbb222"), true)
  assert.equal(buildChanged("", "bbb222"), false, "a page with no loaded build cannot be called stale")
  assert.equal(buildChanged("aaa111", ""), false, "a server that reported no build is not a new build")
  assert.equal(buildChanged("  aaa111 ", "aaa111"), false)
})

test("the loaded build is read from the meta tag the server stamps into the document", () => {
  const meta = { getAttribute: (name: string) => (name === "content" ? "  ccf09c85  " : null) }
  const doc = { querySelector: (selector: string) => (selector === 'meta[name="ctrl-build"]' ? meta : null) }
  assert.equal(metaBuild(doc), "ccf09c85")
  assert.equal(metaBuild({ querySelector: () => null }), "")
  assert.equal(metaBuild(null), "")
})

test("the banner appears when the server build differs and leaves once they agree again", () => {
  const { banner, notice } = noticeHarness("aaa111")
  assert.equal(notice.apply({ build: "aaa111" }), false)
  assert.equal(banner.hidden, true)
  assert.equal(notice.apply({ build: "bbb222" }), true)
  assert.equal(banner.hidden, false, "a new server build unhides the inline banner")
  assert.equal(notice.apply({ build: "bbb222" }), true)
  assert.equal(notice.apply({ build: "" }), false)
  assert.equal(banner.hidden, false, "a failed or empty version read leaves the banner standing")
  assert.equal(notice.apply({ build: "aaa111" }), false)
  assert.equal(banner.hidden, true, "a reload that serves the same build clears the banner")
})

test("a page with no stamped build adopts the first version it hears and compares from there", () => {
  const { banner, notice } = noticeHarness("")
  assert.equal(notice.apply({ build: "aaa111" }), false)
  assert.equal(banner.hidden, true, "the first reply becomes the baseline instead of flagging the page stale")
  assert.equal(notice.apply({ build: "bbb222" }), true)
  assert.equal(banner.hidden, false)
})

test("稍后 dismisses this build only, and a later build returns the banner", () => {
  const { banner, later, notice } = noticeHarness("aaa111")
  notice.apply({ build: "bbb222" })
  later.click()
  assert.equal(banner.hidden, true)
  assert.equal(notice.apply({ build: "bbb222" }), false)
  assert.equal(banner.hidden, true, "the dismissed build does not nag on every poll tick")
  assert.equal(notice.apply({ build: "ccc333" }), true)
  assert.equal(banner.hidden, false, "a different build is worth one more banner")
})

test("刷新 reloads the page through the browser rather than a bespoke reload path", () => {
  const { refresh, notice, reloads } = noticeHarness("aaa111")
  notice.apply({ build: "bbb222" })
  refresh.click()
  assert.equal(reloads(), 1)
})

test("the stamp is read from the build output and can be pointed at a temp file", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-build-stamp-"))
  roots.push(dir)
  const file = path.join(dir, "build-stamp.json")
  await writeFile(file, JSON.stringify({ sha: "abc1234def", builtAt: "2026-12-15T00:00:00.000Z" }), "utf8")
  const previous = process.env.CTRL_BUILD_STAMP_PATH
  process.env.CTRL_BUILD_STAMP_PATH = file
  try {
    assert.deepEqual(readBuildInfo(), { build: "abc1234def", builtAt: "2026-12-15T00:00:00.000Z" })
    process.env.CTRL_BUILD_STAMP_PATH = path.join(dir, "missing.json")
    assert.deepEqual(readBuildInfo(), { build: "", builtAt: "" })
  } finally {
    if (previous === undefined) delete process.env.CTRL_BUILD_STAMP_PATH
    else process.env.CTRL_BUILD_STAMP_PATH = previous
  }
})

test("the served page carries the current build stamp in its head and the etag follows it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-build-page-"))
  roots.push(root)
  await writeFile(path.join(root, "index.html"), "<!doctype html><html><head><meta charset=\"utf-8\" /></head><body></body></html>\n", "utf8")
  const stamp = path.join(root, "build-stamp.json")
  await writeFile(stamp, JSON.stringify({ sha: "aaa111", builtAt: "2026-12-15T00:00:00.000Z" }), "utf8")
  const previous = process.env.CTRL_BUILD_STAMP_PATH
  process.env.CTRL_BUILD_STAMP_PATH = stamp
  try {
    class FakeResponse extends EventEmitter {
      status = 0
      headers: Record<string, string> = {}
      body = ""
      writableEnded = false
      writeHead(status: number, headers: Record<string, string>): this {
        this.status = status
        this.headers = { ...headers }
        return this
      }
      end(chunk?: string | Uint8Array): this {
        if (chunk !== undefined) this.body = String(chunk)
        this.writableEnded = true
        return this
      }
    }
    const read = async (headers: Record<string, string> = {}) => {
      const response = new FakeResponse()
      const request = { method: "GET", url: "/", headers } as unknown as IncomingMessage
      await serveStatic(request, response as unknown as ServerResponse, "/", root)
      return response
    }
    const first = await read()
    assert.equal(first.status, 200)
    assert.match(first.body, /<meta name="ctrl-build" content="aaa111" \/>/)
    const tag = first.headers.etag
    await writeFile(stamp, JSON.stringify({ sha: "bbb222", builtAt: "2026-12-15T01:00:00.000Z" }), "utf8")
    const second = await read({ "if-none-match": tag })
    assert.equal(second.status, 200, "a new stamp invalidates the cached document even when the html is unchanged")
    assert.match(second.body, /<meta name="ctrl-build" content="bbb222" \/>/)
    assert.notEqual(second.headers.etag, tag)
    const repeat = await read({ "if-none-match": second.headers.etag })
    assert.equal(repeat.status, 304)
  } finally {
    if (previous === undefined) delete process.env.CTRL_BUILD_STAMP_PATH
    else process.env.CTRL_BUILD_STAMP_PATH = previous
  }
})

test("stamping html refuses values that could break out of the meta attribute", () => {
  const html = "<html><head></head><body></body></html>"
  assert.match(injectBuildMeta(html, "abc123"), /<meta name="ctrl-build" content="abc123" \/>/)
  assert.match(injectBuildMeta(html, '" onload="x'), /content="" \/>/)
  assert.match(injectBuildMeta(html, "abc"), /content="abc"/)
  const already = '<head><meta name="ctrl-build" content="keep" /></head>'
  assert.equal(injectBuildMeta(already, "other"), already)
})
