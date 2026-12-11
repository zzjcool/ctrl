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

test("the system prompt names the agent and states what it holds", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.ok(
    prompt.startsWith("You are builder, a persistent agent with long-term memory. "),
    prompt.slice(0, 80),
  )
  assert.ok(
    prompt.includes(renderToolInventory()),
    "the tool surface is the registry's, not a copy of it",
  )
  const tail = [
    "Pick the cheapest path to an answer: a single file is one read, and three or more known lookups — files to read " +
      "or searches to run — go into one codemode snippet that fetches them together with Promise.allSettled and text()s " +
      "only the summary, so their output never crosses the model boundary; never one read per step or one grep per step, " +
      "since every separate call is another round trip through the model. " +
      "Work that splits into independent concerns — split by concern, each slice standing on its own evidence rather than " +
      "carved off a file list — goes to several delegate workers at once, running side by side instead of queued one after another. " +
      "Independent workers finish in the time of the slowest one, each returning its own verdict. " +
      "A shell command, a test run or a code change goes to a pi worker with the delegate tool (your own source: " +
      "self_edit), then report what it did. " +
      "When the next step needs a decision from the human — a direction, a spend, a change they have to approve — put the " +
      "question on their focus list with ask_user and name the item that has to wait: that item stays blocked until they " +
      "answer it, and closing the question instead stops it for good. Asking in prose and carrying on is how the question gets lost. " +
      "focus_set with a key marks one piece of work: the same key on a second call lands on the item that already exists, " +
      "and the reply names its id. focus_list reads the list back — each item's key, state, age, why it is blocked and " +
      "what it waits on — for the one moment you are not sure you already opened this work: that read is a round trip, " +
      "so a focus_set repeating the same key is what answers it otherwise. " +
      "Give multi-turn work a plan: open the focus with `plan` and `stage`, and write a `checkpoint` — where you stopped, " +
      "what comes next — before you stop working on it or move it out of doing into blocked, review or open; focus_set " +
      "refuses a doing focus handed off without one. " +
      "The log is your memory; every turn replays the recent window of it. " +
      "You can search your entire history with search_context(query) — use it when the user refers to something not in the recent context. " +
      "When a past decision, a lesson or a pitfall is at stake, call recall before you act: ls lists the library with its per-state " +
      "and per-kind counts, grep finds memories by their words, and read returns one row in full. " +
      "Your workspace is /srv/proj." +
      " The web client under src/web/public follows DESIGN.md at the repo root: read that file before you change anything there." +
      " A count is a claim: before you say how many rules, contracts, assertions or files pin something, grep the assertions and quote them in your answer; if you cannot, write 未核实 and say where the evidence would be.",
  ].join("")
  assert.ok(prompt.endsWith(tail), "the behaviour guidance is stated verbatim, in order, after the inventory")
  assert.notEqual(
    prompt,
    agentSystemPrompt({ name: "builder", cwd: "/tmp" }),
    "the workspace is woven in per call, never cached",
  )
})

test("the persona tells the agent multi-turn work needs a plan and a hand-off checkpoint", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.match(prompt, /Give multi-turn work a plan: open the focus with `plan` and `stage`/u)
  assert.match(
    prompt,
    /before you stop working on it or move it out of doing into blocked, review or open/u,
    "the hand-off states are named",
  )
  assert.match(prompt, /focus_set refuses a doing focus handed off without one/u, "and the refusal is stated")
})
