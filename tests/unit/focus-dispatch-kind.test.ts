import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  MAX_FOCUS_LIMIT,
  getFocus,
  listFocus,
  listSchedulableFocus,
  transitionFocus,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"
import { META_FILENAME, isJobActiveOnDisk, jobPaths } from "../../src/jobs/store.ts"
import { schedulerDispatchPath } from "../../src/server/scheduler.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import { rmTreeSync } from "../support/scratch.ts"

const context = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

function db() {
  return openMemoryDb(":memory:")
}

function focus(id: string, overrides: Partial<FocusItem> = {}): FocusItem {
  return {
    id,
    text: "把窗口改成两层",
    state: "open",
    updatedAt: "2026-11-20T00:00:00.000Z",
    ...overrides,
  }
}

test("dispatch_kind and repo survive the round trip and stay absent when unset", () => {
  const opened = db()
  try {
    upsertFocusStrict(opened, {
      id: "foc-code",
      text: "改后台的调度器",
      accept: "测试全绿",
      dispatchKind: "self-edit",
      repo: "ctrl",
    })
    const stored = getFocus(opened, "foc-code")
    assert.equal(stored?.dispatchKind, "self-edit")
    assert.equal(stored?.repo, "ctrl")

    upsertFocusStrict(opened, { id: "foc-plain", text: "看一眼日志", accept: "看完" })
    const plain = getFocus(opened, "foc-plain")
    assert.deepEqual(Object.keys(plain ?? {}).sort(), [
      "accept",
      "evidence",
      "id",
      "source",
      "state",
      "text",
      "updatedAt",
    ])
    assert.equal("dispatchKind" in (plain as object), false, "an unset column is not an empty field")
    assert.equal("repo" in (plain as object), false)

    transitionFocus(opened, { id: "foc-plain", repo: "ctrl", system: true, systemKind: "internal-migration", systemReason: "backfill" })
    assert.equal(getFocus(opened, "foc-plain")?.repo, "ctrl")
    assert.equal(getFocus(opened, "foc-plain")?.dispatchKind, undefined, "a repo write never invents a kind")
  } finally {
    opened.close()
  }
})

test("a stored column outweighs an empty model answer for the same field", () => {
  const opened = db()
  try {
    upsertFocusStrict(opened, {
      id: "foc-keep",
      text: "只读看一眼",
      accept: "看完",
      dispatchKind: "delegate",
      repo: "ctrl",
    })
    transitionFocus(opened, {
      id: "foc-keep",
      evidence: ["看完了"],
      system: true,
      systemKind: "worker-settle",
      systemReason: "worker reported",
    })
    const stored = getFocus(opened, "foc-keep")
    assert.equal(stored?.dispatchKind, "delegate")
    assert.equal(stored?.repo, "ctrl")
  } finally {
    opened.close()
  }
})

test("focus_set can pin the dispatch kind and the repo", async () => {
  const opened = db()
  try {
    const tool = createFocusSetTool({ db: opened })
    const created = await tool.execute(
      { text: "改后台", title: "改后台", dispatch_kind: "self-edit", repo: "ctrl" },
      context,
    )
    assert.equal(created.ok, true)
    const id = /\[open\] (\S+)/.exec(created.output)?.[1] as string
    const stored = getFocus(opened, id)
    assert.equal(stored?.dispatchKind, "self-edit")
    assert.equal(stored?.repo, "ctrl")
  } finally {
    opened.close()
  }
})

test("the scheduler path reads the declared kind first and the text second", () => {
  assert.equal(schedulerDispatchPath(focus("a")), "self-edit", "an undeclared item is code work")
  assert.equal(schedulerDispatchPath(focus("b", { dispatchKind: "delegate" })), "delegate")
  assert.equal(schedulerDispatchPath(focus("c", { dispatchKind: "self-edit" })), "self-edit")
  assert.equal(
    schedulerDispatchPath(focus("d", { text: "只读 看一眼日志", dispatchKind: "self-edit" })),
    "self-edit",
    "the declared column wins over the declaration in the text",
  )
  assert.equal(schedulerDispatchPath(focus("e", { text: "只读 看一眼日志" })), "delegate")
})

test("the scheduler sees every candidate while the panel keeps its 50 item page", () => {
  const opened = db()
  try {
    for (let index = 0; index < MAX_FOCUS_LIMIT + 5; index += 1) {
      upsertFocusStrict(opened, { id: `foc-${String(index).padStart(2, "0")}`, text: `条目 ${index}`, accept: "面板能用" })
    }
    assert.equal(listFocus(opened, { limit: 1_000 }).length, MAX_FOCUS_LIMIT, "the api page stays capped")
    assert.equal(listSchedulableFocus(opened).length, MAX_FOCUS_LIMIT + 5, "the scheduler is not truncated")
    upsertFocusStrict(opened, { id: "foc-done", text: "已经做完", accept: "做完", state: "review" })
    transitionFocus(opened, {
      id: "foc-done",
      state: "done",
      evidence: ["跑完了"],
      system: true,
      systemKind: "worker-settle",
      systemReason: "worker reported done",
    })
    assert.equal(
      listSchedulableFocus(opened).some((item) => item.id === "foc-done"),
      false,
      "a settled item drops out of the schedulable list",
    )
    assert.equal(
      listSchedulableFocus(opened).some((item) => item.id === "foc-done"),
      false,
    )
  } finally {
    opened.close()
  }
})

test("a queued or attached job on disk still counts as alive after a restart", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-job-alive-"))
  try {
    const queued = "20261128T014359Z-aaa001"
    const running = "20261128T014359Z-aaa002"
    const exited = "20261128T014359Z-aaa003"
    for (const id of [queued, running, exited]) mkdirSync(jobPaths(dir, id).dir, { recursive: true })

    writeFileSync(
      jobPaths(dir, queued).metaPath,
      JSON.stringify({ id: queued, task: "排队中", cwd: "/tmp", model: "", thinking: "", pid: 0, queuedAt: 1 }),
    )
    writeFileSync(
      jobPaths(dir, running).metaPath,
      JSON.stringify({
        id: running,
        task: "还在跑",
        cwd: "/tmp",
        model: "",
        thinking: "",
        pid: process.pid,
        startedAt: "2026-11-28T01:43:59.000Z",
      }),
    )
    writeFileSync(
      jobPaths(dir, exited).metaPath,
      JSON.stringify({
        id: exited,
        task: "跑完了",
        cwd: "/tmp",
        model: "",
        thinking: "",
        pid: process.pid,
        startedAt: "2026-11-28T01:43:59.000Z",
        exitedAt: "2026-11-28T01:45:00.000Z",
        code: 0,
      }),
    )

    assert.equal(isJobActiveOnDisk(dir, queued), true, "a queued job outlives the restart that queued it")
    assert.equal(isJobActiveOnDisk(dir, running), true, "an attached job keeps its claim")
    assert.equal(isJobActiveOnDisk(dir, exited), false)
    assert.equal(isJobActiveOnDisk(dir, "20261128T014359Z-aaa009"), false)
    const meta = JSON.parse(readFileSync(jobPaths(dir, exited).metaPath, "utf8")) as Record<string, unknown>
    assert.equal(meta.task, "跑完了", `${META_FILENAME} keeps its shape`)
  } finally {
    rmTreeSync(dir)
  }
})
