import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { buildFocusInitialMessage, buildFocusSystemPrompt } from "../../src/focus/service-helpers.ts"
import type { ChecksGateVerdict, SubagentDispatchRequest, SubagentStatusView } from "../../src/focus/tools.ts"
import { SCHEMA_VERSION, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import { getActorFocus, listFocusMessages } from "../../src/memory/focus-actor-ledger.ts"
import { listFocus, reconcileTickets } from "../../src/memory/focus.ts"
import { createQuestion, getQuestion, listQuestions } from "../../src/memory/questions.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import type { FocusActorEvent } from "../../src/ports/focus-actor.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let release = (): void => undefined
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, resolve: release }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function passingVerdict(): ChecksGateVerdict {
  return {
    passed: true,
    outcomes: [{ check: { kind: "command", run: "npm test" }, met: true, detail: "ok" }],
    evidence: ["check:command:ok"],
  }
}

interface HarnessOptions {
  verdict?: ChecksGateVerdict
  stopReply?: { ok: boolean; detail: string }
}

interface Harness {
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  db: ReturnType<typeof openMemoryDb>
  guardrails: FocusGuardrails
  home: string
  notices: FocusNotice[]
  events: FocusActorEvent[]
  stops: Array<{ jobId: string; reason?: string }>
  dispatches: SubagentDispatchRequest[]
  setVerdict(verdict: ChecksGateVerdict): void
  tool(focusId: string, name: string): ToolSpec
  close(): void
}

function harness(options: HarnessOptions = {}): Harness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-service-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  const notices: FocusNotice[] = []
  const events: FocusActorEvent[] = []
  const stops: Array<{ jobId: string; reason?: string }> = []
  const dispatches: SubagentDispatchRequest[] = []
  let verdict = options.verdict ?? passingVerdict()
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: async () => verdict,
    dispatchSubagent: async (input) => {
      dispatches.push(input)
      return { ok: true, jobId: "job-dispatch", output: "dispatched" }
    },
    readSubagents: (): SubagentStatusView[] => [],
    stopSubagent: async (jobId, reason) => {
      stops.push({ jobId, ...(reason === undefined ? {} : { reason }) })
      return options.stopReply ?? { ok: true, detail: `stopped ${jobId}` }
    },
    onNotice: (notice) => {
      notices.push(notice)
    },
    onEvent: (event) => {
      events.push(event)
    },
  })
  return {
    service,
    runtime,
    db,
    guardrails,
    home,
    notices,
    events,
    stops,
    dispatches,
    setVerdict(next) {
      verdict = next
    },
    tool(focusId, name) {
      const found = service.createToolsForFocus(focusId).find((entry) => entry.name === name)
      assert.ok(found, `missing focus tool ${name}`)
      return found
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

test("openFocus writes an active row and normal, steer, redirect deliver with redirect cleanup", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({
      title: "ship it",
      goal: "do the thing",
      stages: ["计划", "实现", "验收"],
      repo: "ctrl",
      checks: [{ kind: "command", run: "npm test" }],
      tokenBudget: 1000,
      maxSteps: 5,
    })
    assert.equal(focus.actorState, "active")
    assert.equal(focus.actorStatus, "idle")
    assert.equal(focus.repo, "ctrl")
    assert.equal(focus.cwd, "/workspace")
    assert.equal(focus.sessionDir, join(h.home, "focus", focus.id, "pi"))
    assert.equal(focus.deployRequired, false)
    assert.equal(focus.tokenBudget, 1000)
    assert.equal(focus.maxSteps, 5)
    assert.deepEqual(focus.checks, [{ kind: "command", run: "npm test" }])
    const stored = listFocusMessages(h.db, focus.id, 20)
    assert.equal(stored[0]?.text, "do the thing")
    const record = getActorFocus(h.db, focus.id)
    assert.ok(record !== undefined)
    const sent = h.runtime.messagesOf(focus.id)[0]?.text
    assert.equal(sent, buildFocusInitialMessage(record))
    assert.match(sent ?? "", /当前任务上下文：/u)
    assert.match(sent ?? "", /当前阶段 1\/3 计划/u)
    assert.match(sent ?? "", /\n\n目标：\ndo the thing$/u)
    assert.ok(h.notices.some((item) => item.kind === "opened"))
    const gate = deferred()
    h.runtime.setScript(focus.id, async (_id, message) => {
      if (message.mode === "normal") await gate.promise
    })
    const normal = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "first", mode: "normal" })
    assert.equal(normal.ok, true)
    const steer = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "nudge", mode: "steer" })
    assert.equal(steer.ok, true)
    if (steer.ok) assert.equal(steer.ack?.ok === true ? steer.ack.disposition : "", "steered")
    h.guardrails.scopes.acquire(focus.id, "job-sub")
    const question = createQuestion(h.db, { text: "which branch?", focusId: focus.id })
    const redirect = await h.service.sendMessage({
      focusId: focus.id,
      sender: "main",
      text: "new direction",
      mode: "redirect",
    })
    assert.equal(redirect.ok, true)
    if (redirect.ok) assert.equal(redirect.ack?.ok === true ? redirect.ack.disposition : "", "started")
    assert.deepEqual(h.stops, [{ jobId: "job-sub", reason: "redirected by newer instruction" }])
    assert.deepEqual(h.guardrails.scopes.activeJobIds(focus.id), [])
    assert.equal(getQuestion(h.db, question.id)?.status, "withdrawn")
    assert.deepEqual(
      listFocusMessages(h.db, focus.id, 20).map((message) => message.text),
      ["do the thing", "first", "nudge", "new direction"],
    )
    gate.resolve()
    await tick()
  } finally {
    h.close()
  }
})

test("different focuses get byte-identical static system prompts without task details", async () => {
  const h = harness()
  try {
    const a = await h.service.openFocus({
      title: "title a",
      goal: "goal a",
      stages: ["计划", "实现", "验收"],
      checks: [{ kind: "command", run: "check-a" }],
    })
    const b = await h.service.openFocus({
      title: "title b",
      goal: "goal b",
      stages: ["计划", "实现", "验收"],
      repo: "repo-b",
      cwd: "/cwd-b",
    })
    const promptA = buildFocusSystemPrompt(a)
    const promptB = buildFocusSystemPrompt(b)
    assert.equal(promptA, promptB)
    assert.equal(Buffer.from(promptA).toString("hex"), Buffer.from(promptB).toString("hex"))
    for (const dynamic of [a.id, a.title, a.goal, b.id, b.title, b.goal, "check-a", "/cwd-b", "repo-b", "deployRequired="]) {
      assert.equal(promptA.includes(dynamic), false, `${dynamic} must not appear in the static system prompt`)
    }
  } finally {
    h.close()
  }
})

test("openFocus rejects a missing stages list without creating a focus", async () => {
  const h = harness()
  try {
    await assert.rejects(
      () => h.service.openFocus({ title: "no stages", goal: "needs stages" } as unknown as Parameters<Harness["service"]["openFocus"]>[0]),
      /stages 必填/u,
    )
    const count = h.db.prepare("SELECT COUNT(*) AS n FROM focus").get() as { n: number }
    assert.equal(Number(count.n), 0)
    assert.equal(h.notices.length, 0)
  } finally {
    h.close()
  }
})

test("focus_ask_user lands waiting_human and answerQuestionAndWake wakes the actor", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({ title: "ask", goal: "find out", stages: ["计划", "实现"] })
    const result = await h.tool(focus.id, "focus_ask_user").execute(
      { question: "which env?", options: ["prod", "dev"] },
      CTX,
    )
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /waiting_human/u)
    const waiting = getActorFocus(h.db, focus.id)
    assert.equal(waiting?.actorState, "waiting_human")
    assert.equal(waiting?.actorStatus, "hibernated")
    assert.ok(h.notices.some((item) => item.kind === "waiting_human"))
    const questions = listQuestions(h.db, { focusId: focus.id })
    assert.equal(questions.length, 1)
    const questionId = questions[0]?.id ?? ""
    const answered = await h.service.answerQuestionAndWake(focus.id, questionId, "prod")
    assert.equal(answered.ok, true, answered.ok ? "" : answered.error)
    if (answered.ok) assert.equal(answered.ack?.ok === true ? answered.ack.disposition : "", "woken")
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
    assert.equal(getQuestion(h.db, questionId)?.status, "answered")
    assert.ok(h.runtime.messagesOf(focus.id).some((message) => message.text.includes("prod")))
    assert.ok(h.notices.some((item) => item.kind === "answered"))
  } finally {
    h.close()
  }
})

test("focus_submit_completion returns failed checks to the actor and lands done when they pass", async () => {
  const h = harness({
    verdict: {
      passed: false,
      outcomes: [{ check: { kind: "command", run: "npm test" }, met: false, detail: "boom" }],
      evidence: [],
      failureSummary: "tests failed",
    },
  })
  try {
    const focus = await h.service.openFocus({
      title: "fix tests",
      goal: "make tests green",
      stages: ["计划", "实现"],
      checks: [{ kind: "command", run: "npm test" }],
    })
    const tool = h.tool(focus.id, "focus_submit_completion")
    const failed = await tool.execute({ summary: "first try", deliverable: "first try deliverable" }, CTX)
    assert.equal(failed.ok, false)
    assert.match(failed.output, /tests failed/u)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
    h.setVerdict(passingVerdict())
    const passed = await tool.execute({ summary: "all green", deliverable: "## 交付产物\n- tests pass" }, CTX)
    assert.equal(passed.ok, true, passed.output)
    const done = getActorFocus(h.db, focus.id)
    assert.equal(done?.actorState, "done")
    assert.equal(done?.actorStatus, "hibernated")
    assert.equal(done?.deliverable, "## 交付产物\n- tests pass")
    assert.ok(done?.evidence.includes("check:command:ok"))
    assert.ok(h.notices.some((item) => item.kind === "done"))
  } finally {
    h.close()
  }
})

test("a human message reaches the actor inbox and notifies Main", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({ title: "human message", goal: "listen", stages: ["计划", "实现"] })
    const result = await h.service.sendMessage({
      focusId: focus.id,
      sender: "human",
      text: "please use port 3000",
    })
    assert.equal(result.ok, true)
    assert.ok(h.notices.some((item) => item.kind === "human_message" && item.text.includes("port 3000")))
    assert.ok(
      h.runtime.messagesOf(focus.id).some(
        (message) => message.sender === "human" && message.text === "please use port 3000",
      ),
    )
  } finally {
    h.close()
  }
})

test("answerQuestionAndWake keeps the sender that answered", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({ title: "agent answer", goal: "ask", stages: ["计划", "实现"] })
    await h.tool(focus.id, "focus_ask_user").execute({ question: "which env?", options: ["prod", "dev"] }, CTX)
    const questionId = listQuestions(h.db, { focusId: focus.id })[0]?.id ?? ""
    const answered = await h.service.answerQuestionAndWake(focus.id, questionId, "main relayed answer", "main")
    assert.equal(answered.ok, true, answered.ok ? "" : answered.error)
    const stored = listFocusMessages(h.db, focus.id, 20).find((message) => message.text.includes("main relayed answer"))
    assert.equal(stored?.sender, "main")
  } finally {
    h.close()
  }
})

test("dropFocus stops subagents, hibernates and reopenFocus restores active with a note", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({ title: "drop", goal: "run", stages: ["计划", "实现"] })
    h.guardrails.scopes.acquire(focus.id, "job-a")
    const dropped = await h.service.dropFocus(focus.id, "no longer needed", "human")
    assert.equal(dropped.ok, true)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "dropped")
    assert.equal(getActorFocus(h.db, focus.id)?.actorStatus, "hibernated")
    assert.deepEqual(
      h.stops.map((item) => item.jobId),
      ["job-a"],
    )
    assert.deepEqual(h.guardrails.scopes.activeJobIds(focus.id), [])
    assert.ok(h.notices.some((item) => item.kind === "dropped"))
    const blocked = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "hello" })
    assert.equal(blocked.ok, false)
    if (!blocked.ok) assert.match(blocked.error, /reopen/u)
    const reopened = await h.service.reopenFocus(focus.id, "continue now")
    assert.equal(reopened.ok, true, reopened.ok ? "" : reopened.error)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
    assert.ok(h.runtime.messagesOf(focus.id).some((message) => message.text === "continue now"))
    assert.ok(h.notices.some((item) => item.kind === "reopened"))
  } finally {
    h.close()
  }
})

test("ending a focus closes its open question and spawns no decision ticket", async () => {
  const h = harness()
  try {
    const dropped = await h.service.openFocus({ title: "drop q", goal: "ask", stages: ["计划", "实现"] })
    await h.tool(dropped.id, "focus_ask_user").execute({ question: "drop me?" }, CTX)
    const q1 = listQuestions(h.db, { focusId: dropped.id, status: "open" })[0]
    assert.ok(q1)
    assert.equal(listFocus(h.db, { limit: "all" }).length, 1, "ask_user bound to a focus opens no extra focus")
    assert.equal((await h.service.dropFocus(dropped.id, "no longer needed")).ok, true)
    assert.equal(getQuestion(h.db, q1.id)?.status, "withdrawn")
    const completed = await h.service.openFocus({ title: "complete q", goal: "ask", stages: ["计划", "实现"] })
    assert.equal((await h.tool(completed.id, "focus_ask_user").execute({ question: "complete me?" }, CTX)).ok, true)
    const q2 = listQuestions(h.db, { focusId: completed.id, status: "open" })[0]
    assert.ok(q2)
    assert.equal((await h.service.completeFocusByHuman(completed.id, "done")).ok, true)
    assert.equal(getQuestion(h.db, q2.id)?.status, "answered")
    reconcileTickets({ db: h.db, agentHome: h.home })
    reconcileTickets({ db: h.db, agentHome: h.home })
    assert.deepEqual(listFocus(h.db, { limit: "all" }).filter((item) => item.state === "blocked"), [])
  } finally {
    h.close()
  }
})

test("a report-only focus without machine checks lands done from its deliverable and evidence without a user question", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({ title: "report only", goal: "do work", stages: ["计划", "实现"] })
    const stale = createQuestion(h.db, {
      text: "accept 里没有可机器执行的检查（command/file/url/git/deploy），不能直接标 done",
      focusId: focus.id,
    })
    const submitted = await h
      .tool(focus.id, "focus_submit_completion")
      .execute({ summary: "finished", deliverable: "artifact report", evidence: ["artifact: report.html"] }, CTX)
    assert.equal(submitted.ok, true, submitted.output)
    assert.match(submitted.output, /done/u)
    assert.doesNotMatch(submitted.output, /没有可机器执行的检查/u)
    const done = getActorFocus(h.db, focus.id)
    assert.equal(done?.actorState, "done")
    assert.equal(done?.deliverable, "artifact report")
    assert.ok(done?.evidence.includes("artifact: report.html"))
    assert.equal(listQuestions(h.db, { focusId: focus.id, status: "open" }).length, 0)
    assert.equal(getQuestion(h.db, stale.id)?.status, "answered")
    assert.ok(h.notices.some((item) => item.kind === "done" && item.focusId === focus.id))
    assert.equal(h.notices.some((item) => item.kind === "waiting_human"), false)
    reconcileTickets({ db: h.db, agentHome: h.home })
    assert.deepEqual(listFocus(h.db, { limit: "all" }).filter((item) => item.state === "blocked"), [])
  } finally {
    h.close()
  }
})

test("reattachActive recovers active focuses after restart and crash", async () => {
  const h = harness()
  try {
    const first = await h.service.openFocus({ title: "one", goal: "first", stages: ["计划", "实现"] })
    const second = await h.service.openFocus({ title: "two", goal: "second", stages: ["计划", "实现"] })
    const dropped = await h.service.dropFocus(second.id, "done with it", "human")
    assert.equal(dropped.ok, true)
    const restarted = h.runtime.simulateRestart()
    assert.ok(restarted.includes(first.id))
    const reattached = await h.service.reattachActive()
    assert.deepEqual(reattached, [first.id])
    assert.ok(await h.runtime.attach(first.id))
    const afterRestart = await h.service.sendMessage({ focusId: first.id, sender: "main", text: "after restart" })
    assert.equal(afterRestart.ok, true)
    assert.equal(h.runtime.simulateCrash(first.id), true)
    const afterCrash = await h.service.reattachActive()
    assert.deepEqual(afterCrash, [first.id])
    const afterCrashSend = await h.service.sendMessage({ focusId: first.id, sender: "main", text: "after crash" })
    assert.equal(afterCrashSend.ok, true)
  } finally {
    h.close()
  }
})

test("legacy focus rows migrate to the current schema with four-state mapping preserved", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-focus-migrate-"))
  const file = join(dir, "memory.db")
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    )
    legacy.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    legacy.exec(
      "CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, title TEXT, state TEXT, updated_at TEXT, source TEXT, " +
        "seq INTEGER, evidence TEXT, accept TEXT, checks TEXT, why TEXT, reason TEXT, blocked_by TEXT, parent TEXT, " +
        "key TEXT, dispatch_kind TEXT, repo TEXT, parent_proposal_id TEXT)",
    )
    const insert = legacy.prepare("INSERT INTO focus(id, text, title, state, updated_at) VALUES (?, ?, ?, ?, ?)")
    const stamp = "2026-01-01T00:00:00.000Z"
    insert.run("f-done", "done goal", "done title", "done", stamp)
    insert.run("f-dropped", "dropped goal", "dropped title", "dropped", stamp)
    insert.run("f-blocked", "blocked goal", "blocked title", "blocked", stamp)
    insert.run("f-review", "review goal", "review title", "review", stamp)
    insert.run("f-open", "open goal", "open title", "open", stamp)
    const applied = legacy.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
    for (let version = 1; version <= 34; version += 1) applied.run(version, `legacy-${version}`, stamp)
    legacy.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '34')").run()
    legacy.close()
    const db = openMemoryDb(file)
    try {
      assert.equal(schemaVersion(db), SCHEMA_VERSION)
      const columns = db
        .prepare("PRAGMA table_info(focus)")
        .all()
        .map((row) => String(row.name ?? ""))
      for (const name of [
        "session_dir",
        "actor_status",
        "deploy_required",
        "token_budget",
        "max_steps",
        "stage_summary",
        "actor_state",
        "deliverable",
      ]) {
        assert.ok(columns.includes(name), `missing column ${name}`)
      }
      const rows = db.prepare("SELECT id, actor_state, text FROM focus").all()
      const mapped = new Map(rows.map((row) => [String(row.id), `${String(row.actor_state)}|${String(row.text)}`]))
      assert.equal(mapped.get("f-done"), "done|done goal")
      assert.equal(mapped.get("f-dropped"), "dropped|dropped goal")
      assert.equal(mapped.get("f-blocked"), "waiting_human|blocked goal")
      assert.equal(mapped.get("f-review"), "waiting_human|review goal")
      assert.equal(mapped.get("f-open"), "active|open goal")
      const messagesTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'focus_messages'")
        .get()
      assert.ok(messagesTable)
      const versions = db
        .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
        .all()
        .map((row) => Number(row.version))
      assert.deepEqual(versions.slice(-14), [54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67])
    } finally {
      db.close()
    }
  } finally {
    rmTreeSync(dir)
  }
})
