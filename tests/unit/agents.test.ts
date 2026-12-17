import assert from "node:assert/strict"
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { mkdtemp } from "node:fs/promises"
import { after, test } from "node:test"
import {
  AGENT_FILENAME,
  AgentError,
  DEFAULT_AGENT,
  LOG_ID,
  agentHome,
  agentSummary,
  ensureAgent as openAgent,
  isAgentName,
  listAgents,
  logPath,
  newAgent as createAgent,
  readAgentMeta,
  removeAgent,
  resolveRoot,
  trashStamp,
} from "../../src/server/agents.ts"
import { agentSystemPrompt, renderToolInventory } from "../../src/server/routes.ts"
import type { Session } from "../../src/engine/durable.ts"
import { rmTree } from "../support/scratch.ts"

const roots: string[] = []

const sessions: Session[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-agents-"))
  roots.push(root)
  return root
}

function tracked<T extends { session: Session }>(ensured: T): T {
  sessions.push(ensured.session)
  return ensured
}

const ensureAgent = (options: Parameters<typeof openAgent>[0]) => tracked(openAgent(options))

const newAgent = (options: Parameters<typeof createAgent>[0]) => tracked(createAgent(options))

after(async () => {
  for (const session of sessions) session.close()
  for (const root of roots) await rmTree(root)
})

test("agent names are lowercase, start alphanumeric, and fit in 32 chars", () => {
  for (const name of ["a", "main", "builder", "b2", "a-b_c", "x".repeat(32), "0day"]) {
    assert.equal(isAgentName(name), true, name)
  }
  for (const name of ["", "A", "Main", "-lead", "_lead", "x".repeat(33), "a b", "a/b", "..", "a.b", "über"]) {
    assert.equal(isAgentName(name), false, JSON.stringify(name))
  }
  assert.equal(isAgentName(undefined), false)
  assert.equal(isAgentName(42), false)
})

test("a name may never escape <root>/agents", () => {
  assert.equal(agentHome("/r", "builder"), path.join("/r", "agents", "builder"))
  for (const bad of ["..", "../etc", "a/b", "A"]) {
    assert.throws(() => agentHome("/r", bad), (error: unknown) => error instanceof AgentError && error.kind === "invalid-name")
  }
})

test("root resolution is --root, then CTRL_ROOT, then ~/.ctrl", () => {
  assert.equal(resolveRoot("/tmp/one", {}), "/tmp/one")
  assert.equal(resolveRoot(undefined, { CTRL_ROOT: "/tmp/two" }), "/tmp/two")
  const fallback = resolveRoot(undefined, {})
  assert.match(fallback, /\.ctrl$/)

  assert.equal(resolveRoot("   ", { CTRL_ROOT: "/tmp/three" }), "/tmp/three")
})

test("a missing agent directory is created with agent.json and one log", async () => {
  const root = await freshRoot()
  const ensured = ensureAgent({ root, name: "builder", cwd: "/work", model: "test/model" })

  assert.equal(ensured.created, true)
  assert.equal(ensured.home, path.join(root, "agents", "builder"))
  assert.equal(ensured.meta.name, "builder")
  assert.equal(ensured.meta.model, "test/model")

  const onDisk = JSON.parse(await readFile(path.join(ensured.home, AGENT_FILENAME), "utf8"))
  assert.equal(onDisk.name, "builder")
  assert.equal(onDisk.model, "test/model")
  assert.equal(typeof onDisk.createdAt, "string")

  assert.equal(LOG_ID, "main")
  assert.equal(path.basename(logPath(ensured.home)), "events.jsonl")
  assert.match(logPath(ensured.home), /sessions\/main\/events\.jsonl$/)
  const events = ensured.session.events()
  assert.equal(events.length, 1)
  assert.equal(events[0]?.type, "session_created")
  if (events[0]?.type === "session_created") {
    assert.equal(events[0].data.cwd, "/work")
    assert.equal(events[0].data.model, "test/model")
  }

  assert.equal(ensured.session.eventsFile, logPath(ensured.home))
})

test("serving an existing agent opens its log instead of creating a new one", async () => {
  const root = await freshRoot()
  const first = ensureAgent({ root, name: "builder", cwd: "/work", model: "model/one" })
  first.session.appendUserMessage("hello")
  const createdAt = first.meta.createdAt

  const second = ensureAgent({ root, name: "builder", cwd: "/elsewhere", model: "model/two" })
  assert.equal(second.created, false)
  assert.equal(second.meta.createdAt, createdAt, "agent.json is not rewritten")
  assert.equal(second.meta.model, "model/one")
  assert.equal(second.session.events().length, 2, "the log is the same log")

  assert.equal(second.session.meta().model, "model/one")
})

test("a directory whose log went missing is healed, not fatal", async () => {
  const root = await freshRoot()
  const ensured = ensureAgent({ root, name: "builder", cwd: "/work", model: "model/one" })
  await rm(logPath(ensured.home))

  const healed = ensureAgent({ root, name: "builder", cwd: "/work", model: "model/two" })
  assert.equal(healed.session.events().length, 1)
  assert.equal(healed.meta.model, "model/one", "agent.json survives the loss")

  assert.equal(healed.session.meta().model, "model/one")
})

test("a closed session leaves nothing for the after hook's rm to trip over", async () => {
  const root = await freshRoot()
  const created = ensureAgent({ root, name: "builder", cwd: "/w", model: "m" })
  created.session.appendUserMessage("a second write, inside the one-second meta flush window")
  created.session.close()

  const sessionDir = path.join(created.home, "sessions", "main")
  const entries = await readdir(sessionDir)
  await Promise.all(entries.map((entry) => rm(path.join(sessionDir, entry), { force: true })))
  await new Promise((resolve) => setTimeout(resolve, 1_200))

  assert.deepEqual(
    await readdir(sessionDir),
    [],
    "the pending meta flush is gone with the session, so rm's final rmdir cannot hit ENOTEMPTY",
  )
})

test("agent new refuses to touch an existing name", async () => {
  const root = await freshRoot()
  newAgent({ root, name: "builder", cwd: "/work", model: "model/one" })
  assert.throws(
    () => newAgent({ root, name: "builder", cwd: "/work", model: "model/two" }),
    (error: unknown) => error instanceof AgentError && error.kind === "exists",
  )
  assert.throws(
    () => newAgent({ root, name: "BadName", cwd: "/work", model: "m" }),
    (error: unknown) => error instanceof AgentError && error.kind === "invalid-name",
  )
})

test("a malformed agent.json is ignored instead of thrown", async () => {
  const root = await freshRoot()
  const ensured = ensureAgent({ root, name: "builder", cwd: "/work", model: "m" })
  for (const body of ["{", "", "[]", "null", '{"name":42}']) {
    await writeFile(path.join(ensured.home, AGENT_FILENAME), body)
    assert.equal(readAgentMeta(ensured.home), undefined, `body: ${body}`)
  }
})

test("list is creation-ordered, counts events, and ignores stray directories", async () => {
  const root = await freshRoot()
  const older = newAgent({ root, name: "builder", cwd: "/work", model: "m", now: new Date("2026-01-01T00:00:00Z") })
  older.session.appendUserMessage("first")
  const newer = newAgent({ root, name: "auditor", cwd: "/work", model: "m", now: new Date("2026-02-02T00:00:00Z") })
  assert.equal(newer.session.events().length, 1)

  await writeFile(path.join(root, "agents", "notes.txt"), "x")
  await mkdir(path.join(root, "agents", "NotValid"), { recursive: true })

  const agents = listAgents(root)
  assert.deepEqual(agents.map((agent) => agent.name), ["builder", "auditor"])
  assert.equal(agents[0]?.events, 2)
  assert.equal(agents[1]?.events, 1)
  assert.equal(agents[0]?.createdAt, "2026-01-01T00:00:00.000Z")
  assert.equal(agents[0]?.lastActivity, older.session.events().at(-1)?.ts)

  assert.deepEqual(listAgents(path.join(root, "nope")), [], "a root with no agents is empty, not an error")
  assert.equal(agentSummary(root, "ghost"), undefined)
  assert.equal(agentSummary(root, "NotValid"), undefined)
})

test("a fresh name starts blank: no memory, no log", async () => {
  const root = await freshRoot()
  const first = newAgent({ root, name: "builder", cwd: "/w", model: "m" })
  first.session.appendUserMessage("remember nothing")
  removeAgent({ root, name: "builder" })

  const again = newAgent({ root, name: "builder", cwd: "/w", model: "m" })
  assert.equal(again.session.events().length, 1)
  assert.equal(agentSummary(root, "builder")?.events, 1)
  await assert.rejects(stat(path.join(again.home, "memory", "index.jsonl")), "a blank agent has no memory log")
})

test("rm archives the directory under trash/<name>-<stamp>/", async () => {
  const root = await freshRoot()
  const created = newAgent({ root, name: "builder", cwd: "/w", model: "m" })
  const removed = removeAgent({ root, name: "builder", now: new Date("2026-10-16T19:36:12Z") })

  assert.equal(removed.purged, false)
  assert.equal(trashStamp(new Date("2026-10-16T19:36:12Z")).length, 14)
  assert.equal(removed.to, path.join(root, "trash", `builder-${trashStamp(new Date("2026-10-16T19:36:12Z"))}`))
  await assert.rejects(stat(created.home), "the agent directory is gone from agents/")

  const archived = JSON.parse(await readFile(path.join(removed.to ?? "", AGENT_FILENAME), "utf8"))
  assert.equal(archived.name, "builder")
  assert.equal((await readdir(removed.to ?? "")).includes("sessions"), true)
})

test("two archives in the same second get a suffix instead of clobbering", async () => {
  const root = await freshRoot()
  const now = new Date("2026-10-16T19:36:12Z")
  newAgent({ root, name: "builder", cwd: "/w", model: "m", now })
  const first = removeAgent({ root, name: "builder", now })
  newAgent({ root, name: "builder", cwd: "/w", model: "m", now })
  const second = removeAgent({ root, name: "builder", now })

  assert.notEqual(first.to, second.to)
  assert.equal(second.to, `${first.to}-2`)
  assert.equal((await readdir(path.join(root, "trash"))).length, 2)
})

test("rm --purge deletes for real", async () => {
  const root = await freshRoot()
  const created = newAgent({ root, name: "builder", cwd: "/w", model: "m" })
  const removed = removeAgent({ root, name: "builder", purge: true })
  assert.equal(removed.purged, true)
  assert.equal(removed.to, undefined)
  await assert.rejects(stat(created.home))
  await assert.rejects(stat(path.join(root, "trash")), "nothing was archived")
})

test("rm of a missing agent is a not-found, not a crash", async () => {
  const root = await freshRoot()
  assert.throws(
    () => removeAgent({ root, name: "ghost" }),
    (error: unknown) => error instanceof AgentError && error.kind === "not-found",
  )
  assert.throws(
    () => removeAgent({ root, name: "Bad Name" }),
    (error: unknown) => error instanceof AgentError && error.kind === "invalid-name",
  )
  assert.equal(DEFAULT_AGENT, "main")
})

test("the system prompt names the agent and states the control plane it runs", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.ok(
    prompt.startsWith("You are builder, a persistent agent with long-term memory. "),
    prompt.slice(0, 80),
  )
  assert.ok(prompt.includes("You are the control plane"), "the role is stated before the tools")
  assert.ok(
    prompt.includes(renderToolInventory()),
    "the tool surface is the registry's, not a copy of it",
  )
  const inventory = renderToolInventory()
  const body = prompt.slice(prompt.indexOf(inventory) + inventory.length).trimStart()
  const ordered = [
    "several focus_open calls",
    "focus_message, which appends",
    "focus_message with mode=\"redirect\"",
    "answer_question",
    "ask_user",
    "focus_inspect and job_status",
    "recall",
    "search_context",
    "focus for a background Focus Agent",
  ]
  let cursor = -1
  for (const phrase of ordered) {
    const at = body.indexOf(phrase)
    assert.ok(at > cursor, `the persona states "${phrase}" after the one before it: ${body.slice(0, 200)}`)
    cursor = at
  }
  assert.equal(prompt.includes("codemode"), false, "the control plane carries no snippet guidance")
  assert.equal(prompt.includes("delegate"), false, "no tool hands work to a worker directly any more")
  assert.doesNotMatch(prompt, /- read —/, "the prompt advertises no file reader")
  assert.notEqual(
    prompt,
    agentSystemPrompt({ name: "builder", cwd: "/tmp" }),
    "the workspace is woven in per call, never cached",
  )
})

test("the persona describes the v8 focus actor flow without v7 dispatch terms", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.match(prompt, /each opens one persistent Focus Agent/u, "focus_open owns a persistent actor")
  assert.match(prompt, /required stages/u, "focus_open requires stages")
  assert.match(prompt, /Every focus_open must include stages or it is rejected/u, "missing stages is rejected")
  assert.match(prompt, /focus_message, which appends to that Focus Agent's inbox/u, "focus_message appends requirements")
  assert.match(prompt, /focus_message with mode="redirect" stops its subagents/u, "redirect overturns direction")
  assert.match(prompt, /focus_inspect/u, "progress is read through focus_inspect")
  assert.match(prompt, /focus_drop/u, "abandoning work goes through focus_drop")
  assert.match(prompt, /focus_update/u, "in-place revision goes through focus_update")
  assert.match(prompt, /focus_message\(reopen=true\)/u, "a finished focus is reused with focus_message(reopen=true)")
  assert.match(prompt, /answer_question, which settles that waiting_human question and wakes the matching Focus Agent/u)
  for (const retired of ["dispatch_kind", "checkpoint", "focus_heartbeat", "focus_set", "focus_amend", "focus_list"]) {
    assert.equal(prompt.includes(retired), false, `the v8 persona must not mention ${retired}`)
  }
  assert.doesNotMatch(prompt, /\bdoing\b/u, "doing belongs to the retired v7 scheduler")
  assert.doesNotMatch(prompt, /\bplan\b/u, "plan belongs to the retired v7 focus tool")
})
