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

test("the served agent page uses agent wording and keeps the worker route keys", async () => {
  const page = await served("/index.html")
  assert.equal(page.status, 200)
  assert.match(page.type, /text\/html/)
  assert.match(page.body, /<section class="side-block" aria-label="agent">/)
  assert.match(page.body, /data-work-open="worker"[^>]*>[\s\S]*?<span class="side-name">agent<\/span>/)
  assert.match(page.body, /<section class="work-page" data-work-page="worker" aria-label="agent" hidden>/)
  assert.match(page.body, /<link rel="stylesheet" href="\/agent-tree\.css" \/>/)
  assert.match(page.body, /id="worker-list"/)
  assert.match(page.body, /没有 agent，在对话里输入，让它派一个/)
  assert.match(page.body, /agent 列表读不出来：下面是上次读到的。/)
  assert.equal(page.body.includes('<span class="side-name">worker</span>'), false)
  assert.equal(page.body.includes("没有 worker，"), false)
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
