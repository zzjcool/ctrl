import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { READ_ONLY_WINDOW_CHARS, checkReadOnlyDeclaration } from "../../src/jobs/write-guard.ts"

interface DelegateHistoryEntry {
  id: string
  head: string
}

interface DelegateHistory {
  source: string
  windowChars: number
  entries: DelegateHistoryEntry[]
}

const fixturePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "delegate-history.json",
)

const history = JSON.parse(readFileSync(fixturePath, "utf8")) as DelegateHistory

const LEGACY_HEAD_300 = /只读|纯只读|不要修改|绝不修改|不改任何|read-only/i

const DECLARED_READ_ONLY =
  /只读|read[-\s]?only|readonly|不(?:要|许|准|得|会|应)?(?:再)?(?:改|写|动|改动|修改|编辑)(?:任何)?(?:文件|代码|源码|源文件|仓库文件|东西|内容)|(?:(?:不要|绝不|禁止|不许|不准|不得|不能)(?:再)?修改)|do\s+not\s+(?:modify|edit|write|change)|don['’]t\s+(?:modify|edit|write|change)|no\s+(?:file\s+)?(?:edits?|writes?|changes?)|never\s+(?:modify|edit|write|change)/i

test("只读 at the start of a task is enough to be admitted", () => {
  assert.deepEqual(checkReadOnlyDeclaration("只读调查：量一下 390 宽度下正文的字号"), { ok: true })
})

test("the historical top case 不要修改任何文件 is admitted", () => {
  assert.deepEqual(
    checkReadOnlyDeclaration("**只读调查，60 秒。绝不修改任何文件、不 git 写、不 restart。**"),
    { ok: true },
  )
})

test("a task with no declaration is refused with the self_edit route in the reason", () => {
  const result = checkReadOnlyDeclaration("在 src 目录下统计所有 .ts 文件的数量，只输出这个数字")
  assert.equal(result.ok, false)
  assert.match(result.reason ?? "", /self_edit/)
  assert.match(result.reason ?? "", /只读/)
})

test("an empty or whitespace-only task is refused", () => {
  assert.equal(checkReadOnlyDeclaration("").ok, false)
  assert.equal(checkReadOnlyDeclaration("   \n\t ").ok, false)
})

test("each required declaration is admitted", () => {
  const declarations = [
    "只读",
    "不要修改",
    "绝不修改",
    "禁止修改",
    "不改任何文件",
    "不写文件",
    "read-only",
    "readonly",
    "do not modify",
    "don't modify",
    "no file edits",
    "no writes",
  ]
  for (const declaration of declarations) {
    assert.equal(checkReadOnlyDeclaration(`${declaration}：check the job list`).ok, true, declaration)
  }
})

test("the read-only declaration is an opening rule: just inside the window passes, just outside refuses", () => {
  assert.equal(READ_ONLY_WINDOW_CHARS, 400)
  const inside = `${"a".repeat(READ_ONLY_WINDOW_CHARS - 2)}只读`
  const outside = `${"a".repeat(READ_ONLY_WINDOW_CHARS)}只读`
  assert.equal(inside.length, READ_ONLY_WINDOW_CHARS)
  assert.equal(checkReadOnlyDeclaration(inside).ok, true)
  assert.equal(checkReadOnlyDeclaration(outside).ok, false)
})

test("a declaration deep inside the body does not count as an opening declaration", () => {
  const late = `${"a".repeat(2_000)}只读`
  assert.equal(checkReadOnlyDeclaration(late).ok, false)
  const early = `${"a".repeat(300)}只读`
  assert.equal(checkReadOnlyDeclaration(early).ok, true)
})

test("negation is never parsed, so 不是只读 still counts as a declaration", () => {
  assert.deepEqual(checkReadOnlyDeclaration("不是只读任务，但先把文件列表列出来"), { ok: true })
})

test("the no-modification declarations used by historical smoke and probe tasks are admitted", () => {
  const declarations = [
    "不要改仓库文件、不要 git 写、不要重启服务",
    "不改文件、不 git、不重启",
    "不要改任何东西：只执行 echo 并贴出输出",
    "只做调研，不写代码、不改文件、不重启",
    "不改任何源码，代码一行不改",
  ]
  for (const declaration of declarations) {
    assert.equal(checkReadOnlyDeclaration(`${declaration}。`).ok, true, declaration)
  }
})

test("the snapshot is the 760-task corpus that produced the 592/168 measurement", () => {
  assert.equal(history.windowChars, READ_ONLY_WINDOW_CHARS)
  assert.equal(history.entries.length, 760)
  const legacyAdmitted = history.entries.filter((entry) => LEGACY_HEAD_300.test(entry.head.slice(0, 300)))
  assert.equal(legacyAdmitted.length, 592)
  assert.equal(history.entries.length - legacyAdmitted.length, 168)
})

test("the shipped gate admits 651 historical delegate tasks and refuses 109", () => {
  const decisions = history.entries.map((entry) => ({ entry, result: checkReadOnlyDeclaration(entry.head) }))
  const admitted = decisions.filter((decision) => decision.result.ok)
  const refused = decisions.filter((decision) => !decision.result.ok)
  assert.equal(admitted.length, 651)
  assert.equal(refused.length, 109)
  for (const decision of refused) {
    assert.match(decision.result.reason ?? "", /self_edit/, decision.entry.id)
  }
})

test("no historical task that declares read-only in its opening is permanently refused", () => {
  const declared = history.entries.filter((entry) => DECLARED_READ_ONLY.test(entry.head))
  assert.equal(declared.length, 651)
  const blocked = declared.filter((entry) => !checkReadOnlyDeclaration(entry.head).ok)
  assert.deepEqual(blocked.map((entry) => entry.id), [])
})

test("every historical task whose first line opens with 只读 is admitted", () => {
  const opening = history.entries.filter((entry) => /只读/.test(entry.head.split("\n")[0] ?? ""))
  assert.equal(opening.length, 551)
  const blocked = opening.filter((entry) => !checkReadOnlyDeclaration(entry.head).ok)
  assert.deepEqual(blocked.map((entry) => entry.id), [])
})
