import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const constants = sliceFrom("const PROPOSAL_REASONS = [", "try {\n  if (\"scrollRestoration\" in history)")
const normalize = sliceFrom("function normalizeProposalReason(value) {", "function proposalReasonText")
const label = sliceFrom("function proposalReasonText(reason) {", "function proposalStateText")

const api = new Function(
  `${constants}\n${normalize}\n${label}\nreturn { normalizeProposalReason, proposalReasonText, PROPOSAL_REASONS, PROPOSAL_REASON_TEXT, PROPOSAL_MANUAL_NEXT }`,
)() as {
  normalizeProposalReason: (value: unknown) => string
  proposalReasonText: (reason: string) => string
  PROPOSAL_REASONS: string[]
  PROPOSAL_REASON_TEXT: Record<string, string>
  PROPOSAL_MANUAL_NEXT: string
}

test("every reason code has a console label", () => {
  assert.deepEqual(api.PROPOSAL_REASONS, [
    "green",
    "verification_failed",
    "no_changes",
    "timeout",
    "worker_failed",
    "settle_refused",
    "post_boot_failed",
    "experience_failed",
    "pre_merge_experience_failed",
    "post_boot_experience_failed",
    "timeout_green",
    "auto_applied",
    "manual",
    "manual_merged",
  ])
  assert.equal(api.proposalReasonText("green"), "全绿")
  assert.equal(api.proposalReasonText("verification_failed"), "验证失败")
  assert.equal(api.proposalReasonText("no_changes"), "空 diff")
  assert.equal(api.proposalReasonText("timeout"), "超时")
  assert.equal(api.proposalReasonText("worker_failed"), "worker 失败")
  assert.equal(api.proposalReasonText("post_boot_failed"), "启动自检失败")
  assert.equal(api.proposalReasonText("experience_failed"), "体验自检失败")
  assert.equal(api.proposalReasonText("pre_merge_experience_failed"), "合入前体验自检失败，尚未合入")
  assert.equal(api.proposalReasonText("post_boot_experience_failed"), "启动自检体验失败，已回滚")
  assert.equal(api.proposalReasonText("timeout_green"), "超时但全绿")
  assert.equal(api.proposalReasonText("auto_applied"), "自动合入")
  assert.equal(api.proposalReasonText("manual"), "需在仓库外合并")
  assert.equal(api.proposalReasonText("manual_merged"), "手工合入")
  assert.equal(new Set(Object.values(api.PROPOSAL_REASON_TEXT)).size, 14)
})

test("the settle refusal badge names the worktree and asks for a human", () => {
  const text = api.proposalReasonText("settle_refused")
  assert.match(text, /worktree/, "the badge has to name the worktree the gate could not find")
  assert.match(text, /人工/, "the badge has to say that a human takes over")
  assert.notEqual(text, api.proposalReasonText("worker_failed"), "a refused settle must not read like a worker failure")
})

test("an unknown or missing reason normalizes to null instead of a label", () => {
  for (const value of ["greem", "GREENISH", "ok", "", "  ", null, undefined, 0, 42, {}, [], true]) {
    assert.equal(api.normalizeProposalReason(value), "", `expected no reason for ${JSON.stringify(value)}`)
  }
  assert.equal(api.normalizeProposalReason(" GREEN "), "green")
  assert.equal(api.normalizeProposalReason("Timeout"), "timeout")
  assert.equal(api.normalizeProposalReason("worker_failed"), "worker_failed")
  assert.equal(api.normalizeProposalReason("settle_refused"), "settle_refused")
  assert.equal(api.normalizeProposalReason("manual"), "manual")
  assert.equal(api.proposalReasonText(api.normalizeProposalReason("nonsense")), "")
})

test("a missing reason renders no badge and leaves no empty placeholder", () => {
  const card = sliceFrom("function proposalItemEl(proposal) {", "function renderProposals")
  assert.match(
    card,
    /if \(proposal\.reason\) \{\n {4}const reason = el\("span", "proposal-reason", proposalReasonText\(proposal\.reason\)\)\n {4}reason\.dataset\.reason = proposal\.reason\n {4}head\.appendChild\(reason\)\n {2}\}/,
    "the reason badge must only exist when the reason is known",
  )
  assert.match(card, /head\.appendChild\(el\("span", "proposal-task", shortProposalTask\(proposal\.task\)\)\)/)
  assert.ok(!card.includes('proposal-reason", ""'), "no empty badge text")
})

test("the console stylesheet colors every reason code", () => {
  for (const reason of api.PROPOSAL_REASONS) {
    assert.match(css, new RegExp(`\\.proposal-reason\\[data-reason="${reason}"\\]`), `styles.css has no ${reason} badge`)
  }
})

function cssRule(selector: string): string {
  const start = css.indexOf(selector)
  assert.ok(start >= 0, `styles.css is missing ${selector}`)
  const open = css.indexOf("{", start)
  const close = css.indexOf("}", open)
  assert.ok(open > start && close > open, `styles.css has no block for ${selector}`)
  return css.slice(open + 1, close)
}

test("the manual reason tells the user to merge, not to apply", () => {
  const text = api.PROPOSAL_REASON_TEXT.manual
  assert.match(text, /合并/, "the manual label must spell out that a merge happens")
  assert.match(text, /仓库外/, "the manual label must say the merge happens outside the repo")
  assert.ok(!text.includes("合入"), "the label must not promise 合入 — applying is what cannot work")
  assert.notEqual(text, api.PROPOSAL_REASON_TEXT.green)
})

test("the manual reason never reads like a proposal status", () => {
  for (const status of ["open", "applied", "discarded"]) {
    assert.notEqual(api.proposalReasonText("manual"), status, `the manual badge must not reuse the ${status} word`)
  }
})

test("the manual badge is filled, and no other reason badge is", () => {
  const manual = cssRule('.proposal-reason[data-reason="manual"]')
  assert.match(manual, /background:\s*var\(--warn\)/, "manual must be a filled pill, like no other reason badge")
  assert.match(manual, /color:\s*var\(--bg\)/, "the filled pill needs an explicit foreground")
  assert.doesNotMatch(manual, /var\(--accent\)/, "accent belongs to the open badge — manual must not reuse it")
  assert.doesNotMatch(manual, /border-style:\s*(dashed|dotted)/, "dashed borders already mean worker/experience failures")
  const filled = api.PROPOSAL_REASONS.filter((reason) =>
    /background:\s*var\(--warn\)/.test(cssRule(`.proposal-reason[data-reason="${reason}"]`)),
  )
  assert.deepEqual(filled, ["manual"], "the solid fill has to stay unique to manual")
})

test("the drawer grows a next-step row only when the reason is manual", () => {
  const metaBlock = sliceFrom('const meta = el("div", "proposal-meta")', "els.proposalBody.appendChild(meta)")
  const rowsFor = new Function(
    "proposal",
    `${constants}\n${label}\nconst rows = []\nconst el = () => ({ appendChild: (row) => rows.push(row) })\nconst proposalMetaRow = (key, value) => ({ key, value })\nconst absoluteTime = () => "2026-01-01T00:00:00Z"\nconst proposalManualNext = PROPOSAL_MANUAL_NEXT\n${metaBlock}\nreturn rows`,
  ) as (proposal: Record<string, unknown>) => { key: string; value: string }[]

  const manual = rowsFor({ branch: "self/x", base: "main", createdAt: 1, reason: "manual" })
  assert.deepEqual(
    manual.map((row) => row.key),
    ["branch", "base", "created", "reason", "next"],
    "a manual proposal must carry a next-step row",
  )
  const next = manual[4]
  assert.match(next.value, /合并/)
  assert.match(next.value, /仓库外/)
  assert.match(next.value, /不会合入/, "the row must warn that applying does not merge")

  const green = rowsFor({ branch: "self/x", base: "main", createdAt: 1, reason: "green", endedAt: 2, summary: "ok" })
  assert.deepEqual(
    green.map((row) => row.key),
    ["branch", "base", "created", "reason", "ended", "summary"],
    "every other reason keeps the old meta rows",
  )

  const handMerged = rowsFor({ branch: "self/x", base: "main", createdAt: 1, reason: "manual_merged", endedAt: 2 })
  assert.deepEqual(
    handMerged.map((row) => row.key),
    ["branch", "base", "created", "reason", "ended"],
    "a hand merge that already happened must not ask for another merge",
  )
})

test("a hand merge reads as a settled reason, never as a blocked one", () => {
  assert.equal(api.proposalReasonText("manual_merged"), "手工合入")
  assert.equal(api.normalizeProposalReason(" Manual_Merged "), "manual_merged")
  assert.notEqual(api.PROPOSAL_REASON_TEXT.manual_merged, api.PROPOSAL_REASON_TEXT.manual)
  const rule = cssRule('.proposal-reason[data-reason="manual_merged"]')
  assert.doesNotMatch(rule, /var\(--fail/, "a hand merge is not a failure state")
  assert.doesNotMatch(rule, /border-style:\s*(dashed|dotted)/, "a hand merge is settled, not an odd route in flight")
  assert.doesNotMatch(rule, /background:/, "the fill stays unique to the manual badge")
})

test("a proposal title says what the proposal does instead of trailing off at 60 characters", () => {
  const constantsText = readFileSync(path.join(repoRoot, "src/web/public/constants.js"), "utf8")
  const limit = Number(/const PROPOSAL_TASK_CHARS = (\d+)/.exec(constantsText)?.[1])
  assert.ok(limit >= 160 && limit <= 200, `the card shows ${limit} characters of the task, so the title lands in the readable band`)
  const utils = readFileSync(path.join(repoRoot, "src/web/public/web-utils.js"), "utf8")
  const oneLiner = /function oneLine\(text\) \{[\s\S]*?\n\}/.exec(utils)?.[0]
  assert.ok(oneLiner !== undefined, "web-utils.js still hands the card its one-line helper")
  const shortProposalTask = new Function(
    `${oneLiner}\nconst PROPOSAL_TASK_CHARS = ${limit}\n${sliceFrom("function shortProposalTask(text) {", "function proposalItemEl(proposal) {")}\nreturn shortProposalTask`,
  )() as (text: string) => string

  const brief = "修 composer 在 has-work 状态下被挤成 280px 小条的 bug。"
  assert.equal(shortProposalTask(brief), brief, "a task that fits is printed whole, with no ellipsis")
  const exactly = "标".repeat(limit)
  assert.equal(shortProposalTask(exactly), exactly, `a title of exactly ${limit} characters is not cut`)
  const clipped = shortProposalTask(`${exactly}尾巴`)
  assert.equal(clipped, `${exactly}…`, "a longer title keeps its opening characters and says it was cut")
  assert.equal(clipped.length, limit + 1, "one ellipsis is the only character the card adds")
  assert.ok(clipped.length > 60, "a proposal card must not settle for the 60-character stub that could not say what the task was")
  assert.equal(shortProposalTask("  "), "（没写任务）", "an empty task still has a word of its own")
})

test("a manual change cannot be applied while the rest still can", () => {
  const canApply = new Function(
    "proposal",
    "proposalTestsAllOk",
    `${sliceFrom("function proposalCanApply(proposal) {", "function proposalApplyTitle")}\nreturn proposalCanApply(proposal)`,
  ) as (proposal: Record<string, unknown> | null, green: () => boolean) => boolean
  const titleOf = new Function(
    "proposal",
    "proposalTestsAllOk",
    `${sliceFrom("function proposalApplyTitle(proposal) {", "function proposalMetaRow")}\nreturn proposalApplyTitle(proposal)`,
  ) as (proposal: Record<string, unknown> | null, green: () => boolean) => string

  assert.equal(canApply({ status: "open", reason: "manual" }, () => true), false)
  assert.equal(canApply({ status: "open", reason: "green" }, () => true), true)
  assert.equal(canApply({ status: "open", reason: "auto_applied" }, () => true), true)
  assert.equal(canApply({ status: "applied", reason: "green" }, () => true), false)

  const manualTitle = titleOf({ status: "open", reason: "manual" }, () => true)
  assert.match(manualTitle, /仓库外/)
  assert.match(manualTitle, /合并/)
  assert.match(titleOf({ status: "open", reason: "green" }, () => true), /^合并这条分支并重启服务$/)

  const foot = sliceFrom("function syncProposalFoot() {", "function renderProposalDrawer()")
  assert.match(
    foot,
    /const canDiscard = Boolean\(proposal\) && proposal\.status === "open" && !busy && !restarting/,
    "discard must stay available on a manual proposal",
  )
})
