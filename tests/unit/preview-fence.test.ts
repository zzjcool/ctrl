import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { previewParse, renderMarkdown } from "../../src/web/public/markdown.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function previewFence(body: string, lang = "preview"): string {
  return renderMarkdown(`\`\`\`${lang}\n${body}\n\`\`\``)
}

function sourceOf(html: string): string | null {
  const found = /data-preview-src="([^"]*)"/.exec(html)
  return found ? found[1] : null
}

test("a preview fence on the opened line is a host with one path", () => {
  const html = previewFence("/tmp/focus-redesign/demo.html")
  assert.match(html, /class="fence fence-preview"/)
  assert.match(html, /data-preview-state="pending"/)
  assert.equal(sourceOf(html), "/tmp/focus-redesign/demo.html")
  assert.deepEqual(previewParse("/tmp/focus-redesign/demo.html"), {
    ok: true,
    paths: ["/tmp/focus-redesign/demo.html"],
  })
})

test("the path may sit on the fence line itself", () => {
  const html = renderMarkdown("```preview /tmp/focus-redesign/demo.html\n```")
  assert.equal(sourceOf(html), "/tmp/focus-redesign/demo.html")
})

test("a fence with several paths keeps every one, in order", () => {
  const body = ["/tmp/a/one.html", "/tmp/b/two.htm", "/tmp/c/three.html"].join("\n")
  const html = previewFence(body)
  assert.equal(sourceOf(html), body)
  assert.deepEqual(previewParse(body), {
    ok: true,
    paths: ["/tmp/a/one.html", "/tmp/b/two.htm", "/tmp/c/three.html"],
  })
})

test("comment lines and blank lines are not paths", () => {
  const body = ["# the redesign draft", "", "  /tmp/a/one.html  ", "# a second note", "/tmp/b/two.html"].join("\n")
  assert.deepEqual(previewParse(body), { ok: true, paths: ["/tmp/a/one.html", "/tmp/b/two.html"] })
})

test("an empty fence is invalid and shows the note instead of a card", () => {
  const html = previewFence("# only a note")
  assert.match(html, /data-preview-state="invalid"/)
  assert.equal(sourceOf(html), null)
  assert.match(html, /这个引用预览没有可用的路径/)
  assert.equal(previewParse(" \n# nothing\n").ok, false)
  assert.equal(previewParse("").ok, false)
})

test("a relative path is not a machine path and is refused", () => {
  assert.equal(previewParse("demo.html").ok, false)
  assert.equal(previewParse("./demo.html").ok, false)
  assert.equal(previewFence("demo.html").includes("data-preview-src"), false)
})

test("an unclosed preview fence stays a code block and never becomes a host", () => {
  const html = renderMarkdown("```preview\n/tmp/a/one.html")
  assert.equal(html.includes("data-preview-src"), false)
  assert.equal(html.includes("fence-preview"), false)
  assert.match(html, /\/tmp\/a\/one\.html/)
})

test("another language keeps its code block", () => {
  const html = previewFence("/tmp/a/one.html", "text")
  assert.equal(html.includes("data-preview-src"), false)
  assert.match(html, /class="fence"/)
})

test("the preview panel stylesheet is served without a login", () => {
  const html = read("src/web/public/index.html")
  const styles = html.indexOf('href="/styles.css"')
  const preview = html.indexOf('href="/preview.css"')
  assert.ok(preview >= 0, "index.html links the panel stylesheet")
  assert.ok(styles >= 0 && preview > styles, "preview.css overrides, so it loads after styles.css")
  assert.match(read("src/server/auth.ts"), /"\/preview\.css",/, "the pairing page must be able to load it")
})
