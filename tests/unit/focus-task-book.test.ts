import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { FocusItem } from "../../src/memory/focus.ts"
import { parseFocusOutcome } from "../../src/server/focus-outcome.ts"
import { FOCUS_BACKGROUND_HEAD, FOCUS_NO_ACCEPT_LINE, schedulerWorkerTask } from "../../src/server/scheduler.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

const NOTE = "issue #53。剩余项：图片加载失败时点名是哪个 `src`。"

function item(over: Partial<FocusItem> = {}): FocusItem {
  return { id: "foc-task", text: NOTE, state: "open", updatedAt: "2026-12-09T00:00:00.000Z", ...over }
}

async function repoWithMain(): Promise<{ dir: string; sha: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-task-book-"))
  dirs.push(dir)
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-b", "main")
  git("config", "user.email", "ctrl@example.test")
  git("config", "user.name", "ctrl test")
  await writeFile(path.join(dir, "a.txt"), "a\n")
  git("add", "a.txt")
  git("commit", "-m", "seed")
  return { dir, sha: git("rev-parse", "HEAD") }
}

test("the human note is carried whole, but only as background marked a record, not instructions", () => {
  const text = schedulerWorkerTask(item())
  assert.ok(text.includes(`${FOCUS_BACKGROUND_HEAD}\n${NOTE}`), "the note follows the background header verbatim")
  assert.doesNotMatch(text, /^任务：/mu, "the note is never handed over as the task line")
  assert.equal(text.split("\n")[2], "要做什么：issue #53", "the task line is a one line headline, not the whole note")
})

test("a focus with an acceptance line takes accept as the task, never the note", () => {
  const text = schedulerWorkerTask(item({ accept: "图片加载失败时点名是哪个 src" }))
  assert.equal(text.split("\n")[2], "要做什么：图片加载失败时点名是哪个 src")
  assert.ok(text.indexOf("要做什么：图片") < text.indexOf(FOCUS_BACKGROUND_HEAD), "the task line comes before the background")
  assert.doesNotMatch(text, /^要做什么：issue/u)
})

test("a focus without an acceptance line says so and asks what is missing instead of guessing from the note", () => {
  const text = schedulerWorkerTask(item())
  assert.ok(text.includes(FOCUS_NO_ACCEPT_LINE), "the missing acceptance line is named")
  assert.match(FOCUS_NO_ACCEPT_LINE, /先报告缺什么信息/u)
  assert.match(FOCUS_NO_ACCEPT_LINE, /不要从下面的笔记里猜任务/u)
  assert.doesNotMatch(text, /^要做什么：.*剩余项/mu, "the note body never becomes the task line")
})

test("a note naming a commit already on main is handed over as verify only", async () => {
  const { dir, sha } = await repoWithMain()
  const text = schedulerWorkerTask(item({ repo: dir, text: `issue #53。\n\`cfc208\` 已完成 → commit \`${sha}\`。` }))
  assert.match(text, /已经在 main 上/u)
  assert.match(text, /不要重新实现/u)
  assert.ok(text.includes(sha))
  assert.equal(parseFocusOutcome(text), undefined, "the verify only note is not a parseable outcome line")
})

test("a commit on main named only in the evidence counts as delivered too", async () => {
  const { dir, sha } = await repoWithMain()
  const text = schedulerWorkerTask(item({ repo: dir, evidence: [`commit:${sha}`] }))
  assert.match(text, /已经在 main 上/u)
})

test("a sha main does not contain is dispatched as normal work", async () => {
  const { dir } = await repoWithMain()
  const text = schedulerWorkerTask(item({ repo: dir, text: "issue #53。基线 deadbee 还没进 main，先把它接上。" }))
  assert.doesNotMatch(text, /已经在 main 上/u)
  assert.doesNotMatch(text, /不要重新实现/u)
  assert.equal(text.split("\n")[2], "要做什么：issue #53")
})
