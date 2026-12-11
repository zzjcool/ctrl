import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { getProposal } from "../../src/memory/proposals.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { ProposalReviewer, ReviewReworker, SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git, gitBranch } from "../../src/selfedit/git.ts"
import {
  MAX_REVIEW_DIFF_CHARS,
  buildReviewerPrompt,
  createProposalReviewer,
  parseReviewVerdict,
  reviewerTextFromLog,
} from "../../src/selfedit/reviewer.ts"
import { REVIEWER_SYSTEM_PROMPT } from "../../src/jobs/roles.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) await rmTree(dir)
})

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const PASS_TEXT = JSON.stringify({ verdict: "PASS", summary: "the diff is clean", blockers: [] })

test("a PASS verdict is accepted with or without prose and code fences", () => {
  assert.deepEqual(parseReviewVerdict(PASS_TEXT), {
    ok: true,
    verdict: "PASS",
    blockers: [],
    summary: "the diff is clean",
  })
  const fenced = ["Looks fine.", "```json", PASS_TEXT, "```", "Done."].join("\n")
  assert.equal(parseReviewVerdict(fenced).ok, true)
  assert.equal(parseReviewVerdict(fenced).verdict, "PASS")
  const embedded = `reviewing {not json at all} then ${PASS_TEXT}`
  assert.equal(parseReviewVerdict(embedded).ok, true)
})

test("REQUEST_CHANGES and every blocker fail closed", () => {
  const refused = parseReviewVerdict(
    JSON.stringify({
      verdict: "REQUEST_CHANGES",
      summary: "the tests were weakened",
      blockers: [{ severity: "P0", file: "tests/unit/jobs.test.ts", reason: "an assertion was deleted" }],
    }),
  )
  assert.equal(refused.ok, false)
  assert.equal(refused.verdict, "REQUEST_CHANGES")
  assert.equal(refused.blockers?.length, 1)
  assert.match(refused.reason ?? "", /P0 tests\/unit\/jobs\.test\.ts/u)
  assert.match(refused.reason ?? "", /an assertion was deleted/u)

  const withoutBlockers = parseReviewVerdict(JSON.stringify({ verdict: "REQUEST_CHANGES", summary: "redo it" }))
  assert.equal(withoutBlockers.ok, false)
  assert.equal(withoutBlockers.reason, "redo it")

  const passWithBlockers = parseReviewVerdict(
    JSON.stringify({
      verdict: "PASS",
      summary: "sure",
      blockers: [{ severity: "P1", file: "src/jobs/roles.ts", reason: "races with the queue" }],
    }),
  )
  assert.equal(passWithBlockers.ok, false, "a blocker always wins over a PASS")
  assert.equal(passWithBlockers.verdict, "REQUEST_CHANGES")
})

test("malformed or missing verdicts fail closed with a diagnosable reason", () => {
  assert.equal(parseReviewVerdict("").ok, false)
  assert.match(parseReviewVerdict("").reason ?? "", /no output/u)
  assert.equal(parseReviewVerdict("I think it is fine, ship it").ok, false)
  assert.match(parseReviewVerdict("plain prose").reason ?? "", /structured verdict/u)
  assert.equal(parseReviewVerdict('{"verdict":"PASS",').ok, false)
  const invalid = parseReviewVerdict('{"verdict":"MAYBE","summary":"hm"}')
  assert.equal(invalid.ok, false)
  assert.match(invalid.reason ?? "", /malformed reviewer verdict/u)
  const badSeverity = parseReviewVerdict(
    JSON.stringify({ verdict: "REQUEST_CHANGES", blockers: [{ severity: "P2", file: "a.ts", reason: "x" }] }),
  )
  assert.equal(badSeverity.ok, false)
  assert.match(badSeverity.reason ?? "", /P0 or P1/u)
  const badBlockers = parseReviewVerdict(JSON.stringify({ verdict: "PASS", blockers: "none" }))
  assert.equal(badBlockers.ok, false)
})

test("the reviewer prompt carries the proposal, the files and a bounded diff", () => {
  const diff = `${"x".repeat(MAX_REVIEW_DIFF_CHARS * 2)}`
  const prompt = buildReviewerPrompt({
    proposal: { id: "20261130-120000", branch: "self/20261130-120000", base: "main", tier: 1 },
    diffstat: " src/jobs/tools.ts | 4 ++--",
    diff,
    files: ["src/jobs/tools.ts", "tests/unit/x.test.ts"],
  })
  assert.match(prompt, /20261130-120000/u)
  assert.match(prompt, /self\/20261130-120000/u)
  assert.match(prompt, /tier 1/u)
  assert.match(prompt, /src\/jobs\/tools\.ts/u)
  assert.match(prompt, /tests\/unit\/x\.test\.ts/u)
  assert.ok(prompt.length < MAX_REVIEW_DIFF_CHARS + 4_000, "the diff stays bounded")
  assert.ok(!prompt.includes("x".repeat(MAX_REVIEW_DIFF_CHARS + 10)), "the diff is clipped")
  assert.match(prompt, /删弱|放宽/u)
  assert.match(prompt, /import 循环/u)
  assert.match(prompt, /竞态/u)
  assert.deepEqual(parseReviewVerdict(REVIEWER_SYSTEM_PROMPT), {
    ok: false,
    reason: "the reviewer did not return a structured verdict",
  })
})

test("assistant text is recovered from a json event log", () => {
  const raw = [
    '{"type":"turn_start"}',
    '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"first"}]}}',
    '{"type":"tool_call","toolName":"read"}',
    '{"type":"message_end","message":{"role":"assistant","content":' +
      JSON.stringify([{ type: "text", text: PASS_TEXT }]) +
      "}}",
    '{"type":"turn_end"}',
  ].join("\n")
  const text = reviewerTextFromLog(raw)
  assert.match(text, /first/u)
  assert.equal(parseReviewVerdict(text).ok, true)
  assert.equal(reviewerTextFromLog("not json at all").trim(), "not json at all")
})

test("the dispatcher fails closed when the reviewer cannot run or answers garbage", async () => {
  const cwd = await scratch("ctrl-review-cwd-")

  const noStart = createProposalReviewer({
    cwd,
    dispatch: () => ({ ok: false, output: "pi binary not found" }),
    awaitJob: async () => ({ ok: true, output: PASS_TEXT }),
  })
  const failed = await noStart({ proposal: { id: "p1", branch: "self/p1", base: "main" } })
  assert.equal(failed.ok, false)
  assert.match(failed.reason ?? "", /did not start/u)

  const noId = createProposalReviewer({
    cwd,
    dispatch: () => ({ ok: true, output: "queued" }),
    awaitJob: async () => ({ ok: true, output: PASS_TEXT }),
  })
  assert.equal((await noId({ proposal: { id: "p2", branch: "self/p2" } })).ok, false)

  const timeout = createProposalReviewer({
    cwd,
    dispatch: () => ({ ok: true, output: "started", id: "20261130T120000Z-rev001" }),
    awaitJob: async () => ({ ok: false, output: "", reason: "the reviewer job hit its 180s timeout" }),
  })
  const timedOut = await timeout({ proposal: { id: "p3", branch: "self/p3" } })
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.reason ?? "", /180s timeout/u)

  const garbage = createProposalReviewer({
    cwd,
    dispatch: () => ({ ok: true, output: "started", id: "20261130T120000Z-rev002" }),
    awaitJob: async () => ({ ok: true, output: "LGTM, trust me" }),
  })
  const unparsed = await garbage({ proposal: { id: "p4", branch: "self/p4" } })
  assert.equal(unparsed.ok, false)
  assert.match(unparsed.reason ?? "", /structured verdict/u)

  let seen: { prompt: string; cwd: string; role: string } | undefined
  const approved = createProposalReviewer({
    cwd,
    dispatch: (input) => {
      seen = input
      return { ok: true, output: "started", id: "20261130T120000Z-rev003" }
    },
    awaitJob: async () => ({ ok: true, output: PASS_TEXT }),
  })
  const ok = await approved({ proposal: { id: "p5", branch: "self/p5", base: "main", tier: 1 } })
  assert.equal(ok.ok, true)
  assert.equal(seen?.role, "reviewer")
  assert.equal(seen?.cwd, cwd)
  assert.match(seen?.prompt ?? "", /独立 reviewer/u)
})

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-review-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "reviewer@example.com"])
  await mustGit(repo, ["config", "user.name", "reviewer"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  for (const dir of ["src/web/public", "src/jobs", "tests/unit"]) {
    await mkdir(path.join(repo, dir), { recursive: true })
  }
  await writeFile(path.join(repo, "README.md"), "# review\n", "utf8")
  await writeFile(path.join(repo, "src", "web", "public", "app.js"), "export const style = 1\n", "utf8")
  await writeFile(path.join(repo, "src", "jobs", "tools.ts"), "export const tools = 1\n", "utf8")
  await writeFile(path.join(repo, "tests", "unit", "x.test.ts"), "export const x = 1\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-review-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function fakeRunner(): SelfEditRunner {
  return {
    delegate: () => ({ ok: true, output: "started", id: "20261130T120000Z-job001" }),
  }
}

interface Rig {
  gate: SelfEditGate
  repo: string
  db: DatabaseSync
  warnings: string[]
}

async function makeRig(opts: {
  reviewer?: ProposalReviewer
  reviewerFor?: (repo: string) => ProposalReviewer
  maxReviewReworkRounds?: number
  rework?: ReviewReworker
}): Promise<Rig> {
  const repo = await makeRepo()
  const db = await makeDb()
  const root = await scratch("ctrl-review-root-")
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  await writeFile(path.join(root, "config.json"), JSON.stringify({ autoApply: true }), "utf8")
  const warnings: string[] = []
  const reviewer = opts.reviewerFor === undefined ? opts.reviewer : opts.reviewerFor(repo)
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    agentHome: home,
    verifyCommands: ["true", "true", "true", "true"],
    worktree: false,
    now: () => new Date("2026-11-30T12:00:00Z"),
    restart: () => {},
    warn: (message) => warnings.push(message),
    experience: async () => ({ ok: true }),
    ...(reviewer === undefined ? {} : { reviewer }),
    ...(opts.maxReviewReworkRounds === undefined
      ? {}
      : { maxReviewReworkRounds: opts.maxReviewReworkRounds }),
    ...(opts.rework === undefined ? {} : { rework: opts.rework }),
  })
  return { gate, repo, db, warnings }
}

function blockers() {
  return [
    { severity: "P0" as const, file: "tests/unit/x.test.ts", reason: "an assertion was deleted" },
    { severity: "P1" as const, file: "src/jobs/tools.ts", reason: "the guard is bypassed" },
  ]
}

test("a tier 1 proposal merges when the fresh-context reviewer answers PASS", async () => {
  const rig = await makeRig({
    reviewerFor: (repo) =>
      createProposalReviewer({
        cwd: repo,
        dispatch: () => ({ ok: true, output: "started", id: "20261130T120000Z-rev010" }),
        awaitJob: async () => ({ ok: true, output: PASS_TEXT }),
      }),
  })
  const started = await rig.gate.start("retune the job tools")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "export const tools = 2\n", "utf8")
  const applied = await rig.gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(applied !== undefined)
  assert.equal(applied.status, "applied")
  assert.equal(applied.reason, "auto_applied")
  assert.equal(
    (await readFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "utf8")).trim(),
    "export const tools = 2",
  )
})

test("a refused tier 1 proposal stays open and records the structured blockers", async () => {
  const rig = await makeRig({
    reviewer: async () => ({ ok: false, reason: "the assertions were weakened", blockers: blockers() }),
  })
  const started = await rig.gate.start("retune the job tools")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "export const tools = 3\n", "utf8")
  const proposal = await rig.gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(proposal.status, "open")
  assert.equal(proposal.mergedCommit, undefined)
  assert.match(rig.warnings.join("\n"), /tier 1 reviewer refused: the assertions were weakened/u)
  const stored = getProposal(rig.db, proposal.id)
  assert.equal(stored?.status, "open")
  assert.match(stored?.error ?? "", /tier 1 reviewer refused/u)
  assert.match(stored?.error ?? "", /"severity":"P0"/u)
  assert.match(stored?.error ?? "", /an assertion was deleted/u)
  assert.equal(await gitBranch(rig.repo), "main")
})

test("bounded rework stops at the configured cap instead of looping forever", async () => {
  let reviews = 0
  let reworks = 0
  const rig = await makeRig({
    reviewer: async () => {
      reviews += 1
      return { ok: false, reason: "still wrong", blockers: blockers() }
    },
    maxReviewReworkRounds: 1,
    rework: async (input) => {
      reworks += 1
      assert.equal(input.round, 1)
      assert.equal(input.blockers.length, 2)
      return { ok: true }
    },
  })
  const started = await rig.gate.start("retune the job tools")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "export const tools = 4\n", "utf8")
  const proposal = await rig.gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(reviews, 2, "one review before the rework and one after")
  assert.equal(reworks, 1, "the cap allows exactly one rework round")
  assert.equal(proposal.status, "open")
  assert.match(getProposal(rig.db, proposal.id)?.error ?? "", /rework rounds: 1\/1/u)
  assert.match(rig.warnings.join("\n"), /rework round 1\/1/u)
})

test("the rework cap is clamped to at most two rounds", async () => {
  let reviews = 0
  const rig = await makeRig({
    reviewer: async () => {
      reviews += 1
      return { ok: false, reason: "still wrong", blockers: blockers() }
    },
    maxReviewReworkRounds: 9,
    rework: async () => ({ ok: true }),
  })
  const started = await rig.gate.start("retune the job tools")
  assert.equal(started.ok, true, started.output)
  await writeFile(path.join(rig.repo, "src", "jobs", "tools.ts"), "export const tools = 5\n", "utf8")
  const proposal = await rig.gate.handleExit({ id: started.jobId ?? "", code: 0 })
  assert.ok(proposal !== undefined)
  assert.equal(reviews, 3, "two rework rounds, three reviews")
  assert.match(getProposal(rig.db, proposal.id)?.error ?? "", /rework rounds: 2\/2/u)
})
