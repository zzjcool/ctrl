import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { MAX_SEARCH_QUERIES } from "../../src/memory/tools.ts"
import { createTools } from "../../src/tools/index.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("only the read-only tools are marked parallel", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-parallel-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  try {
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
    })
    const parallel = tools.filter((tool) => tool.parallel === true).map((tool) => tool.name).sort()
    assert.deepEqual(parallel, ["job_status", "recall", "search_context"])
    for (const name of ["delegate", "job_stop", "focus_set", "remember"]) {
      const tool = tools.find((candidate) => candidate.name === name)
      assert.ok(tool !== undefined, `${name} must exist`)
      assert.notEqual(tool.parallel, true, `${name} writes state and must stay sequential`)
    }
  } finally {
    index.close()
  }
})

test("the engine maps the flag onto the sdk execution mode", () => {
  const source = readFileSync(path.join(repoRoot, "src/engine/sdk-agent.ts"), "utf8")
  assert.match(source, /executionMode: \(tool\.parallel === true \? "parallel" : "sequential"\)/)
})

test("search_context accepts several queries in one call", () => {
  const source = readFileSync(path.join(repoRoot, "src/memory/tools.ts"), "utf8")
  assert.match(source, /queries: \{/)
  assert.match(source, /MAX_SEARCH_QUERIES,/)
  assert.ok(MAX_SEARCH_QUERIES >= 2, "batching one query is pointless")
})
