import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { formatHash, legacyHash, pageKnown, parseHash, routePages, sameRoute } from "../../src/web/public/route.js"
import { moduleText } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const source = readFileSync(path.join(repoRoot, "src/web/public/route.js"), "utf8")

test("the address knows the focus list, the job detail and every work surface", () => {
  assert.deepEqual(routePages(), ["focus", "job", "memory", "observe", "roles", "machines", "capabilities", "triggers", "settings"])
  assert.equal(pageKnown("focus"), true)
  assert.equal(pageKnown("job"), true)
  assert.equal(pageKnown("roles"), true)
  assert.equal(pageKnown("capabilities"), true)
  assert.equal(pageKnown("triggers"), true)
  assert.equal(pageKnown("worker"), false)
  assert.equal(pageKnown("agent"), false)
  assert.equal(pageKnown("inbox"), false)
  assert.equal(pageKnown(""), false)
  assert.equal(pageKnown(null), false)
})

test("one page is one segment, a detail is the same segment plus its id", () => {
  assert.deepEqual(parseHash("#/focus"), { page: "focus", id: null, ok: true })
  assert.deepEqual(parseHash("#/focus/foc-1"), { page: "focus", id: "foc-1", ok: true })
  assert.deepEqual(parseHash("#focus/foc-1"), { page: "focus", id: "foc-1", ok: true })
  assert.deepEqual(parseHash("#/focus/foc-1/"), { page: "focus", id: "foc-1", ok: true })
  assert.deepEqual(parseHash("#/job"), { page: "job", id: null, ok: true })
  assert.deepEqual(parseHash("#/job/job-9"), { page: "job", id: "job-9", ok: true })
  assert.deepEqual(parseHash("#/roles"), { page: "roles", id: null, ok: true })
  assert.deepEqual(parseHash("#/roles/new"), { page: "roles", id: "new", ok: true })
  assert.deepEqual(parseHash("#/roles/role-1"), { page: "roles", id: "role-1", ok: true })
  assert.deepEqual(parseHash("#/triggers"), { page: "triggers", id: null, ok: true })
  assert.deepEqual(parseHash("#/triggers/trg-1"), { page: "triggers", id: "trg-1", ok: true })
  assert.equal(formatHash("roles", null), "#/roles")
  assert.equal(formatHash("roles", "new"), "#/roles/new")
  assert.deepEqual(parseHash("#/agent"), { page: null, id: null, ok: false })
  assert.deepEqual(parseHash("#/agent/job-9"), { page: null, id: null, ok: false })
})

test("the old agent and worker names redirect to the focus list instead of 404", () => {
  assert.equal(legacyHash("#/agent"), "#/focus")
  assert.equal(legacyHash("#/agent/job-9"), "#/focus")
  assert.equal(legacyHash("#/worker"), "#/focus")
  assert.equal(legacyHash("#/worker/job-9"), "#/focus")
  assert.equal(legacyHash("#worker/job%209"), "#/focus")
  assert.equal(legacyHash("#/focus/worker"), "")
  assert.equal(legacyHash(""), "")
  assert.deepEqual(parseHash(legacyHash("#/worker/job-9")), { page: "focus", id: null, ok: true })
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
  assert.deepEqual(parseHash("#/job/   "), { page: "job", id: null, ok: true })
})

test("format writes what parse reads, and round-trips the awkward ids", () => {
  assert.equal(formatHash("focus", null), "#/focus")
  assert.equal(formatHash("focus", ""), "#/focus")
  assert.equal(formatHash("focus", "foc-1"), "#/focus/foc-1")
  assert.equal(formatHash("agent", "job-9"), "")
  assert.equal(formatHash("worker", null), "")
  assert.equal(formatHash("job", null), "#/job")
  assert.equal(formatHash("job", "20261209T030231Z-8f2cc9"), "#/job/20261209T030231Z-8f2cc9")
  assert.equal(formatHash("job", "job 9/1"), "#/job/job%209%2F1")
  assert.deepEqual(parseHash(formatHash("job", "job 9/1")), { page: "job", id: "job 9/1", ok: true })
  assert.equal(formatHash(null, "foc-1"), "")
  assert.equal(formatHash("inbox", "x"), "")
})

test("two addresses are the same surface only when page and id both match", () => {
  assert.equal(sameRoute(parseHash("#/focus/foc-1"), { page: "focus", id: "foc-1" }), true)
  assert.equal(sameRoute(parseHash("#/focus"), { page: "focus", id: null }), true)
  assert.equal(sameRoute(parseHash("#/focus"), { page: "focus", id: "foc-1" }), false)
  assert.equal(sameRoute(parseHash("#"), { page: null, id: null }), true)
  assert.equal(sameRoute(parseHash("#/job"), { page: "job", id: null }), true)
  assert.equal(sameRoute(null, { page: null, id: null }), true)
})

test("route.js is pure: no document, no window, no history of its own", () => {
  assert.doesNotMatch(source, /\bdocument\b|\bwindow\b|\bglobalThis\b|\bhistory\.|\blocation\./)
})

test("the address module and the work module name the same pages", () => {
  const work = moduleText("work.js")
  const listed = /const WORK_NAMES = \[([^\]]+)\]/u.exec(work)?.[1]
  assert.ok(listed, "work.js still declares WORK_NAMES as one literal list")
  const names = listed.split(",").map((part) => part.trim().replace(/^"|"$/g, "")).filter((part) => part !== "")
  assert.deepEqual(names, routePages())
})
