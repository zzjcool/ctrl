import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { NO_DEPLOY_CHECK, NO_DEPLOY_PROOF, type FocusCheck } from "../../src/kernel/focus/checks.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FocusError, completeFocus, getFocus, settleDispatchTicket, writeFocus } from "../../src/memory/focus.ts"
import { runFocusCheck, verifyFocusReview } from "../../src/server/focus-verify.ts"
import { settleFocusDoneReport } from "../../src/server/focus-outcome.ts"
import { rmTreeSync } from "../support/scratch.ts"

const STAMP_SCRIPT = fileURLToPath(new URL("../../scripts/build-stamp.mjs", import.meta.url))

const DEPLOY: FocusCheck = { kind: "deploy", url: "http://127.0.0.1:7333/app.js", expect: "timeline" }

function refusal(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

function working(db: ReturnType<typeof openMemoryDb>, checks: FocusCheck[]) {
  const created = writeFocus(db, { text: "要上线的一条", title: "要上线的一条", checks })
  return writeFocus(db, { id: created.item.id, state: "doing", evidence: ["开工"] })
}

test("a checked item cannot land done without a deploy check in its accept", () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = working(db, [{ kind: "command", run: "npm test" }])
    const error = refusal(() => writeFocus(db, { id: item.item.id, state: "done", evidence: ["测试全绿"] }))
    assert.ok(error instanceof FocusError, `expected a FocusError, got ${String(error)}`)
    assert.equal(error.code, "missing-field")
    assert.equal(error.field, "checks")
    assert.match(error.message, new RegExp(NO_DEPLOY_CHECK, "u"))
    assert.equal(getFocus(db, item.item.id)?.state, "doing", "the refused landing leaves the row where it was")
  } finally {
    db.close()
  }
})

test("a checked item with a deploy check but no deploy proof stays out of done", () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = working(db, [DEPLOY])
    const error = refusal(() => writeFocus(db, { id: item.item.id, state: "done", evidence: ["命令都过了"] }))
    assert.ok(error instanceof FocusError, String(error))
    assert.match(error.message, new RegExp(NO_DEPLOY_PROOF, "u"))
    assert.equal(getFocus(db, item.item.id)?.state, "doing")
  } finally {
    db.close()
  }
})

test("the same item lands done once the deploy proof is written", () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = working(db, [DEPLOY])
    const landed = writeFocus(db, {
      id: item.item.id,
      state: "done",
      evidence: ["deploy:http://127.0.0.1:7333/app.js ok HTTP 200 命中"],
    })
    assert.equal(landed.item.state, "done", "a deploy: line is the online self-proof")
    assert.equal(getFocus(db, item.item.id)?.why, undefined)
  } finally {
    db.close()
  }
})

test("the panel close cannot bypass the deploy proof on a checked item", () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = working(db, [{ kind: "command", run: "npm test" }])
    const error = refusal(() => completeFocus(db, item.item.id))
    assert.ok(error instanceof FocusError, String(error))
    assert.match(error.message, new RegExp(NO_DEPLOY_CHECK, "u"))
    assert.equal(getFocus(db, item.item.id)?.state, "doing")
  } finally {
    db.close()
  }
})

test("a legacy item with no checks still lands done exactly as before", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = writeFocus(db, { text: "老的一项", title: "老的一项", accept: "人说完了就是完了" })
    writeFocus(db, { id: created.item.id, state: "doing", evidence: ["开工"] })
    const landed = writeFocus(db, { id: created.item.id, state: "done", evidence: ["人确认了"] })
    assert.equal(landed.item.state, "done", "prose acceptance keeps the old rule")
    assert.equal(landed.item.checks, undefined)
  } finally {
    db.close()
  }
})

test("the deploy check reads the dist build stamp and names the commit it found", async () => {
  const home = mkdtempSync(join(tmpdir(), "focus-stamp-"))
  try {
    mkdirSync(join(home, "dist"), { recursive: true })
    writeFileSync(join(home, "dist", "build-stamp.json"), JSON.stringify({ sha: "abc1234def5678" }), "utf8")
    const matching = await runFocusCheck({ kind: "deploy", sha: "abc1234", path: "dist" }, { cwd: home })
    assert.equal(matching.met, true, matching.detail)
    assert.match(matching.detail, /dist stamp abc1234def56 就是 abc1234/u)
    const other = await runFocusCheck({ kind: "deploy", sha: "9999999", path: "dist" }, { cwd: home })
    assert.equal(other.met, false, "a stamp for another commit is not the proof")
    assert.match(other.detail, /不是 9999999/u)
  } finally {
    rmTreeSync(home)
  }
})

test("the build stamps dist with the commit it was built from", () => {
  const home = mkdtempSync(join(tmpdir(), "focus-stamp-build-"))
  try {
    const git = (args: string[]): string =>
      execFileSync("git", args, { cwd: home, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim()
    execFileSync("git", ["init", "-q"], { cwd: home })
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init"], {
      cwd: home,
    })
    const sha = git(["rev-parse", "HEAD"])
    const ran = spawnSync(process.execPath, [STAMP_SCRIPT], { cwd: home, encoding: "utf8" })
    assert.equal(ran.status, 0, ran.stderr)
    const stamp = JSON.parse(readFileSync(join(home, "dist", "build-stamp.json"), "utf8")) as { sha?: string }
    assert.equal(stamp.sha, sha, "the stamp names the commit the build came from")
    const proof = spawnSync(process.execPath, [STAMP_SCRIPT], { cwd: home, encoding: "utf8" })
    assert.equal(proof.status, 0, "stamping a second time is fine")
  } finally {
    rmTreeSync(home)
  }
})

test("npm run build stamps the dist it produces", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    scripts?: Record<string, string>
  }
  assert.match(String(pkg.scripts?.postbuild), /scripts\/build-stamp\.mjs/u, "postbuild writes the stamp after the copy")
})

test("a worker done report without the deploy proof parks the item for the verifier", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = working(db, [DEPLOY])
    const settled = settleFocusDoneReport(db, {
      item: getFocus(db, item.item.id) as NonNullable<ReturnType<typeof getFocus>>,
      target: { focusId: item.item.id, jobId: "20261213T000000Z-ab12cd" },
      detail: "done",
      evidence: ["测试全绿"],
      now: new Date(),
    })
    assert.equal(settled.state, "review", "no online self-proof means the verifier decides, not the worker")
    assert.match(String(settled.why), /收到 done：accept 的 1 条检查/u)
    assert.deepEqual(settled.evidence, ["开工", "测试全绿"], "the worker evidence is kept")
    const verified = await verifyFocusReview(db, getFocus(db, item.item.id) as NonNullable<ReturnType<typeof getFocus>>, {
      cwd: tmpdir(),
      fetchImpl: async () => new Response("nothing", { status: 200 }),
    })
    assert.equal(verified.state, "blocked", "a 200 without the new content is not a proof")
    assert.match(String(getFocus(db, item.item.id)?.why), /验收未通过：.*HTTP 200 没命中/u)
  } finally {
    db.close()
  }
})

test("a declared-done ticket waits in review instead of throwing through the sweep", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const item = working(db, [DEPLOY])
    const settled = settleDispatchTicket(db, {
      focusId: item.item.id,
      jobId: "20261213T000000Z-ab12cd",
      state: "exited",
      code: 0,
      hasOutput: true,
      declaredOutcome: true,
    })
    assert.equal(settled?.state, "review", "the ticket path leaves the checked done to the verifier")
    assert.match(String(settled?.why), /收到 done：accept 的 1 条检查/u)
    assert.equal(getFocus(db, item.item.id)?.state, "review", "the item does not stay stuck in doing")
    const verified = await verifyFocusReview(db, getFocus(db, item.item.id) as NonNullable<ReturnType<typeof getFocus>>, {
      cwd: tmpdir(),
      fetchImpl: async () => new Response("nothing", { status: 200 }),
    })
    assert.equal(verified.state, "blocked", "the ticket path enforces the same deploy check")
    assert.match(String(getFocus(db, item.item.id)?.why), /验收未通过：.*HTTP 200 没命中/u)
  } finally {
    db.close()
  }
})
