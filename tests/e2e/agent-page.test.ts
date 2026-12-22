import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

let running: RunningServer

let root = ""

let workspace = ""

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-agent-page-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-agent-page-work-"))
  running = await startServer({
    root,
    agent: "agent-page",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
  })
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

async function served(requestPath: string): Promise<{ status: number; body: string; type: string }> {
  const response = await fetch(`http://127.0.0.1:${running.port}${requestPath}`)
  return {
    status: response.status,
    body: await response.text(),
    type: response.headers.get("content-type") ?? "",
  }
}

test("the served page folds the agent view into the focus panel and drops the old pages", async () => {
  const page = await served("/index.html")
  assert.equal(page.status, 200)
  assert.match(page.type, /text\/html/)
  assert.equal(page.body.includes('<span class="side-name">agent</span>'), false, "the agent rail row is gone")
  assert.equal(page.body.includes('data-work-open="worker"'), false, "no rail row opens a worker page")
  assert.equal(page.body.includes('data-work-page="worker"'), false, "the worker page left the work column")
  assert.equal(page.body.includes('aria-label="agent"'), false, "the agent section left the sidebar")
  const focusRow = page.body.slice(page.body.indexOf('data-work-open="focus"'), page.body.indexOf("</button>", page.body.indexOf('data-work-open="focus"')))
  assert.equal(focusRow.includes('id="focus-count"'), false, "the focus row carries no third active counter")
  assert.match(focusRow, /id="focus-unread-pill"/, "the numeric unread capsule stays")
  assert.match(focusRow, /id="focus-dot"/, "the wait dot stays")
  assert.equal(focusRow.includes('title="focus"'), false, "the native title bubble is gone")
  assert.equal(focusRow.includes("worker-count"), false, "the focus row carries no worker badge")
  const memoryRow = page.body.slice(page.body.indexOf('data-work-open="memory"'), page.body.indexOf("</button>", page.body.indexOf('data-work-open="memory"')))
  assert.equal(memoryRow.includes("side-count"), false, "the memory row carries no informational badge")
  assert.equal(page.body.includes("memory-btn-count"), false, "no empty memory badge container survives")
  assert.match(page.body, /<section class="work-page" data-work-page="job" aria-label="job" hidden>/)
  assert.match(page.body, /id="job-panel"/)
  assert.match(page.body, /id="job-detail"/)
  assert.match(page.body, /<link rel="stylesheet" href="\/agent-tree\.css" \/>/, "the worker dot rules stay served")
  assert.equal(page.body.includes('id="worker-list"'), false, "the old worker list left with its page")
})

test("the agent tree stylesheet is public and carries the focus-root and twig rules", async () => {
  const sheet = await served("/agent-tree.css")
  assert.equal(sheet.status, 200)
  assert.match(sheet.type, /text\/css/)
  assert.match(sheet.body, /\.worker-root \{[\s\S]*?background: var\(--surface-soft\)/)
  assert.match(sheet.body, /\.worker-dot \{[\s\S]*?width: 8px;[\s\S]*?height: 8px/)
  assert.equal(sheet.body.includes(".worker-root::before"), false, "the focus card paints one status dot, inside its state chip")
  assert.match(sheet.body, /\.worker-branch\[data-ended="1"\] \.worker-root-title \{ color: var\(--fg-muted\); \}/)
  assert.match(sheet.body, /\.worker-twigs \{[\s\S]*?border-left: 1px solid var\(--line-strong\)/)
  assert.match(sheet.body, /\.worker-twigs > \.worker-item::before \{[\s\S]*?width: 16px;[\s\S]*?border-top: 1px solid var\(--line-strong\)/)
  assert.match(sheet.body, /@media \(max-width: 919px\) \{[\s\S]*?\.worker-twigs \{ padding-left: 16px; \}/)
})
