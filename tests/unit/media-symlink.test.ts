import assert from "node:assert/strict"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { viewableImage } from "../../src/media/images.ts"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const dirs: string[] = []

after(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(path.join("/tmp", prefix))
  dirs.push(dir)
  return dir
}

function outsideRoot(prefix: string): string {
  const dir = mkdtempSync(path.join("/var/tmp", prefix))
  dirs.push(dir)
  return dir
}

test("a real image under /tmp stays viewable even though the temp root resolves elsewhere", () => {
  const home = scratch("ctrl-media-link-home-")
  const picture = path.join(tempRoot("ctrl-media-real-"), "shot.png")
  writeFileSync(picture, PNG_1X1)

  assert.deepEqual(
    viewableImage(picture, home),
    { path: picture },
    "on macOS /tmp is a link to /private/tmp, and the real file must still pass",
  )
})

test("a symlink that points out of the view roots is refused", () => {
  const home = scratch("ctrl-media-link-home-")
  const root = tempRoot("ctrl-media-link-")
  const link = path.join(root, "escape.png")
  symlinkSync("/etc/hosts", link)
  const refused = viewableImage(link, home)
  assert.ok("error" in refused, "a link to /etc/hosts must not pass")
  assert.match(refused.error, /must live under/, "the refusal names the containment rule")

  const outside = path.join(outsideRoot("ctrl-media-link-outside-"), "outside.png")
  writeFileSync(outside, PNG_1X1)
  const outward = path.join(root, "outward.png")
  symlinkSync(outside, outward)
  const escaped = viewableImage(outward, home)
  assert.ok("error" in escaped, "a link to an image outside the roots must not pass")
  assert.match(escaped.error, /must live under/)

  const rooted = path.join(root, "root.png")
  symlinkSync("/", rooted)
  const directory = viewableImage(rooted, home)
  assert.ok("error" in directory, "a link to the filesystem root is not a picture")

  const homeLink = path.join(home, "home-escape.png")
  symlinkSync("/etc/hosts", homeLink)
  const fromHome = viewableImage(homeLink, home)
  assert.ok("error" in fromHome, "the agent home is guarded the same way")
  assert.match(fromHome.error, /must live under/)
})

test("a symlink that stays inside the temp root still works, and a dangling target does not", () => {
  const home = scratch("ctrl-media-link-home-")
  const root = tempRoot("ctrl-media-link-inside-")
  const picture = path.join(root, "shot.png")
  writeFileSync(picture, PNG_1X1)
  const bridged = path.join(root, "bridged.png")
  symlinkSync(picture, bridged)
  assert.deepEqual(viewableImage(bridged, home), { path: bridged }, "a link inside a view root is still an image")

  const dangling = path.join(root, "dangling.png")
  symlinkSync(path.join(root, "missing.png"), dangling)
  const missing = viewableImage(dangling, home)
  assert.ok("error" in missing, "a dangling link is not an image")
  assert.match(missing.error, /no such file/)
})
