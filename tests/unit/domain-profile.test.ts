import assert from "node:assert/strict"
import { test } from "node:test"
import {
  PROFILE_DEFAULT_SECTION,
  PROFILE_MAX_BYTES,
  PROFILE_PATCH_MAX_CHARS,
  applyProfilePatches,
  clipProfileLines,
  migrateProfileSections,
  orderProfileSections,
  parseProfileSections,
  profileBudgetText,
  profileContentText,
  profileDiff,
  profileGrowthReason,
  profileOnDiskBytes,
  profileSectionName,
  profileShrinkFloor,
  profileShrinkProblem,
  renderProfileSections,
  utf8Bytes,
} from "../../src/memory/domain-profile.ts"

const SECTIONS_TEXT = [
  "关于这个人的一句话。",
  "",
  "## 系统现状",
  "- 记忆库是 SQLite",
  "",
  "## 用户偏好",
  "- 中文回复",
  "",
  "## 自定义",
  "- 读代码先 grep",
].join("\n")

test("parse and render are inverses, so a profile body survives a rewrite", () => {
  const parsed = parseProfileSections(SECTIONS_TEXT)
  assert.equal(parsed.preamble, "关于这个人的一句话。")
  assert.deepEqual(
    parsed.sections.map((section) => section.title),
    ["系统现状", "用户偏好", "自定义"],
  )
  const rendered = renderProfileSections(parsed)
  assert.deepEqual(parseProfileSections(rendered), parsed)
  assert.equal(renderProfileSections(parseProfileSections(rendered)), rendered)
})

test("a heading-less preamble migrates into the default section", () => {
  const parsed = migrateProfileSections(parseProfileSections("只有一段话，没有任何标题。"))
  assert.equal(parsed.preamble, "")
  assert.deepEqual(parsed.sections, [{ title: PROFILE_DEFAULT_SECTION, body: "只有一段话，没有任何标题。" }])
  assert.deepEqual(migrateProfileSections(parseProfileSections("")), { preamble: "", sections: [] })
  const already = parseProfileSections("## 用户偏好\n- 中文回复")
  assert.equal(migrateProfileSections(already), already, "a sectioned profile is left alone")
})

test("known sections are put in the canonical order and unknown ones follow them", () => {
  const ordered = orderProfileSections([
    { title: "自定义", body: "- 读代码先 grep" },
    { title: "进行中主线", body: "- #70" },
    { title: "用户偏好", body: "- 中文回复" },
  ])
  assert.deepEqual(
    ordered.map((section) => section.title),
    ["用户偏好", "进行中主线", "自定义"],
  )
})

test("two sections with the same title are folded into one in canonical order", () => {
  const ordered = orderProfileSections([
    { title: "系统现状", body: "- 记忆库是 SQLite" },
    { title: "系统现状", body: "- 存储层分 store" },
  ])
  assert.deepEqual(ordered, [{ title: "系统现状", body: "- 记忆库是 SQLite\n- 存储层分 store" }])
})

test("an append keeps the old body and a replace overwrites it", () => {
  const current = "## 用户偏好\n- 中文回复"
  const appended = applyProfilePatches(current, [{ section: "用户偏好", text: "- 少用 emoji" }])
  assert.equal(appended.applied, 1)
  assert.deepEqual(appended.rejected, [])
  assert.match(appended.text, /- 中文回复\n- 少用 emoji/u)

  const replaced = applyProfilePatches(current, [{ section: "用户偏好", mode: "replace", text: "- 少用 emoji" }])
  assert.equal(replaced.text, "## 用户偏好\n- 少用 emoji")
})

test("patches reject an unknown section, an unknown mode, a heading and an empty body", () => {
  const current = "## 用户偏好\n- 中文回复"
  const rejected = applyProfilePatches(current, [
    { section: "不存在的节", text: "- x" },
    { section: "用户偏好", mode: "prepend", text: "- x" },
    { section: "用户偏好", text: "- x\n## 另一个节\n- y" },
    { section: "用户偏好", text: "   " },
    "not an object",
  ])
  assert.equal(rejected.applied, 0)
  assert.equal(rejected.text, current, "a refused patch leaves the profile untouched")
  assert.deepEqual(rejected.rejected, [
    "unknown section 不存在的节",
    "unknown mode prepend",
    "embedded heading in 用户偏好",
    "empty text for 用户偏好",
    "patch is not an object",
  ])
})

test("later patches see what the earlier ones wrote and a new section lands in canonical order", () => {
  const result = applyProfilePatches("## 系统现状\n- 记忆库是 SQLite", [
    { section: "用户偏好", text: "- 中文回复" },
    { section: "用户偏好", text: "- 少用 emoji" },
  ])
  assert.equal(result.applied, 2)
  assert.equal(result.text, "## 用户偏好\n- 中文回复\n- 少用 emoji\n\n## 系统现状\n- 记忆库是 SQLite")
})

test("replacing a long section with a fraction of it is refused", () => {
  const long = `- ${"啊".repeat(400)}`
  const current = `## 用户偏好\n${long}\n\n## 系统现状\n- ${"b".repeat(400)}`
  const result = applyProfilePatches(current, [{ section: "用户偏好", mode: "replace", text: "- 就这一句" }])
  assert.equal(result.applied, 0)
  assert.equal(result.rejected.length, 1)
  assert.match(result.rejected[0] ?? "", /would cut it in half/u)
})

test("over budget, a shrinking replace has to shed the byte floor in one go", () => {
  const current = `## 系统现状\n${"啊".repeat(1_000)}\n\n## 用户偏好\n${"b".repeat(PROFILE_MAX_BYTES - 2_900)}`
  const before = profileOnDiskBytes(current)
  assert.ok(before > PROFILE_MAX_BYTES, `the fixture is ${before} bytes`)
  const floor = profileShrinkFloor(before)
  const creeping = applyProfilePatches(current, [
    { section: "系统现状", mode: "replace", text: "啊".repeat(950) },
  ])
  assert.equal(creeping.applied, 0)
  assert.match(creeping.rejected[0] ?? "", new RegExp(`${floor} bytes`, "u"))
  const deep = applyProfilePatches(current, [{ section: "系统现状", mode: "replace", text: "- 只剩一条" }])
  assert.equal(deep.applied, 1, deep.rejected.join("; "))
})

test("the shrink floor never drops below the byte minimum", () => {
  assert.equal(profileShrinkFloor(1_000), 256)
  assert.equal(profileShrinkFloor(40_000), 400)
})

test("profileOnDiskBytes counts the trailing newline and the utf8 size", () => {
  assert.equal(profileOnDiskBytes(""), 1)
  assert.equal(profileOnDiskBytes("abc"), 4)
  assert.equal(profileOnDiskBytes("中文"), 7)
  assert.equal(utf8Bytes("中"), 3)
  assert.equal(profileOnDiskBytes("中文"), utf8Bytes("中文\n"))
})

test("a whole-profile halving is refused while over the char guard", () => {
  const current = `## 系统现状\n- ${"a".repeat(400)}`
  const problem = profileShrinkProblem({ current, next: "## 系统现状\n- 短" })
  assert.ok(problem !== undefined)
  assert.match(problem, /more than half of a profile worth keeping/u)
  assert.equal(profileShrinkProblem({ current: "## 系统现状\n- 短", next: "## 系统现状\n- 更短" }), undefined)
})

test("the promote budget line names the budget and how far over it the profile is", () => {
  assert.equal(
    profileBudgetText(PROFILE_MAX_BYTES - 100, PROFILE_MAX_BYTES),
    `profile.md is ${PROFILE_MAX_BYTES - 100} of ${PROFILE_MAX_BYTES} bytes and the prompt tail injects at most ` +
      `${PROFILE_MAX_BYTES} bytes of it`,
  )
  assert.match(profileBudgetText(PROFILE_MAX_BYTES + 500, PROFILE_MAX_BYTES), /500 over budget/u)
})

test("the growth reason names both byte counts and the floor a replace has to shed", () => {
  const reason = profileGrowthReason(9_000, 9_500)
  assert.match(reason, /9500 bytes/u)
  assert.match(reason, /it is 9000 bytes now/u)
  assert.match(reason, new RegExp(`${profileShrinkFloor(9_000)} bytes`, "u"))
})

test("only the non-empty content lines reach the prompt", () => {
  assert.equal(
    profileContentText("## 用户偏好\n- 中文回复\n\n## 系统现状\n\n## 长期约定\n- 交活前跑全量"),
    "## 用户偏好\n- 中文回复\n\n## 长期约定\n- 交活前跑全量",
  )
})

test("a profile diff counts added and removed lines as a multiset", () => {
  const diff = profileDiff("a\nb\nb\nc", "b\nc\nd")
  assert.deepEqual(diff.added, ["d"])
  assert.deepEqual(diff.removed, ["a", "b"])
  assert.deepEqual(profileDiff("same", "same"), { added: [], removed: [] })
})

test("clipProfileLines stops at the character window first", () => {
  const body = "aaaa\nbbbb\ncccc"
  assert.equal(clipProfileLines(body, 10, 1_000), "aaaa\nbbbb")
  assert.equal(clipProfileLines(body, 4, 1_000), "aaaa")
  assert.equal(clipProfileLines(body, 2, 1_000), "aa")
  assert.equal(clipProfileLines(body, 0, 1_000), "")
})

test("clipProfileLines stops at the byte window when a line is wider than its characters", () => {
  const body = "中文中文\n第二行"
  assert.equal(utf8Bytes("中文中文"), 12)
  assert.equal(clipProfileLines(body, 1_000, 12), "中文中文")
  assert.equal(clipProfileLines(body, 1_000, 9), "中文中")
  assert.equal(clipProfileLines(body, 1_000, 0), "")
})

test("an unknown section name falls back to the default one", () => {
  assert.equal(profileSectionName(undefined), PROFILE_DEFAULT_SECTION)
  assert.equal(profileSectionName(""), PROFILE_DEFAULT_SECTION)
  assert.equal(profileSectionName("乱写的"), PROFILE_DEFAULT_SECTION)
  assert.equal(profileSectionName("用户偏好"), "用户偏好")
})

test("a patch is clipped to the per-promote character cap", () => {
  const body = `- ${"x".repeat(PROFILE_PATCH_MAX_CHARS + 50)}`
  const result = applyProfilePatches("## 系统现状\n- 记忆库是 SQLite", [{ section: "系统现状", text: body }])
  assert.equal(result.applied, 1)
  const tail = (result.text.split("\n").at(-1) ?? "").replace(/^- /u, "")
  assert.ok(Array.from(tail).length <= PROFILE_PATCH_MAX_CHARS, `kept ${Array.from(tail).length} characters`)
})
