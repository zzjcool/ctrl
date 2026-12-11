import assert from "node:assert/strict"
import type { ServerResponse } from "node:http"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { jobPaths, writeJobMeta } from "../../src/jobs/store.ts"
import { DETAIL_MAX_CHARS, clampDetailOffset, handleJobsRoute } from "../../src/server/job-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

const started = new Date("2026-12-09T03:00:00.000Z")

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

const ID = "20261209T030000Z-page01"

const plainLines = Array.from({ length: 2_000 }, (_, index) => `line ${String(index).padStart(4, "0")} ${"z".repeat(90)}`)
const wholeLog = plainLines.join("\n") + "\n"

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-detail-page-"))
  scratch.push(dir)
  await mkdir(jobPaths(dir, ID).dir, { recursive: true })
  writeJobMeta(dir, {
    id: ID,
    task: "a long log",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "off",
    startedAt: started.toISOString(),
    pid: process.pid,
    exitedAt: started.toISOString(),
    code: 0,
  })
  await writeFile(jobPaths(dir, ID).logPath, wholeLog)
  return dir
}

interface Captured {
  status: number
  body: Record<string, any>
}

function fakeResponse(): { response: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: {} }
  const response = {
    writableEnded: false,
    writeHead(status: number) {
      captured.status = status
      return response
    },
    end(body: string) {
      captured.body = body === "" ? {} : (JSON.parse(body) as Record<string, any>)
      response.writableEnded = true
      return response
    },
  }
  return { response: response as unknown as ServerResponse, captured }
}

async function detail(agentHome: string, query: string): Promise<Captured> {
  const { response, captured } = fakeResponse()
  const url = new URL(`http://127.0.0.1/api/jobs/${ID}${query}`)
  await handleJobsRoute(response, { agentHome } as unknown as AppContext, "GET", ID, url)
  return captured
}

const trimmed = wholeLog.trimEnd()

test("an absent or zero offset still returns the same tail the drawer already reads", async () => {
  const agentHome = await home()
  const bare = await detail(agentHome, "")
  assert.equal(bare.status, 200)
  assert.equal(bare.body.offset, 0)
  assert.equal(bare.body.hasMore, true, "the log is longer than one window")
  assert.equal(bare.body.truncated, true)
  assert.equal(bare.body.log, trimmed.slice(-DETAIL_MAX_CHARS), "the default window is unchanged")
  assert.equal(bare.body.log.length, DETAIL_MAX_CHARS)

  const zero = await detail(agentHome, "?offset=0")
  assert.deepEqual(zero.body, bare.body, "offset=0 is the same request as no offset at all")
})

test("an offset walks back through the log and the two windows join without a seam", async () => {
  const agentHome = await home()
  const first = await detail(agentHome, "")
  const second = await detail(agentHome, `?offset=${DETAIL_MAX_CHARS}`)
  assert.equal(second.status, 200)
  assert.equal(second.body.offset, DETAIL_MAX_CHARS)
  assert.equal(second.body.log, trimmed.slice(-2 * DETAIL_MAX_CHARS, -DETAIL_MAX_CHARS), "the window ends where the first one starts")
  assert.equal(second.body.log + first.body.log, trimmed.slice(-2 * DETAIL_MAX_CHARS), "the two pages are contiguous")
  assert.equal(second.body.hasMore, true, "the log is longer than two windows")

  const last = await detail(agentHome, `?offset=${3 * DETAIL_MAX_CHARS}`)
  assert.equal(last.body.hasMore, false, "the beginning of the log is the last page")
  assert.equal(last.body.log, trimmed.slice(0, trimmed.length - 3 * DETAIL_MAX_CHARS), "the last page stops at the first character")
})

test("an offset past the start still answers, with an empty page and no more to fetch", async () => {
  const agentHome = await home()
  const past = await detail(agentHome, `?offset=${trimmed.length + 5_000}`)
  assert.equal(past.status, 200)
  assert.equal(past.body.log, "")
  assert.equal(past.body.hasMore, false)
  assert.equal(past.body.truncated, false)
  assert.equal(past.body.offset, trimmed.length + 5_000)
})

test("a negative or non numeric offset is treated as zero instead of failing", async () => {
  const agentHome = await home()
  const base = await detail(agentHome, "")
  for (const query of ["?offset=-900", "?offset=nonsense", "?offset=", "?offset=1.5"]) {
    const page = await detail(agentHome, query)
    assert.equal(page.status, 200, `${query} must not fail the request`)
    assert.equal(page.body.offset, 0, `${query} normalizes to zero`)
    assert.equal(page.body.log, base.body.log)
  }
  assert.equal(clampDetailOffset(null), 0)
  assert.equal(clampDetailOffset("-3"), 0)
  assert.equal(clampDetailOffset("60000"), 60_000)
})

test("the line count is the whole log's count and does not follow the offset", async () => {
  const agentHome = await home()
  const first = await detail(agentHome, "")
  const older = await detail(agentHome, "?offset=50000")
  assert.equal(first.body.lines, plainLines.length, "lines keeps counting the whole log, not the page")
  assert.equal(older.body.lines, plainLines.length, "walking back a page does not inflate the counter")
  assert.equal(older.body.tail, first.body.tail, "the tail always describes the end of the log")
})

test("paging keeps the tail of the log readable at every offset", async () => {
  const agentHome = await home()
  const pages: string[] = []
  let offset = 0
  for (let step = 0; step < 4; step += 1) {    const page = await detail(agentHome, offset === 0 ? "" : `?offset=${offset}`)
    pages.unshift(String(page.body.log))
    if (page.body.hasMore !== true) break
    offset += String(page.body.log).length
  }
  assert.equal(pages.join("").length, trimmed.length, "four pages cover the whole log once")
  assert.equal(pages.join(""), trimmed, "the pages reassemble the log without losing or duplicating a character")
})
