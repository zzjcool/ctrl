import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import type { SelfEditGate } from "../../src/selfedit/gate.ts"
import { createTools } from "../../src/tools/index.ts"

const SHARED_TOOL_TIMEOUT_MS = 10_000

function fakeGate(): SelfEditGate {
  const stub = {
    start: async () => ({ ok: true, output: "started" }),
    apply: async () => {
      throw new Error("unused")
    },
    scheduleRestart: () => {},
  }
  return stub as unknown as SelfEditGate
}

test("only job_status carries a long timeout: it may block two minutes, every other control-plane tool returns at once", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-tool-timeout-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  try {
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
      selfEdit: fakeGate(),
    })

    const status = tools.find((tool) => tool.name === "job_status")
    assert.ok(status !== undefined, "job_status must be advertised to the model")
    assert.ok(
      (status.timeoutMs ?? 0) >= 120_000,
      `job_status must be able to block for two minutes, got ${status.timeoutMs}`,
    )

    const proposal = tools.find((tool) => tool.name === "proposal_action")
    assert.ok(proposal !== undefined, "proposal_action must be advertised to the model")
    assert.equal(
      proposal.timeoutMs,
      undefined,
      "proposal_action queues apply and reverify in the background and returns at once, so it must not hold the turn",
    )

    const short = tools.filter((tool) => tool.name !== "job_status")
    assert.ok(short.length >= 15, `the registry holds ${short.length} tools besides job_status`)
    for (const tool of short) {
      assert.equal(
        tool.timeoutMs,
        undefined,
        `${tool.name} returns at once and must inherit the shared ${SHARED_TOOL_TIMEOUT_MS}ms timeout, got ${tool.timeoutMs}`,
      )
    }
  } finally {
    index.close()
  }
})

test("a passing verification records how long it took, so ok:true is evidence", async () => {
  const { readFileSync } = await import("node:fs")
  const source = readFileSync(new URL("../../src/selfedit/gate.ts", import.meta.url), "utf8")
  const body = source.slice(source.indexOf("private async runVerify"))
  assert.match(body, /const startedAt = Date\.now\(\)/)
  assert.match(body, /durationMs: Date\.now\(\) - startedAt/, "a failure must still record its duration")
  assert.match(body, /if \(result\.ok\) \{[\s\S]{0,200}durationMs/, "a success must record its duration too")
  assert.match(body, /VERIFY_SUMMARY_CHARS/, "a success keeps the tail of the command output, not just a boolean")
})
