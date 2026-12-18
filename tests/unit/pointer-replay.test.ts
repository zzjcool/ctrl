import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSearchContextTool } from "../../src/memory/tools.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

function context() {
  return { cwd: "/w", allowBash: false, timeoutMs: 1_000, maxOutputChars: 8_000 }
}

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

test("search_context reads a pointered tool result back verbatim", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-pointer-replay-"))
  dirs.push(home)
  const eventsFile = path.join(home, "events.jsonl")
  const lines = [
    { id: "a", seq: 1, ts: "2026-11-30T00:00:00.000Z", type: "user_message", data: { text: "run it" } },
    {
      id: "b",
      seq: 2,
      ts: "2026-11-30T00:00:01.000Z",
      type: "tool_result",
      data: { callId: "c1", name: "bash", ok: true, output: "FULL-BODY line one\nFULL-BODY line two" },
    },
  ]
  await writeFile(eventsFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8")
  const index = createMemoryIndex({ agentHome: home, eventsFile })
  try {
    const tool = createSearchContextTool({ index })
    const properties = tool.parameters.properties as Record<string, { type?: string } | undefined>
    assert.equal(properties.seq?.type, "integer", "seq is an extra argument on the existing tool")
    assert.deepEqual(tool.parameters.required, [], "query, queries or seq may be passed without forcing a dummy query")
    const fetched = await tool.execute({ seq: 2 }, context())
    assert.equal(fetched.ok, true)
    assert.match(fetched.output, /^\[2026-11-30 00:00:01 seq 2 tool_result\] /u)
    assert.match(fetched.output, /FULL-BODY line one\nFULL-BODY line two/u, "the original output comes back unflattened")
    const fetchedWithBlankQuery = await tool.execute({ query: "", seq: 2 }, context())
    assert.deepEqual(fetchedWithBlankQuery, fetched, "legacy blank query with seq still works")
    const missing = await tool.execute({ query: "", seq: 99 }, context())
    assert.deepEqual(missing, { ok: true, output: "no event at seq 99" })
    const nothing = await tool.execute({ query: "" }, context())
    assert.deepEqual(nothing, { ok: true, output: "search_context needs a non-empty query or a seq" })
    const stillSearches = await tool.execute({ query: "run" }, context())
    assert.match(stillSearches.output, /seq 1 user/u, "plain queries are untouched")
  } finally {
    index.close()
  }
})
