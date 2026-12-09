import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { after, test } from "node:test"
import { prepareSession, sessionCwd } from "../../src/jobs/session-resume.ts"
import { dropScratch, scratchDir } from "./rework-fixture.ts"

after(async () => {
  await dropScratch()
})

async function writeSession(dir: string, cwd: string, lines: string[] = ['{"type":"message","text":"keep"}']): Promise<string> {
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, "session.jsonl")
  await writeFile(file, `${JSON.stringify({ type: "session", version: 3, id: "sess-1", cwd })}\n${lines.join("\n")}\n`, "utf8")
  return file
}

test("sessionCwd reads the recorded cwd out of the first line and nothing else does", async () => {
  const root = await scratchDir("ctrl-session-resume-read-")
  const file = await writeSession(path.join(root, "pi"), "/tmp/ctrl-old-tree")
  assert.equal(sessionCwd(file), "/tmp/ctrl-old-tree")
  assert.equal(sessionCwd(path.join(root, "missing.jsonl")), undefined)
  const broken = path.join(root, "broken.jsonl")
  await writeFile(broken, "not json\n", "utf8")
  assert.equal(sessionCwd(broken), undefined)
  const other = path.join(root, "other.jsonl")
  await writeFile(other, '{"type":"message","cwd":"/tmp/x"}\n', "utf8")
  assert.equal(sessionCwd(other), undefined)
  const empty = path.join(root, "empty.jsonl")
  await writeFile(empty, "", "utf8")
  assert.equal(sessionCwd(empty), undefined)
})

test("a session whose recorded cwd is gone is cloned with only the header cwd rewritten", async () => {
  const root = await scratchDir("ctrl-session-resume-clone-")
  const gone = path.join(root, "worktrees", "delegate", "20261209T032211Z-727776")
  const history = [
    '{"type":"message","text":"look at /tmp/ctrl-old-tree/worktrees/delegate/20261209T032211Z-727776/a.ts"}',
    '{"type":"message","text":"done"}',
  ]
  const file = await writeSession(path.join(root, "old-pi"), gone, history)
  const before = await readFile(file, "utf8")
  const original = await stat(file)
  const fresh = path.join(root, "worktrees", "delegate", "20261209T032934Z-695e8d")
  await mkdir(fresh, { recursive: true })
  const targetDir = path.join(root, "jobs", "job-1", "pi")
  const prepared = prepareSession({ sessionPath: file, cwd: fresh, targetDir })
  assert.equal(prepared, path.join(targetDir, "session.jsonl"), "the copy lives in the target dir under the same name")
  const copy = await readFile(prepared, "utf8")
  const header = JSON.parse(copy.slice(0, copy.indexOf("\n"))) as Record<string, unknown>
  assert.deepEqual(
    header,
    { type: "session", version: 3, id: "sess-1", cwd: fresh },
    "only the header cwd changes, the rest of the header survives",
  )
  assert.equal(
    copy.slice(copy.indexOf("\n") + 1),
    before.slice(before.indexOf("\n") + 1),
    "every line after the header is byte for byte what it was, old paths included",
  )
  assert.equal(await readFile(file, "utf8"), before, "the original session file is untouched")
  const kept = await stat(file)
  assert.equal(kept.mtimeMs, original.mtimeMs, "the original file is not rewritten")
})

test("a session whose recorded cwd still exists is resumed in place without a copy", async () => {
  const root = await scratchDir("ctrl-session-resume-inplace-")
  const live = path.join(root, "worktrees", "delegate", "live-tree")
  await mkdir(live, { recursive: true })
  const file = await writeSession(path.join(root, "old-pi"), live)
  const targetDir = path.join(root, "jobs", "job-2", "pi")
  assert.equal(prepareSession({ sessionPath: file, cwd: live, targetDir }), file)
  const other = path.join(root, "other-tree")
  await mkdir(other, { recursive: true })
  assert.equal(
    prepareSession({ sessionPath: file, cwd: other, targetDir }),
    file,
    "a recorded cwd that still exists wins over the new cwd, so nothing is copied",
  )
  assert.equal(existsSync(targetDir), false, "no copy is made when the old tree is still there")
})

test("a session that cannot be read as a session header is opened as it is", async () => {
  const root = await scratchDir("ctrl-session-resume-broken-")
  const targetDir = path.join(root, "jobs", "job-3", "pi")
  const missing = path.join(root, "nothing.jsonl")
  assert.equal(prepareSession({ sessionPath: missing, cwd: root, targetDir }), missing)
  const broken = path.join(root, "broken.jsonl")
  await writeFile(broken, "{}\n", "utf8")
  assert.equal(prepareSession({ sessionPath: broken, cwd: root, targetDir }), broken)
  const headerOnly = path.join(root, "headerless.jsonl")
  await writeFile(headerOnly, '{"type":"message","cwd":"/tmp/ctrl-gone"}\n', "utf8")
  assert.equal(prepareSession({ sessionPath: headerOnly, cwd: root, targetDir }), headerOnly)
  assert.equal(existsSync(targetDir), false, "a session it cannot read is left to pi to complain about")
})

test("a session that matches the new cwd needs no copy even when the old tree is gone", async () => {
  const root = await scratchDir("ctrl-session-resume-same-")
  const file = await writeSession(path.join(root, "old-pi"), root)
  const targetDir = path.join(root, "jobs", "job-4", "pi")
  assert.equal(prepareSession({ sessionPath: file, cwd: root, targetDir }), file)
  assert.equal(existsSync(targetDir), false)
})
