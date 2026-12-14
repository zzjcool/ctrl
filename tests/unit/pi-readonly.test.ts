import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { executeTool } from "../../src/engine/tools.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { agentSystemPrompt } from "../../src/server/routes.ts"
import { createTools } from "../../src/tools/index.ts"
import { createPiReadOnlyTools } from "../../src/tools/pi-readonly.ts"
import { rmTree } from "../support/scratch.ts"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAaklEQVR4nAXB0QAAAAhDwZGMJJJI+nwUkYwkou4kYVGixYgVESckY1OmzZg1MWekwkUVXUyxRYorpMZNNd1Ms02aa6TBQw09zLBDhhukxUstvcyyS5ZbpOBQocOEDQkXpMNHHX3MsUeOOx6wLFSBm6x5zwAAAABJRU5ErkJggg==",
  "base64",
)

const roots: string[] = []

after(async () => {
  for (const dir of roots) await rmTree(dir)
})

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-pi-readonly-"))
  roots.push(dir)
  return dir
}

function context(cwd: string, maxOutputChars = 8_000): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 60_000, maxOutputChars }
}

function pick(tools: ToolSpec[], name: string): ToolSpec {
  const found = tools.find((tool) => tool.name === name)
  assert.notEqual(found, undefined, `${name} must be advertised`)
  return found as ToolSpec
}

async function mainTools(): Promise<{ names: string[]; tools: ToolSpec[]; close: () => void }> {
  const home = await scratch()
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  const tools = createTools({
    agentHome: home,
    runner,
    memory: index,
    sessionId: "main",
    attachments: new ImageAttachments(),
  })
  return { names: tools.map((tool) => tool.name), tools, close: () => index.close() }
}

test("read returns the contents of a file on disk", async () => {
  const dir = await scratch()
  const file = path.join(dir, "note.txt")
  await writeFile(file, "alpha\nbeta\ngamma\n", "utf8")
  const result = await pick(createPiReadOnlyTools(dir), "read").execute({ path: file }, context(dir))
  assert.equal(result.ok, true)
  assert.match(result.output, /alpha\nbeta\ngamma/)
})

test("read honours offset and limit so a later line starts the output", async () => {
  const dir = await scratch()
  const file = path.join(dir, "lines.txt")
  await writeFile(file, "alpha\nbeta\ngamma\ndelta\n", "utf8")
  const read = pick(createPiReadOnlyTools(dir), "read")
  const result = await read.execute({ path: file, offset: 2, limit: 1 }, context(dir))
  assert.equal(result.ok, true)
  assert.match(result.output, /^beta/)
  assert.doesNotMatch(result.output, /alpha/)
  assert.doesNotMatch(result.output, /gamma/)
  assert.match(result.output, /Use offset=3 to continue\./)

  const fromThird = await read.execute({ path: file, offset: 3 }, context(dir))
  assert.equal(fromThird.ok, true)
  assert.match(fromThird.output, /^gamma/)
})

test("read of a missing file resolves to a failed result instead of throwing", async () => {
  const dir = await scratch()
  const missing = path.join(dir, "absent.txt")
  const result = await pick(createPiReadOnlyTools(dir), "read").execute({ path: missing }, context(dir))
  assert.equal(result.ok, false)
  assert.notEqual(result.output.trim(), "")
  assert.match(result.output, /absent\.txt/)
  assert.match(result.output, /no such file|ENOENT/i)
})

test("read of an image points at view_image with the path instead of returning blocks", async () => {
  const dir = await scratch()
  const file = path.join(dir, "pixel.png")
  await writeFile(file, PNG)
  const result = await pick(createPiReadOnlyTools(dir), "read").execute({ path: file }, context(dir))
  assert.equal(result.ok, true)
  assert.equal(typeof result.output, "string")
  assert.match(result.output, /view_image/)
  assert.match(result.output, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.doesNotMatch(result.output, /iVBORw0KGgo/)
  assert.ok(result.output.length < 500, `an image block must not be flattened into ${result.output.length} chars`)
})

test("the main turn hands no file tool to the model and no writer", async () => {
  const { names, close } = await mainTools()
  try {
    for (const name of ["read", "grep", "find", "ls", "codemode", "delegate"]) {
      assert.equal(names.includes(name), false, `${name} must stay out of the main turn`)
    }
    for (const name of ["bash", "edit", "write", "write_file", "read_file"]) {
      assert.equal(names.includes(name), false, `${name} must stay out of the main turn`)
    }
  } finally {
    close()
  }
})

test("read keeps its 50KB output and the continuation notice past the 8000 default", async () => {
  const dir = await scratch()
  const file = path.join(dir, "big.txt")
  const lines = Array.from({ length: 4_000 }, (_, index) => `line ${index + 1} ${"x".repeat(20)}`)
  await writeFile(file, `${lines.join("\n")}\n`, "utf8")
  const read = pick(createPiReadOnlyTools(dir), "read")
  const result = await executeTool(read, { path: file }, context(dir, 8_000))
  assert.equal(result.ok, true)
  assert.ok(result.output.length > 8_000, `the 8000 default still cut it to ${result.output.length}`)
  assert.ok(result.output.length > 50_000)
  assert.match(result.output, /Use offset=\d+ to continue\.\]$/)
  assert.doesNotMatch(result.output, /truncated \d+ chars/)
  const warning = result.warnings?.[0] ?? ""
  const shown = /showed (\d+) of (\d+) lines/u.exec(warning)
  assert.ok(shown !== null, `the truncation is structured, so a caller that buries the text still sees it: ${warning}`)
  assert.equal(Number(shown[2]), 4000, "the total is the file's line count")
  assert.ok(Number(shown[1]) < 4000, "the byte budget stops it before the last line")
  assert.match(warning, new RegExp(`continue with offset=${Number(shown[1]) + 1}\\)`), "the offset picks up at the next line")
  assert.match(warning, /big\.txt/, "the warning names the file it is about")
  assert.equal(typeof read.maxOutputChars, "number")

  for (const name of ["grep", "find", "ls"]) {
    assert.equal(pick(createPiReadOnlyTools(dir), name).maxOutputChars, undefined)
  }
})

test("the main turn drives background jobs through job_status and job_stop and never delegates", async () => {
  const { names, close } = await mainTools()
  try {
    for (const name of ["delegate", "job_continue", "job_diff", "job_cleanup"]) {
      assert.equal(names.includes(name), false, `${name} must stay out of the main turn`)
    }
    for (const name of ["job_status", "job_stop"]) {
      assert.equal(names.includes(name), true, `${name} must reach the main turn`)
    }
  } finally {
    close()
  }
})

test("the system prompt turns repository work into a focus for a background worker", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.doesNotMatch(prompt, /- read —/u, "the persona must not advertise a read tool the turn does not hold")
  assert.match(prompt, /focus_message/u, "a running job is amended through focus_message")
  assert.match(prompt, /needs the repository/u, "repository work is named as a focus for a worker")
})
