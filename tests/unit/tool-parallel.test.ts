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
    assert.deepEqual(parallel, ["capability_get", "capability_list", "focus_inspect", "job_status", "recall", "role_get", "role_list", "search_context", "tool_help"])
    for (const name of ["focus_open", "focus_message", "focus_drop", "answer_question", "proposal_action", "remember", "job_stop"]) {
      const tool = tools.find((candidate) => candidate.name === name)
      assert.ok(tool !== undefined, `${name} must exist`)
      assert.notEqual(tool.parallel, true, `${name} writes state and must stay sequential`)
    }
  } finally {
    index.close()
  }
})

test("search_context accepts several queries in one call", () => {
  const source = readFileSync(path.join(repoRoot, "src/memory/tools.ts"), "utf8")
  assert.match(source, /queries: \{/)
  assert.match(source, /MAX_SEARCH_QUERIES,/)
  assert.ok(MAX_SEARCH_QUERIES >= 2, "batching one query is pointless")
})
