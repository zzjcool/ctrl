import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusOpenInput } from "../../src/focus/service.ts"
import {
  FOCUS_BRANCH_PREFIX,
  FOCUS_WORKTREE_DIRNAME,
  FOCUS_WORKTREE_MAX_SLOTS,
  FOCUS_WORKTREE_SLOT_PREFIX,
  allocateFocusWorktreeSlot,
  focusBranchName,
  focusWorktreeRoot,
  focusWorktreeSlotPath,
} from "../../src/focus/worktree.ts"
import type { FocusWorktreeAllocation } from "../../src/focus/worktree.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { git } from "../../src/selfedit/git.ts"
import { rmTreeSync } from "../support/scratch.ts"

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(withSupport: boolean): Promise<string> {
  const repo = mkdtempSync(join(tmpdir(), "ctrl-focus-wt-repo-"))
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "focus@example.com"],
    ["config", "user.name", "focus"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    await mustGit(repo, args)
  }
  writeFileSync(join(repo, ".gitignore"), "node_modules\n", "utf8")
  writeFileSync(join(repo, "README.md"), "# scratch\n", "utf8")
  if (withSupport) mkdirSync(join(repo, "node_modules"), { recursive: true })
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

interface Harness {
  service: ReturnType<typeof createFocusActorService>
  db: ReturnType<typeof openMemoryDb>
  home: string
  allocations: FocusWorktreeAllocation[]
  open(input: FocusOpenInput): Promise<ActorFocusRecord>
  close(): void
}

function makeHarness(home: string): Harness {
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const allocations: FocusWorktreeAllocation[] = []
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: home,
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    prepareFocusWorktree: async (request) => {
      const allocation = await allocateFocusWorktreeSlot({
        focusId: request.focusId,
        cwd: request.cwd,
        agentHome: home,
        db,
      })
      allocations.push(allocation)
      return allocation
    },
  })
  return {
    service,
    db,
    home,
    allocations,
    open: async (input) => await service.openFocus(input),
    close: () => {
      db.close()
    },
  }
}

function real(target: string): string {
  return realpathSync(target)
}

test("focus worktree helpers build the fixed slot layout and branch names", () => {
  const home = "/tmp/agent-home"
  assert.equal(FOCUS_WORKTREE_DIRNAME, "focus")
  assert.equal(FOCUS_WORKTREE_SLOT_PREFIX, "slot-")
  assert.equal(FOCUS_BRANCH_PREFIX, "focus/")
  assert.equal(FOCUS_WORKTREE_MAX_SLOTS, 64)
  assert.equal(focusWorktreeRoot(home), join(home, "worktrees", "focus"))
  assert.equal(focusWorktreeSlotPath(home, 3), join(home, "worktrees", "focus", "slot-3"))
  assert.equal(focusBranchName("foc-85e7e7a3-1111-2222"), "focus/85e7e7a3")
  assert.equal(focusBranchName("foc-"), "focus/unknown")
})

test("openFocus allocates slot-1 with a focus branch and links node_modules", async () => {
  const repo = await makeRepo(true)
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-wt-home-"))
  const h = makeHarness(home)
  try {
    const focus = await h.open({ title: "first", goal: "ship first", cwd: repo, stages: ["计划", "实现", "验收"] })
    const saved = await mustGit(repo, ["worktree", "list", "--porcelain"])
    const slot1 = focusWorktreeSlotPath(home, 1)
    assert.equal(focus.cwd, slot1)
    assert.ok(saved.includes(slot1), "the slot is a registered git worktree")
    const allocation = h.allocations[0]
    assert.ok(allocation !== undefined)
    assert.equal(allocation.slot, 1)
    assert.equal(allocation.reused, false)
    assert.equal(allocation.repoRoot, real(repo))
    assert.equal(allocation.branch, focusBranchName(focus.id))
    const branch = (await mustGit(focus.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
    assert.equal(branch, focusBranchName(focus.id))
    assert.ok(branch.startsWith(FOCUS_BRANCH_PREFIX))
    const link = join(focus.cwd, "node_modules")
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.equal(real(link), real(join(repo, "node_modules")))
    const again = await allocateFocusWorktreeSlot({
      focusId: focus.id,
      cwd: focus.cwd,
      agentHome: home,
      db: h.db,
    })
    assert.equal(again.cwd, focus.cwd)
    assert.deepEqual(again.warnings, [])
  } finally {
    h.close()
    rmTreeSync(home)
    rmTreeSync(repo)
  }
})

test("concurrent openFocus calls claim distinct slots slot-1 and slot-2", async () => {
  const repo = await makeRepo(false)
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-wt-home-"))
  const h = makeHarness(home)
  try {
    const [first, second] = await Promise.all([
      h.open({ title: "one", goal: "first task", cwd: repo, stages: ["计划", "实现", "验收"] }),
      h.open({ title: "two", goal: "second task", cwd: repo, stages: ["计划", "实现", "验收"] }),
    ])
    const cwds = [first.cwd, second.cwd].sort()
    assert.deepEqual(cwds, [focusWorktreeSlotPath(home, 1), focusWorktreeSlotPath(home, 2)])
    const slots = h.allocations.map((allocation) => allocation.slot).sort((a, b) => (a ?? 0) - (b ?? 0))
    assert.deepEqual(slots, [1, 2])
    assert.equal(new Set(h.allocations.map((allocation) => allocation.cwd)).size, 2)
    assert.equal(new Set(h.allocations.map((allocation) => allocation.branch)).size, 2)
  } finally {
    h.close()
    rmTreeSync(home)
    rmTreeSync(repo)
  }
})

test("a clean slot is reused with a new branch after the previous focus is settled", async () => {
  const repo = await makeRepo(true)
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-wt-home-"))
  const h = makeHarness(home)
  try {
    const first = await h.open({ title: "one", goal: "first task", cwd: repo, stages: ["计划", "实现", "验收"] })
    const firstBranch = (await mustGit(first.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
    const settled = await h.service.completeFocusByHuman(first.id, "finished")
    assert.equal(settled.ok, true)
    const third = await h.open({ title: "three", goal: "third task", cwd: repo, stages: ["计划", "实现", "验收"] })
    const allocation = h.allocations.at(-1)
    assert.ok(allocation !== undefined)
    assert.equal(third.cwd, focusWorktreeSlotPath(home, 1))
    assert.equal(allocation.slot, 1)
    assert.equal(allocation.reused, true)
    const thirdBranch = (await mustGit(third.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
    assert.equal(thirdBranch, focusBranchName(third.id))
    assert.notEqual(thirdBranch, firstBranch)
    assert.equal(lstatSync(join(third.cwd, "node_modules")).isSymbolicLink(), true)
  } finally {
    h.close()
    rmTreeSync(home)
    rmTreeSync(repo)
  }
})

test("a dirty settled slot is skipped and its uncommitted files stay untouched", async () => {
  const repo = await makeRepo(false)
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-wt-home-"))
  const h = makeHarness(home)
  try {
    const first = await h.open({ title: "one", goal: "first task", cwd: repo, stages: ["计划", "实现", "验收"] })
    const dirty = join(first.cwd, "dirty.txt")
    writeFileSync(dirty, "keep me\n", "utf8")
    const settled = await h.service.completeFocusByHuman(first.id, "finished")
    assert.equal(settled.ok, true)
    const third = await h.open({ title: "three", goal: "third task", cwd: repo, stages: ["计划", "实现", "验收"] })
    const allocation = h.allocations.at(-1)
    assert.ok(allocation !== undefined)
    assert.equal(third.cwd, focusWorktreeSlotPath(home, 2))
    assert.equal(allocation.slot, 2)
    assert.equal(allocation.reused, false)
    assert.equal(readFileSync(dirty, "utf8"), "keep me\n")
    const status = await git(first.cwd, ["status", "--porcelain"])
    assert.match(status.stdout, /dirty\.txt/u)
  } finally {
    h.close()
    rmTreeSync(home)
    rmTreeSync(repo)
  }
})

test("non-git directories run in place without creating a worktree root", async () => {
  const plain = mkdtempSync(join(tmpdir(), "ctrl-focus-wt-plain-"))
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-wt-home-"))
  const db = openMemoryDb(":memory:")
  try {
    const allocation = await allocateFocusWorktreeSlot({
      focusId: "foc-plain",
      cwd: plain,
      agentHome: home,
      db,
    })
    assert.equal(allocation.cwd, plain)
    assert.deepEqual(allocation.warnings, [])
    assert.equal(allocation.slot, undefined)
    assert.equal(existsSync(focusWorktreeRoot(home)), false)
    assert.equal(existsSync(join(home, "worktrees")), false)
  } finally {
    db.close()
    rmTreeSync(home)
    rmTreeSync(plain)
  }
})
