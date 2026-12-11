import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { closeStore, createSession, makeUserMessage } from "../../src/engine/log.ts"
import { __resetAgentSessionCacheForTests, agentEvents } from "../../src/server/agent-routes.ts"
import { appSources } from "./app-source.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const LOG_ID = "main"
const dirs: string[] = []

after(async () => {
  closeStore()
  for (const dir of dirs) await rmTree(dir)
})

function source(relative: string): string {
  return readFileSync(path.join(repoRoot, relative), "utf8")
}

function clientViews(): string[] {
  return [...appSources().matchAll(/\/events\?[^`"']*view=([a-z]+)/g)].map((match) => match[1] ?? "")
}

function serverView(): string | undefined {
  return source("src/server/agent-routes.ts").match(/searchParams\.get\("view"\) === "([a-z]+)"/)?.[1]
}

function eventsUrl(query: string): URL {
  return new URL(`http://127.0.0.1/api/agent/events${query}`)
}

function taggedJobMessage(text: string): ReturnType<typeof makeUserMessage> {
  const draft = makeUserMessage(text)
  const tagged = draft as typeof draft & { data: { kind?: string } }
  tagged.data.kind = "job"
  return draft
}

test("the web client and the events endpoint spell the narrowed view with one literal, so renaming a single side cannot drift into silently unfiltered data", () => {
  const views = clientViews()
  assert.ok(views.length > 0, "the web client no longer asks the events endpoint for a narrowed view")
  assert.equal(new Set(views).size, 1, `the web client asks for ${[...new Set(views)].join(", ")}`)
  const accepted = serverView()
  assert.ok(accepted !== undefined, "the events endpoint no longer compares the view parameter")
  assert.equal(accepted, views[0], "the events endpoint compares the view against a literal the web client never sends")
})

test("an unrecognised view falls back to the unfiltered page instead of erroring, so a half-finished rename degrades to job lifecycle messages in the timeline", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-view-contract-"))
  dirs.push(home)
  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" })
  session.appendUserMessage("hello")
  session.append(taggedJobMessage("[ctrl] worker job-9 finished"))
  __resetAgentSessionCacheForTests()

  const accepted = serverView()
  assert.ok(accepted !== undefined)
  const narrowed = agentEvents(home, eventsUrl(`?since=0&view=${accepted}`))
  const unknown = agentEvents(home, eventsUrl("?since=0&view=not-a-view"))
  const raw = agentEvents(home, eventsUrl("?since=0"))

  assert.equal(narrowed.page.events.length, raw.page.events.length, "the view narrows what the endpoint returns, not the page it pages over")
  assert.equal(narrowed.page.total, raw.page.total, "the view does not move the log total")
  assert.equal(narrowed.events.length, raw.events.length - 1, "the accepted view drops exactly the tagged job message")
  assert.equal(
    narrowed.events.some((event) => event.type === "user_message" && (event.data as { kind?: string }).kind === "job"),
    false,
  )
  assert.deepEqual(
    unknown.events.map((event) => event.id),
    raw.events.map((event) => event.id),
    "an unknown view returns the raw page rather than an error or an empty list",
  )
  assert.equal(unknown.page.total, raw.page.total)
})
