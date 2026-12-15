import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { formatHash, legacyHash, pageKnown, parseHash, routePages, sameRoute } from "../../src/web/public/route.js"
import { moduleText } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const source = readFileSync(path.join(repoRoot, "src/web/public/route.js"), "utf8")

test("the address knows exactly the five surfaces the nav offers", () => {
  assert.deepEqual(routePages(), ["focus", "worker", "memory", "observe", "settings"])
  assert.equal(pageKnown("focus"), true)
  assert.equal(pageKnown("inbox"), false)
  assert.equal(pageKnown(""), false)
  assert.equal(pageKnown(null), false)
})

test("one page is one segment, a detail is the same segment plus its id", () => {
  assert.deepEqual(parseHash("#/focus"), { page: "focus", id: null, ok: true })
  assert.deepEqual(parseHash("#/focus/foc-1"), { page: "focus", id: "foc-1", ok: true })
  assert.deepEqual(parseHash("#focus/foc-1"), { page: "focus", id: "foc-1", ok: true })
  assert.deepEqual(parseHash("#/focus/foc-1/"), { page: "focus", id: "foc-1", ok: true })
  assert.deepEqual(parseHash("#/agent"), { page: "worker", id: null, ok: true })
  assert.deepEqual(parseHash("#/agent/job-9"), { page: "worker", id: "job-9", ok: true })
})

test("the old worker name is a redirect target, not a route of its own", () => {
  assert.equal(legacyHash("#/worker"), "#/agent")
  assert.equal(legacyHash("#/worker/job-9"), "#/agent/job-9")
  assert.equal(legacyHash("#worker/job%209"), "#/agent/job%209")
  assert.equal(legacyHash("#/agent"), "")
  assert.equal(legacyHash("#/focus/worker"), "")
  assert.equal(legacyHash(""), "")
  assert.deepEqual(parseHash("#/worker"), { page: null, id: null, ok: false })
  assert.deepEqual(parseHash(legacyHash("#/worker/job-9")), { page: "worker", id: "job-9", ok: true })
})

test("no address is the menu, and a page nobody registered is refused", () => {
  for (const empty of ["", "#", "#/", "#//"]) {
    assert.deepEqual(parseHash(empty), { page: null, id: null, ok: true }, `${JSON.stringify(empty)} is the menu`)
  }
  assert.deepEqual(parseHash("#/inbox"), { page: null, id: null, ok: false })
  assert.deepEqual(parseHash("#/focus/foc-1/extra"), { page: "focus", id: null, ok: false })
  assert.deepEqual(parseHash(undefined), { page: null, id: null, ok: true })
})

test("a broken id keeps its page so the reader lands on the list, not nowhere", () => {
  assert.deepEqual(parseHash("#/focus/%E0%A4%A"), { page: "focus", id: null, ok: false })
  assert.deepEqual(parseHash("#/focus/"), { page: "focus", id: null, ok: true })
  assert.deepEqual(parseHash("#/agent/   "), { page: "worker", id: null, ok: true })
})

test("format writes what parse reads, and round-trips the awkward ids", () => {
  assert.equal(formatHash("focus", null), "#/focus")
  assert.equal(formatHash("focus", ""), "#/focus")
  assert.equal(formatHash("focus", "foc-1"), "#/focus/foc-1")
  assert.equal(formatHash("agent", "job-9"), "")
  assert.equal(formatHash("worker", null), "#/agent")
  assert.equal(formatHash("worker", "job 9/1"), "#/agent/job%209%2F1")
  assert.deepEqual(parseHash(formatHash("worker", "job 9/1")), { page: "worker", id: "job 9/1", ok: true })
  assert.equal(formatHash(null, "foc-1"), "")
  assert.equal(formatHash("inbox", "x"), "")
})

test("two addresses are the same surface only when page and id both match", () => {
  assert.equal(sameRoute(parseHash("#/focus/foc-1"), { page: "focus", id: "foc-1" }), true)
  assert.equal(sameRoute(parseHash("#/focus"), { page: "focus", id: null }), true)
  assert.equal(sameRoute(parseHash("#/focus"), { page: "focus", id: "foc-1" }), false)
  assert.equal(sameRoute(parseHash("#"), { page: null, id: null }), true)
  assert.equal(sameRoute(parseHash("#/agent"), { page: "worker", id: null }), true)
  assert.equal(sameRoute(null, { page: null, id: null }), true)
})

test("route.js is pure: no document, no window, no history of its own", () => {
  assert.doesNotMatch(source, /\bdocument\b|\bwindow\b|\bglobalThis\b|\bhistory\.|\blocation\./)
})

test("the address module and the work module name the same five pages", () => {
  const work = moduleText("work.js")
  const listed = /const WORK_NAMES = \[([^\]]+)\]/u.exec(work)?.[1]
  assert.ok(listed, "work.js still declares WORK_NAMES as one literal list")
  const names = listed.split(",").map((part) => part.trim().replace(/^"|"$/g, "")).filter((part) => part !== "")
  assert.deepEqual(names, routePages())
})
