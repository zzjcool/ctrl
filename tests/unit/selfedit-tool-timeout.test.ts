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

test("self_edit and apply_proposal carry a long timeout instead of the shared ten seconds", async () => {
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

    const LONG_TOOLS = [
      "self_edit",
      "apply_proposal",
      "reverify_proposal",
      "job_status",
      "delegate",
      "job_continue",
      "job_diff",
      "job_cleanup",
      "codemode",
    ]
    for (const name of LONG_TOOLS) {
      const tool = tools.find((candidate) => candidate.name === name)
      assert.ok(tool, `${name} must be advertised to the model`)
      assert.ok(
        tool.timeoutMs !== undefined && tool.timeoutMs > SHARED_TOOL_TIMEOUT_MS,
        `${name} must declare a timeout above the shared ${SHARED_TOOL_TIMEOUT_MS}ms, got ${tool.timeoutMs}`,
      )
    }

    const blocking = tools.find((tool) => tool.name === "job_status")
    assert.ok(blocking !== undefined && (blocking.timeoutMs ?? 0) >= 120_000, "job_status must be able to block for two minutes")

    const short = tools.filter((tool) => !LONG_TOOLS.includes(tool.name))
    for (const tool of short) {
      assert.equal(tool.timeoutMs, undefined, `${tool.name} should keep the shared timeout`)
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
