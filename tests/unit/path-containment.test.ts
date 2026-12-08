import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  containedInclusive,
  containedStrict,
  realOrResolved,
  realOrResolvedSync,
  sameDirectory,
} from "../../src/util/path.ts"

function scratch(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

test("containedStrict refuses the root itself and every prefix trap", () => {
  assert.equal(containedStrict("/a", "/a"), false, "the root is not inside itself")
  assert.equal(containedStrict("/a", "/a/b"), true)
  assert.equal(containedStrict("/a", "/a/b/c.png"), true)
  assert.equal(containedStrict("/a", "/ab"), false, "a sibling that shares the text prefix is outside")
  assert.equal(containedStrict("/a", "/ab/c"), false, "the prefix trap survives a deeper candidate")
  assert.equal(containedStrict("/a", "/b"), false)
  assert.equal(containedStrict("/a/", "/a/b"), true, "a trailing separator on the root changes nothing")
  assert.equal(containedStrict("/a", "/a/"), false, "a trailing separator is still the root itself")
})

test("containedInclusive keeps the root itself and uses the same prefix rule", () => {
  assert.equal(containedInclusive("/a", "/a"), true, "the inclusive primitive owns the root")
  assert.equal(containedInclusive("/a", "/a/"), true)
  assert.equal(containedInclusive("/a", "/ab"), false)
  assert.equal(containedInclusive("/a", "/a/b"), true)
  assert.equal(containedInclusive("/a", "/b"), false)
})

test("the two primitives answer the root case differently and are not interchangeable", () => {
  assert.equal(containedStrict("/a", "/a"), false)
  assert.equal(containedInclusive("/a", "/a"), true)
  for (const [root, candidate] of [
    ["/a", "/a/b"],
    ["/a", "/ab"],
    ["/a", "/a/b/../c"],
  ] as const) {
    assert.equal(containedStrict(root, candidate), containedInclusive(root, candidate), `${candidate} agrees off the root`)
  }
})

test("a relative candidate is outside on both primitives", () => {
  for (const candidate of ["a/b", "./a", "", "a"]) {
    assert.equal(containedStrict("/a", candidate), false, `${JSON.stringify(candidate)} is not absolute`)
    assert.equal(containedInclusive("/a", candidate), false, `${JSON.stringify(candidate)} is not absolute`)
  }
})

test("parent segments never climb back into the root", () => {
  assert.equal(containedStrict("/a", "/a/../b"), false)
  assert.equal(containedStrict("/a", "/a/b/../../etc/passwd"), false)
  assert.equal(containedInclusive("/a", "/a/../a"), true, "both sides resolve, so a .. that lands home is the root itself")
  assert.equal(containedInclusive("/a", "/a/../ab"), false, "a .. that lands on a sibling is still outside")
  assert.equal(containedStrict("/a/b", "/a/b/../b/c"), true, "a .. that stays inside resolves clean")
  assert.equal(containedStrict("/", "/etc/passwd"), true, "the filesystem root contains everything")
})

test("the strict primitive is POSIX-only, so on Windows every candidate reads as outside", () => {
  assert.equal(containedStrict("/a", "/a/b"), true, "on POSIX the leading slash is the whole requirement")
  assert.equal(containedStrict("C:\\repo", "C:\\repo\\worktree"), false, "no leading slash, so Windows containment is false")
  assert.equal(containedStrict("C:\\repo", "C:\\repo"), false, "not even the root itself passes there")
  assert.equal(containedStrict("/repo", "C:\\repo\\worktree"), false)
  assert.equal(
    containedStrict("/private/var/tmp/worktree", "C:\\Users\\me\\worktree"),
    false,
    "worktree gc therefore reclaims nothing on Windows instead of deleting worktrees it cannot read",
  )
})

test("realOrResolved prefers the real path and falls back to the resolved one", async () => {
  const dir = scratch("ctrl-path-real-")
  try {
    const link = path.join(dir, "link")
    symlinkSync(dir, link)
    assert.equal(await realOrResolved(link), dir)
    assert.equal(realOrResolvedSync(link), dir)
    const missing = path.join(dir, "ghost", "..", "ghost.png")
    assert.equal(await realOrResolved(missing), path.join(dir, "ghost.png"))
    assert.equal(realOrResolvedSync(missing), path.join(dir, "ghost.png"))
    const relative = path.relative(process.cwd(), path.join(dir, "ghost.png"))
    assert.equal(await realOrResolved(relative), path.join(dir, "ghost.png"), "a relative path is resolved too")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("sameDirectory compares real paths and falls back to the text it was given", () => {
  const dir = scratch("ctrl-path-same-")
  try {
    const other = path.join(dir, "other")
    mkdirSync(other, { recursive: true })
    const link = path.join(dir, "link")
    symlinkSync(other, link)
    assert.equal(sameDirectory(dir, dir), true)
    assert.equal(sameDirectory(link, other), true, "a link and its target are one directory")
    assert.equal(sameDirectory(dir, other), false)
    assert.equal(sameDirectory(dir, link), false)
    const ghost = path.join(dir, "ghost")
    assert.equal(sameDirectory(ghost, ghost), true, "two unresolvable paths fall back to string equality")
    assert.equal(sameDirectory(ghost, path.join(dir, "ghost2")), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
