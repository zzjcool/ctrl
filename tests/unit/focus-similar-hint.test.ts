import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createMainFocusTools } from "../../src/focus/main-tools.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import {
  SIMILAR_FOCUS_WINDOW_MS,
  findSimilarSettledFocuses,
  formatSimilarFocusHint,
} from "../../src/focus/similar-focus.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

function makeRecord(id: string, title: string, overrides: Partial<ActorFocusRecord> = {}): ActorFocusRecord {
  return {
    id,
    title,
    goal: `goal for ${title}`,
    actorState: "done",
    actorStatus: "idle",
    cwd: "/workspace",
    sessionDir: `/tmp/${id}`,
    checks: [],
    deployRequired: false,
    evidence: [],
    updatedAt: new Date().toISOString(),
    ...overrides,
  }
}

function queryRecord(title: string, repo?: string): ActorFocusRecord {
  return makeRecord("foc-query", title, {
    actorState: "active",
    ...(repo === undefined ? {} : { repo }),
  })
}

function matchedIds(matches: unknown): string[] {
  const list = matches as Array<{ id?: string; focus?: { id?: string }; record?: { id?: string } }>
  return list.map((entry) => entry.id ?? entry.focus?.id ?? entry.record?.id ?? "")
}

function recentIso(nowMs: number, ageMs: number): string {
  return new Date(nowMs - ageMs).toISOString()
}

function firstLineFocusId(output: string): string {
  const match = output.match(/^opened focus (\S+):/mu)
  return match?.[1] ?? ""
}

function harness(): {
  tools: ToolSpec[]
  service: ReturnType<typeof createFocusActorService>
  db: ReturnType<typeof openMemoryDb>
  tool(name: string): ToolSpec
  close(): void
} {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-similar-hint-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
  })
  const tools = createMainFocusTools(service)
  return {
    tools,
    service,
    db,
    tool(name) {
      const found = tools.find((entry) => entry.name === name)
      assert.ok(found, `missing main tool ${name}`)
      return found
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

test("findSimilarSettledFocuses matches a done focus with the same title", () => {
  const query = queryRecord("修复登录bug")
  const candidate = makeRecord("foc-same", "修复登录bug", { actorState: "done" })
  assert.deepEqual(matchedIds(findSimilarSettledFocuses(query, [candidate])), ["foc-same"])
})

test("findSimilarSettledFocuses matches a dropped focus with the same title", () => {
  const query = queryRecord("修复登录bug")
  const candidate = makeRecord("foc-dropped", "修复登录bug", { actorState: "dropped" })
  assert.deepEqual(matchedIds(findSimilarSettledFocuses(query, [candidate])), ["foc-dropped"])
})

test("findSimilarSettledFocuses ignores focuses outside the 24h window", () => {
  assert.equal(SIMILAR_FOCUS_WINDOW_MS, 24 * 60 * 60 * 1000)
  const now = Date.now()
  const query = queryRecord("修复登录bug")
  const within = makeRecord("foc-within", "修复登录bug", {
    updatedAt: recentIso(now, SIMILAR_FOCUS_WINDOW_MS - 60_000),
  })
  const expired = makeRecord("foc-expired", "修复登录bug", {
    updatedAt: recentIso(now, SIMILAR_FOCUS_WINDOW_MS + 60_000),
  })
  const future = makeRecord("foc-future", "修复登录bug", {
    updatedAt: new Date(now + 60_000).toISOString(),
  })
  assert.deepEqual(matchedIds(findSimilarSettledFocuses(query, [within, expired, future])), ["foc-within"])
})

test("findSimilarSettledFocuses ignores active and waiting_human focuses", () => {
  const query = queryRecord("修复登录bug")
  const active = makeRecord("foc-active", "修复登录bug", { actorState: "active" })
  const waiting = makeRecord("foc-wait", "修复登录bug", { actorState: "waiting_human" })
  assert.deepEqual(matchedIds(findSimilarSettledFocuses(query, [active, waiting])), [])
})

test("findSimilarSettledFocuses ignores unrelated titles even when the repo matches", () => {
  const query = queryRecord("修复登录bug", "ctrl")
  const sameRepo = makeRecord("foc-deploy", "部署发布脚本", { repo: "ctrl" })
  assert.deepEqual(matchedIds(findSimilarSettledFocuses(query, [sameRepo])), [])
})

test("findSimilarSettledFocuses matches a localized CJK edit but rejects an unrelated English edit", () => {
  const cjk = makeRecord("foc-timeout", "修复登录超时")
  assert.deepEqual(matchedIds(findSimilarSettledFocuses(queryRecord("修复登录bug"), [cjk])), ["foc-timeout"])
  const logout = makeRecord("foc-logout", "fix logout bug")
  assert.deepEqual(matchedIds(findSimilarSettledFocuses(queryRecord("fix login bug"), [logout])), [])
})

test("findSimilarSettledFocuses sorts by score then recency then id and keeps at most three", () => {
  const now = Date.now()
  const query = queryRecord("cache cleanup")
  const candidates = [
    makeRecord("foc-newest", "cache cleanup", { updatedAt: recentIso(now, 1000) }),
    makeRecord("foc-old", "cache cleanup", { updatedAt: recentIso(now, 5000) }),
    makeRecord("foc-z", "cache cleanup", { updatedAt: recentIso(now, 3000) }),
    makeRecord("foc-b", "cache cleanup", { updatedAt: recentIso(now, 2000) }),
    makeRecord("foc-a", "cache cleanup", { updatedAt: recentIso(now, 3000) }),
  ]
  const result = findSimilarSettledFocuses(query, candidates)
  assert.deepEqual(matchedIds(result), ["foc-newest", "foc-b", "foc-a"])
})

test("findSimilarSettledFocuses lets the same repo bonus outrank a newer other-repo match", () => {
  const now = Date.now()
  const query = queryRecord("修复登录bug", "ctrl")
  const sameRepo = makeRecord("foc-repo", "修复登录bug", {
    repo: "ctrl",
    updatedAt: recentIso(now, 5000),
  })
  const otherRepo = makeRecord("foc-other", "修复登录bug", {
    repo: "other",
    updatedAt: recentIso(now, 1000),
  })
  assert.deepEqual(matchedIds(findSimilarSettledFocuses(query, [otherRepo, sameRepo])), ["foc-repo", "foc-other"])
})

test("formatSimilarFocusHint returns undefined when there are no matches", () => {
  assert.equal(formatSimilarFocusHint([]), undefined)
})

test("formatSimilarFocusHint prints each match with its state, repo and reopen command", () => {
  const done = makeRecord("foc-done", "修复登录bug", { repo: "ctrl" })
  const dropped = makeRecord("foc-dropped", "修复登录超时", { actorState: "dropped" })
  const matches = findSimilarSettledFocuses(queryRecord("修复登录bug", "ctrl"), [done, dropped])
  const hint = formatSimilarFocusHint(matches)
  assert.equal(typeof hint, "string")
  assert.ok(hint !== undefined)
  assert.match(hint, /Hint:/u)
  assert.match(hint, /focus_message\(reopen=true\)/u)
  assert.ok(hint.includes("- foc-done (done [ctrl]): 修复登录bug — focus_message(focus_id=\"foc-done\", reopen=true)"))
  assert.ok(
    hint.includes("- foc-dropped (dropped): 修复登录超时 — focus_message(focus_id=\"foc-dropped\", reopen=true)"),
  )
})

test("focus_open appends a reuse hint for a settled similar focus and skips it for unrelated work", async () => {
  const h = harness()
  try {
    const first = await h.tool("focus_open").execute(
      { title: "修复登录bug", goal: "修好登录", stages: ["调研", "修复"] },
      CTX,
    )
    assert.equal(first.ok, true, first.output)
    const oldId = firstLineFocusId(first.output)
    assert.ok(oldId !== "")
    const completed = await h.service.completeFocusByHuman(oldId, "done")
    assert.equal(completed.ok, true)
    const second = await h.tool("focus_open").execute(
      { title: "修复登录bug", goal: "继续修登录", stages: ["调研", "修复"] },
      CTX,
    )
    assert.equal(second.ok, true, second.output)
    const newId = firstLineFocusId(second.output)
    assert.ok(newId !== "")
    assert.notEqual(newId, oldId)
    assert.equal(second.output.split("\n")[0], `opened focus ${newId}: 修复登录bug`)
    assert.ok(second.output.includes("Hint:"))
    assert.ok(second.output.includes(oldId))
    assert.ok(second.output.includes("focus_message(reopen=true)"))
    assert.ok(second.output.includes(`focus_message(focus_id="${oldId}", reopen=true)`))
    const inspected = JSON.parse((await h.tool("focus_inspect").execute({}, CTX)).output) as Array<{ id: string }>
    assert.ok(inspected.some((item) => item.id === oldId))
    assert.ok(inspected.some((item) => item.id === newId))
    assert.equal(getActorFocus(h.db, oldId)?.actorState, "done")
    assert.equal(getActorFocus(h.db, newId)?.actorState, "active")
    const unrelated = await h.tool("focus_open").execute(
      { title: "部署发布脚本", goal: "发布", stages: ["准备", "发布"] },
      CTX,
    )
    assert.equal(unrelated.ok, true, unrelated.output)
    assert.equal(unrelated.output.includes("Hint:"), false)
    const unrelatedId = firstLineFocusId(unrelated.output)
    assert.ok(unrelatedId !== "" && unrelatedId !== oldId && unrelatedId !== newId)
    assert.equal(getActorFocus(h.db, unrelatedId)?.actorState, "active")
  } finally {
    h.close()
  }
})

test("focus_open does not hint when the only matching focus is still active", async () => {
  const h = harness()
  try {
    const first = await h.tool("focus_open").execute(
      { title: "修复登录bug", goal: "修好登录", stages: ["调研", "修复"] },
      CTX,
    )
    assert.equal(first.ok, true, first.output)
    const activeId = firstLineFocusId(first.output)
    assert.ok(activeId !== "")
    const second = await h.tool("focus_open").execute(
      { title: "修复登录bug", goal: "也修登录", stages: ["调研", "修复"] },
      CTX,
    )
    assert.equal(second.ok, true, second.output)
    assert.equal(second.output.includes("Hint:"), false)
    const secondId = firstLineFocusId(second.output)
    assert.ok(secondId !== "" && secondId !== activeId)
    assert.equal(getActorFocus(h.db, activeId)?.actorState, "active")
    assert.equal(getActorFocus(h.db, secondId)?.actorState, "active")
  } finally {
    h.close()
  }
})
