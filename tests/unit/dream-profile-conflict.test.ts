import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import {
  DREAM_INSTRUCTIONS,
  PROFILE_SHRINK_GUARD_CHARS,
  PROFILE_SHRINK_GUARD_RATIO,
  writeProfile,
} from "../../src/memory/dream.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-dream-profile-"))
  dirs.push(dir)
  return dir
}

test("the profile rule lets a contradicting line be replaced instead of piling both conclusions up", () => {
  assert.match(DREAM_INSTRUCTIONS, /when the new events contradict a line, replace that line/u)
  assert.match(DREAM_INSTRUCTIONS, /write the date into the line you write in its place/u)
  assert.match(DREAM_INSTRUCTIONS, /never keep two mutually exclusive conclusions/u)
  assert.match(DREAM_INSTRUCTIONS, /keep every long-term preference/u, "long-term preferences are still kept")
})

test("the patch rule carries the same no-coexisting-conclusions sentence as the rewrite rule", () => {
  const from = DREAM_INSTRUCTIONS.indexOf("- `profilePatches`")
  const to = DREAM_INSTRUCTIONS.indexOf("- `profileRewrite`")
  assert.ok(from >= 0 && to > from, "the patch bullet is still there")
  const patches = DREAM_INSTRUCTIONS.slice(from, to)
  assert.match(patches, /when the new events contradict a line, replace that line/u)
  assert.match(patches, /write the date into the line you write in its place/u)
  assert.match(patches, /never keep two mutually exclusive conclusions/u)
})

test("the old instruction that nothing may ever be dropped is gone", () => {
  assert.doesNotMatch(DREAM_INSTRUCTIONS, /drop nothing that is still true/u)
})

test("the profile shrink guard the rewrite leans on is untouched", async () => {
  assert.equal(PROFILE_SHRINK_GUARD_CHARS, 200)
  assert.equal(PROFILE_SHRINK_GUARD_RATIO, 0.5)
  const dir = await home()
  writeProfile(dir, `# 用户\n${"- 一个要保留的长期偏好\n".repeat(40)}`)
  assert.throws(() => writeProfile(dir, "# 用户\n- 只剩一行\n"), /profile rewrite refused/u)
  assert.equal(writeProfile(dir, "# 用户\n- 只剩一行\n", new Date(), { allowShrink: true }).unchanged, undefined)
})
