import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const scratch: string[] = []

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "ok",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

async function boot(agent: string): Promise<RunningServer> {
  return await startServer({
    root: await scratchDir("ctrl-boot-order-root-"),
    agent,
    workspace: await scratchDir("ctrl-boot-order-work-"),
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    heartbeatIdleMinutes: 0,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
  })
}

function balancedBlock(text: string, open: number): string {
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    if (char === "{") depth += 1
    if (char === "}") {
      depth -= 1
      if (depth === 0) return text.slice(open, index + 1)
    }
  }
  assert.fail("the block never closes")
}

test("buildContext binds the settled and exit hooks before the trigger scheduler starts", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  const settled = source.indexOf("ctx.turns.onSettled(() => {")
  const exit = source.indexOf("runner.onExit = jobExitHandler({")
  const tick = source.indexOf("startTriggerLoop(ctx)")
  assert.ok(settled > 0, "the settled hook is registered")
  assert.ok(exit > 0, "the exit handler is registered")
  assert.ok(tick > 0, "the trigger scheduler still starts")
  assert.ok(tick > settled, "a turn settled by the first tick must find the settled hook already bound")
  assert.ok(tick > exit, "a job exiting from the first tick must find the exit handler already bound")

  const close = source.indexOf("close: async () => {")
  assert.ok(close > 0)
  const body = balancedBlock(source, source.indexOf("{", close))
  assert.match(body, /try \{/, "close guards the shutdown steps")
  assert.match(body, /finally \{/, "close still finishes when a shutdown step throws")
  assert.match(body, /ctx\.stopSettingsPump\?\.\(\)/, "close detaches the settings pump listener")
  assert.match(body, /ctx\.triggerScheduler\?\.stop\(\)/, "close stops the trigger scheduler")
  assert.match(body, /ctx\.memory\.close\(\)/, "close releases the database")
})

test("a failing turn shutdown still closes the http server and the database", async () => {
  const running = await boot(`boot-order-${Math.random().toString(36).slice(2, 8)}`)
  const shutdown = running.ctx.turns.shutdown.bind(running.ctx.turns)
  running.ctx.turns.shutdown = async () => {
    throw new Error("turns exploded")
  }
  try {
    await assert.rejects(running.close(), /turns exploded/, "the turn shutdown error still surfaces")
    assert.equal(running.server.listening, false, "the http server was closed anyway")
    assert.equal(running.ctx.memory.handle(), undefined, "the memory database was closed anyway")
  } finally {
    running.ctx.turns.shutdown = shutdown
    if (running.server.listening) await running.close()
  }
})
