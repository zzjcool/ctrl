import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { closeStore, createSession } from "../../src/engine/log.ts"
import { __resetAgentSessionCacheForTests, agentEvents } from "../../src/server/agent-routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

const LOG_ID = "main"

const PNG_16_12 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAYAAABr5z2BAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAGklEQVR4nGNkYPhfz0ABYKFE86gBowYMHgMA0EsBrO0bd+gAAAAASUVORK5CYII=",
  "base64",
)

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const dirs: string[] = []

after(() => {
  closeStore()
  for (const dir of dirs) rmTreeSync(dir)
})

function eventsUrl(query: string): URL {
  return new URL(`http://127.0.0.1/api/agent/events${query}`)
}

test("events carry media dimensions only for referenced stored images, cached by path mtime and size", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-media-events-"))
  dirs.push(home)
  const media = path.join(home, "media")
  mkdirSync(media, { recursive: true })
  const shot = path.join(media, "20260101T000000Z-aaaaaa.png")
  const corrupt = path.join(media, "20260101T000000Z-bbbbbb.png")
  const unused = path.join(media, "20260101T000000Z-cccccc.png")
  writeFileSync(shot, PNG_16_12)
  writeFileSync(corrupt, Buffer.from("not an image"))
  writeFileSync(unused, PNG_1X1)

  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" })
  session.appendUserMessage(`看 [image:${shot}] 和 [image:${corrupt}] 还有 [image:/tmp/shot.png]`)
  __resetAgentSessionCacheForTests()

  const first = agentEvents(home, eventsUrl("?since=0"))
  assert.deepEqual(first.media[shot], { width: 16, height: 12 })
  assert.equal(first.media[corrupt], undefined, "an unreadable image is silently ignored")
  assert.equal(first.media["/tmp/shot.png"], undefined, "only /media images are probed")
  assert.equal(first.media[unused], undefined, "an image the page never references is not probed")
  assert.equal(Object.keys(first.media).length, 1)

  writeFileSync(shot, PNG_1X1)
  const second = agentEvents(home, eventsUrl("?since=0"))
  assert.deepEqual(second.media[shot], { width: 1, height: 1 }, "a changed mtime/size invalidates the cached dimensions")
})
