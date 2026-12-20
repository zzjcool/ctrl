import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleUrl = new URL("../../src/web/public/deliverable-preview.js", import.meta.url).href
const previews = (await import(moduleUrl)) as Record<string, any>
const doc = (globalThis as unknown as Record<string, any>).document

function metaReply(exists: boolean, bytes = 0): unknown {
  return reply({ exists, bytes })
}

test("preview references are read from .previews paths, links, backticks and API URLs in order", () => {
  const text = [
    "只读核实报告已写入 /root/code/ctrl/.previews/capability-preview-probe.html（25,804 字节，自包含 <150KB）",
    "另见 `报告.previews/ctrl-capabilities-phase1.html，以及 [对照](/root/code/ctrl/.previews/phase1.html)。",
    "预览：/api/v1/preview?path=preview-20261220-043724-046.html",
    "编码路径：/api/preview?path=%2Froot%2Fcode%2Fctrl%2F.previews%2Fencoded-report.html",
    "裸时间戳 preview-20261221-010203-004.html 与重复 .previews/phase1.html",
    "重复 preview-20261220-043724-046.html",
  ].join("\n")
  assert.deepEqual(previews.extractPreviewFiles(text), [
    "capability-preview-probe.html",
    "ctrl-capabilities-phase1.html",
    "phase1.html",
    "preview-20261220-043724-046.html",
    "encoded-report.html",
    "preview-20261221-010203-004.html",
  ])
})

test("only html preview names match and code examples or traversal names are ignored", () => {
  const text = [
    "index.html src/web/public/index.html dist/web/public/index.html",
    "notes.txt .previews/notes.txt .previews/foo.html.bak",
    "preview-2026122-043724-046.html preview-20261220-043724-046.htm",
    "/api/v1/preview?path=../secret.html",
    "/api/v1/preview?path=",
  ].join("\n")
  assert.deepEqual(previews.extractPreviewFiles(text), ["preview-20261220-043724-046.htm"])
  assert.deepEqual(previews.extractPreviewFiles(""), [])
})

test("byte sizes read as grouped byte counts", () => {
  assert.equal(previews.formatPreviewBytes(25804), "25,804 字节")
  assert.equal(previews.formatPreviewBytes(232610), "232,610 字节")
  assert.equal(previews.formatPreviewBytes(0), "")
  assert.equal(previews.formatPreviewBytes(Number.NaN), "")
})

test("mountPreviewCards asks for metadata and keeps only existing reports in first-seen order", async () => {
  previews.resetDeliverablePreviewCache()
  resetRequests()
  respondWith((call) => {
    if (call.path === "/api/v1/preview?path=a.html&meta=1") return metaReply(true, 1024)
    if (call.path === "/api/v1/preview?path=b.html&meta=1") return metaReply(true, 25804)
    if (call.path === "/api/v1/preview?path=preview-20261220-043724-046.html&meta=1") return metaReply(true, 4096)
    return metaReply(false)
  })
  const parent = doc.createElement("div") as FakeElement
  const text = "A .previews/a.html and .previews/missing.html and /root/code/ctrl/.previews/a.html and preview-20261220-043724-046.html and [B](/api/v1/preview?path=b.html)"
  await previews.mountPreviewCards(parent, text)
  const box = parent.querySelector(".focus-detail-previews") as FakeElement | null
  assert.ok(box, "a preview section is appended once a report exists")
  const cards = box.querySelectorAll(".preview-card") as FakeElement[]
  assert.deepEqual(
    cards.map((card) => card.getAttribute("data-preview-path")),
    ["a.html", "preview-20261220-043724-046.html", "b.html"],
  )
  assert.ok(String(cards[2]?.innerHTML).includes("b.html"))
  assert.ok(String(cards[2]?.innerHTML).includes("25,804 字节"))
  assert.ok(String(cards[2]?.innerHTML).includes("查看预览"))
  assert.ok(String(cards[2]?.innerHTML).includes("preview-chevron"))
  assert.equal((cards[0]?.classList as any).contains("focus-preview-card"), true)
  const metaCalls = requests.filter((call) => call.path.endsWith("&meta=1")).map((call) => call.path)
  assert.deepEqual(metaCalls, [
    "/api/v1/preview?path=a.html&meta=1",
    "/api/v1/preview?path=missing.html&meta=1",
    "/api/v1/preview?path=preview-20261220-043724-046.html&meta=1",
    "/api/v1/preview?path=b.html&meta=1",
  ])
  const second = doc.createElement("div") as FakeElement
  await previews.mountPreviewCards(second, text)
  assert.equal(requests.filter((call) => call.path.endsWith("&meta=1")).length, 4, "a second render reads the cache")
})

test("a missing or unreadable report produces no card and no preview section", async () => {
  previews.resetDeliverablePreviewCache()
  resetRequests()
  respondWith(() => metaReply(false))
  const parent = doc.createElement("div") as FakeElement
  await previews.mountPreviewCards(parent, "看 .previews/nope.html 和 /api/v1/preview?path=absent.html")
  assert.equal(parent.querySelector(".focus-detail-previews"), null)
  assert.equal(parent.querySelectorAll(".preview-card").length, 0)
  assert.equal(requests.length, 2)
})
