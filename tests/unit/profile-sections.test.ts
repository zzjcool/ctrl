import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { MAX_PROFILE_HISTORY, trimProfileHistory } from "../../src/memory/compaction-maintenance.ts"
import {
  PROFILE_DEFAULT_SECTION,
  PROFILE_SECTIONS,
  PROFILE_SHRINK_GUARD_CHARS,
  applyProfilePatches,
  migrateProfileSections,
  parseProfileSections,
  readProfile,
  renderProfileSections,
  writeProfile,
} from "../../src/memory/profile.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-profile-sections-"))
  dirs.push(home)
  return home
}

function legacyProfile(): string {
  const bullet = "回答先给结论再给理由；改动前先跑 typecheck；代码里不写注释；只改源码和测试；"
  return Array.from({ length: 200 }, () => bullet)
    .join("")
    .slice(0, 6_588)
}

const FOUR_SECTIONS = [
  "## 用户偏好",
  "- 只说中文",
  "",
  "## 长期约定",
  "- 交活前跑全量测试",
  "",
  "## 系统现状",
  "- 记忆库是 SQLite",
  "",
  "## 进行中主线",
  "- Issue #17",
].join("\n")

test("a legacy one-line profile with no headings survives a parse and a render", () => {
  const legacy = legacyProfile()
  assert.equal(legacy.includes("\n"), false, "the fixture is one line")
  assert.equal(legacy.includes("##"), false, "the fixture has no section heading")
  assert.ok(Array.from(legacy).length >= 6_000)

  const parsed = parseProfileSections(legacy)
  assert.equal(parsed.sections.length, 0, "no heading means no section yet")
  assert.equal(parsed.preamble, legacy.trim(), "every character is still in the preamble")
  assert.equal(renderProfileSections(parsed), legacy.trim(), "the render is lossless")

  const migrated = migrateProfileSections(parsed)
  assert.equal(migrated.preamble, "")
  assert.deepEqual(migrated.sections.map((section) => section.title), [PROFILE_DEFAULT_SECTION])
  assert.equal(migrated.sections[0]?.body, legacy.trim(), "the old text moves into the default section, unchanged")
})

test("a section patch on a legacy profile keeps every character and never trips the shrink guard", async () => {
  const legacy = legacyProfile()
  const patched = applyProfilePatches(legacy, [{ section: "用户偏好", mode: "append", text: "- 回答先给结论" }])

  assert.equal(patched.applied, 1)
  assert.deepEqual(patched.rejected, [])
  assert.match(patched.text, /^## 用户偏好\n- 回答先给结论/)
  assert.match(patched.text, /## 系统现状/)
  assert.ok(patched.text.includes(legacy.trim()), "the legacy body is still there, character for character")
  assert.ok(Array.from(patched.text).length > Array.from(legacy).length, "a patch can only make it longer")

  const agentHome = await tempHome()
  writeProfile(agentHome, legacy)
  const written = writeProfile(agentHome, patched.text)
  assert.equal(written.unchanged, undefined, "the patched profile was written")
  const onDisk = readProfile(agentHome) ?? ""
  assert.ok(onDisk.includes(legacy.trim()), "no character was lost on the way to disk")

  const history = await readdir(path.join(agentHome, "profile.history"))
  assert.equal(history.length, 1, "the replaced version is archived, not lost")
  assert.equal((await readFile(path.join(agentHome, "profile.history", history[0] ?? ""), "utf8")).trim(), legacy.trim())
})

test("append and replace keep the four sections in their canonical order", () => {
  const appended = applyProfilePatches(FOUR_SECTIONS, [
    { section: "进行中主线", text: "- Issue #18" },
    { section: "用户偏好", text: "- 先给结论" },
  ])
  assert.equal(appended.applied, 2)
  assert.deepEqual(
    parseProfileSections(appended.text).sections.map((section) => section.title),
    [...PROFILE_SECTIONS],
  )
  assert.match(appended.text, /## 用户偏好\n- 只说中文\n- 先给结论/)
  assert.match(appended.text, /## 进行中主线\n- Issue #17\n- Issue #18/)

  const replaced = applyProfilePatches(FOUR_SECTIONS, [{ section: "系统现状", mode: "replace", text: "- 只有一行" }])
  assert.equal(replaced.applied, 1)
  assert.match(replaced.text, /## 系统现状\n- 只有一行\n/)
  assert.doesNotMatch(replaced.text, /记忆库是 SQLite/)
  assert.match(replaced.text, /## 用户偏好\n- 只说中文/, "the other sections are untouched")
})

test("a patch may create a missing section of the fixed four", () => {
  const patched = applyProfilePatches("## 用户偏好\n- 只说中文", [
    { section: "长期约定", mode: "append", text: "- 先跑测试" },
  ])
  assert.equal(patched.applied, 1)
  assert.deepEqual(patched.text.split("\n"), ["## 用户偏好", "- 只说中文", "", "## 长期约定", "- 先跑测试"])
})

test("patches that would wipe or halve the profile are refused, not applied", () => {
  const long = `## 用户偏好\n${Array.from({ length: 30 }, (_, index) => `- 长期偏好 ${index}: 写清楚一点，不要含糊`).join("\n")}`
  assert.ok(Array.from(long).length >= PROFILE_SHRINK_GUARD_CHARS)

  const halved = applyProfilePatches(long, [{ section: "用户偏好", mode: "replace", text: "- 只剩一行" }])
  assert.equal(halved.applied, 0, "a replace past the shrink guard is refused")
  assert.equal(halved.text, long)
  assert.match(halved.rejected.join("\n"), /would shrink to/)

  const wiped = applyProfilePatches(FOUR_SECTIONS, PROFILE_SECTIONS.map((section) => ({ section, mode: "replace", text: "  " })))
  assert.equal(wiped.applied, 0, "blank patches never empty a section")
  assert.equal(wiped.text, FOUR_SECTIONS)
  assert.equal(wiped.rejected.length, PROFILE_SECTIONS.length)

  const unknown = applyProfilePatches(FOUR_SECTIONS, [
    { section: "别的章节", text: "- x" },
    { section: "用户偏好", mode: "prepend", text: "- y" },
    { section: "用户偏好", text: "   " },
    "not an object",
  ])
  assert.equal(unknown.applied, 0)
  assert.equal(unknown.text, FOUR_SECTIONS)
  assert.equal(unknown.rejected.length, 4)
  assert.match(unknown.rejected.join("\n"), /unknown section 别的章节/)
  assert.match(unknown.rejected.join("\n"), /unknown mode prepend/)
})

test("a profile that is already one of the four sections round-trips", () => {
  const parsed = parseProfileSections(FOUR_SECTIONS)
  assert.equal(parsed.preamble, "")
  assert.deepEqual(
    parsed.sections.map((section) => [section.title, section.body]),
    [
      ["用户偏好", "- 只说中文"],
      ["长期约定", "- 交活前跑全量测试"],
      ["系统现状", "- 记忆库是 SQLite"],
      ["进行中主线", "- Issue #17"],
    ],
  )
  assert.equal(renderProfileSections(parsed), FOUR_SECTIONS)
  assert.deepEqual(parseProfileSections(""), { preamble: "", sections: [] })
  assert.equal(renderProfileSections(parseProfileSections("")), "")
})

test("writeProfile archives at most thirty versions and always keeps the newest", async () => {
  const agentHome = await tempHome()
  const dir = path.join(agentHome, "profile.history")
  let at = Date.parse("2026-11-20T08:00:00.000Z")
  const versions = Array.from({ length: MAX_PROFILE_HISTORY + 6 }, (_, index) => `# v${index}\n- 同样长度的偏好文本 ${index}`)

  for (const version of versions) {
    at += 1_000
    writeProfile(agentHome, version, new Date(at))
  }
  assert.equal(readProfile(agentHome)?.trim(), versions[versions.length - 1])

  const names = (await readdir(dir)).sort()
  assert.equal(names.length, MAX_PROFILE_HISTORY, "the history is capped, not unbounded")
  const newest = names[names.length - 1] ?? ""
  const replacement = versions[versions.length - 2] ?? ""
  assert.equal((await readFile(path.join(dir, newest), "utf8")).trim(), replacement, "the newest backup is the last version")

  const kept = trimProfileHistory(agentHome, 1)
  const left = await readdir(dir)
  assert.equal(left.length, 1, "keep=1 leaves exactly one file")
  assert.equal(left[0], newest, "and it is always the newest")
  assert.equal(kept.length, MAX_PROFILE_HISTORY - 1)
})

test("writeProfile stages the write and leaves no temporary file behind", async () => {
  const agentHome = await tempHome()
  writeProfile(agentHome, FOUR_SECTIONS)
  writeProfile(agentHome, `${FOUR_SECTIONS}\n- 追加一行`)
  const entries = await readdir(agentHome)
  assert.deepEqual(
    entries.filter((name) => name.endsWith(".tmp")),
    [],
    "no orphan staging file",
  )
  assert.deepEqual(entries.sort(), ["profile.history", "profile.md"])
})

test("writeProfile still refuses an empty body and an unchanged rewrite", async () => {
  const agentHome = await tempHome()
  writeProfile(agentHome, FOUR_SECTIONS)
  assert.throws(() => writeProfile(agentHome, "   "), /non-empty/)
  assert.equal(writeProfile(agentHome, FOUR_SECTIONS).unchanged, true)
  const history = await readdir(path.join(agentHome, "profile.history")).catch(() => [] as string[])
  assert.equal(history.length, 0, "an unchanged rewrite archives nothing")
})
