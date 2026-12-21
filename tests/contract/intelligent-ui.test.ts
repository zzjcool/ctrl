import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return { text: "(nothing to do)", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" }
    },
  }
}

let running: RunningServer
let root: string
let workspace: string

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-iui-contract-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-iui-contract-work-"))
  running = await startServer({
    root,
    agent: "iui-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    createLlm: () => idleLlm(),
  })
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

function base(): string {
  return `http://127.0.0.1:${running.port}`
}

test("intelligent-ui assets are public and the retired openui assets are gone", async () => {
  for (const file of ["iui.css", "iui.js", "iui-parse.js", "iui-expr.js", "iui-eval.js", "iui-catalog.js", "iui-send.js"]) {
    const response = await fetch(`${base()}/${file}`)
    assert.equal(response.status, 200, file)
    assert.ok((await response.text()).length > 20, file)
  }
  const css = await (await fetch(`${base()}/iui.css`)).text()
  assert.ok(css.includes(".fence-iui"))
  assert.ok(css.includes(".iui-metric"))
  assert.ok(css.includes(".iui-chart"))
  const js = await (await fetch(`${base()}/iui.js`)).text()
  assert.ok(js.includes("iuiPaint"))
  assert.ok(js.includes("issueNewTurn"))
  for (const gone of ["openui.css", "openui.js", "openui-dsl.js", "openui-components.js", "openui-send.js", "openui-action.js"]) {
    const response = await fetch(`${base()}/${gone}`)
    assert.equal(response.status, 404, gone)
  }
  const app = await (await fetch(`${base()}/app.js`)).text()
  assert.ok(app.includes("./iui-send.js"))
  assert.ok(!app.includes("openui"))
  const html = await (await fetch(`${base()}/index.html`)).text()
  assert.ok(html.includes("/iui.css"))
  assert.ok(!html.includes("openui"))
})
