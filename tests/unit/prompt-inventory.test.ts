import assert from "node:assert/strict"
import { test } from "node:test"
import { FOCUS_STAGE_MAX_NAME_HARD, FOCUS_STAGE_MAX_NAME_LENGTH, FOCUS_STAGE_MAX_STAGES, FOCUS_STAGE_MAX_STAGES_HARD, FOCUS_STAGE_MIN_STAGES } from "../../src/focus/stage.ts"
import { MAX_FOCUS_CHECKS_HARD, MAX_FOCUS_CHECK_TEXT_HARD } from "../../src/kernel/focus/checks.ts"
import { MAX_FOCUS_TITLE, MAX_FOCUS_TITLE_HARD } from "../../src/kernel/focus/state.ts"
import { createAskTool } from "../../src/memory/ask.ts"
import {
  TOOL_INVENTORY_LEAD,
  agentSystemPrompt,
  renderToolInventory,
  toolCatalogueForPrompt,
  toolNamesForPrompt,
} from "../../src/server/routes.ts"
import { TOOL_SUMMARY_MAX_CHARS, requireToolSummary } from "../../src/tools/summary.ts"
import { createCodemodeTool } from "../../src/tools/codemode.ts"

const ABSENCE = /\b(do not (?:edit|run|read|access|see|execute)|cannot (?:edit|run|read|access|see|execute)|(?:has|have) no|lack(?:s)?)\b/iu

test("the persona states the tool surface as an inventory", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  const inventory = renderToolInventory()
  assert.ok(prompt.includes(inventory), "the persona prints the registry in its own order")
  assert.equal(prompt.split(inventory).length - 1, 1, "the inventory is stated once")
  assert.ok(inventory.startsWith(`${TOOL_INVENTORY_LEAD}\n- `), inventory.slice(0, 120))
  for (const tool of toolNamesForPrompt()) {
    assert.ok(prompt.includes(tool), `${tool} is named in the persona`)
  }
})

test("every tool in the registry is named in the persona, with the moment to reach for it", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  const catalogue = toolCatalogueForPrompt()
  assert.ok(catalogue.length > 0, "the registry is not empty")
  assert.equal(new Set(catalogue.map((tool) => tool.name)).size, catalogue.length, "the inventory names each tool once")
  for (const tool of catalogue) {
    assert.ok(prompt.includes(`- ${tool.name} — ${tool.summary}`), `${tool.name} is registered but the persona leaves its use unsaid`)
  }
})

test("a summary is one line that says when to reach for the tool, not what it is called", () => {
  for (const tool of toolCatalogueForPrompt()) {
    assert.ok(tool.summary.length > 0, `${tool.name} has a summary`)
    assert.equal(tool.summary.includes("\n"), false, `${tool.name}'s summary is one line`)
    assert.ok(
      tool.summary.length <= TOOL_SUMMARY_MAX_CHARS,
      `${tool.name}'s summary is ${tool.summary.length} chars, over the ${TOOL_SUMMARY_MAX_CHARS} budget`,
    )
    assert.notEqual(tool.summary.trim(), tool.name, `${tool.name}'s summary restates the name`)
  }
})

test("the persona routes the work through the v8 focus actor control plane instead of doing it in the turn", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.match(prompt, /focus_open/u, "work is opened as a persistent Focus Agent through focus_open")
  assert.match(prompt, /focus_message/u, "more requirements are routed through focus_message")
  assert.match(prompt, /mode="redirect"/u, "redirect overturns the direction of a running Focus Agent")
  assert.match(prompt, /focus_inspect/u, "progress is read through focus_inspect")
  assert.match(prompt, /focus_drop/u, "work is abandoned through focus_drop")
  assert.match(prompt, /focus_update/u, "a focus is revised in place through focus_update")
  assert.match(prompt, /stages/u, "a new focus binds stages when opened")
  assert.match(prompt, /Every focus_open must include stages/u, "stages are required on focus_open")
  assert.match(prompt, /调研\/实现\/验收/u, "the persona gives a stage example")
  assert.match(prompt, /focus_message\(reopen=true\)/u, "a finished focus is reused through focus_message(reopen=true)")
  assert.match(prompt, /waiting_human/u, "an answered waiting_human question wakes its Focus Agent")
  assert.match(prompt, /answer_question/u, "a question the human answers in chat settles that question")
  assert.match(prompt, /proposal_action/u, "an applied change comes back through proposal_action")
  for (const retired of ["focus_set", "focus_amend", "focus_list", "focus_heartbeat", "dispatch_kind", "checkpoint"]) {
    assert.equal(prompt.includes(retired), false, `the v8 persona must not name ${retired}`)
  }
  assert.doesNotMatch(prompt, /\bdoing\b/u, "v8 has no scheduler doing state")
  assert.doesNotMatch(prompt, /\bplan\b/u, "v8 drops the v7 plan terminology")
  assert.equal(prompt.includes("codemode"), false, "no snippet surface is offered to the control plane")
  assert.equal(prompt.includes("delegate"), false, "there is no delegate tool to hand the turn's reads to")
  assert.doesNotMatch(prompt, /- read —/u, "the persona must not advertise a read tool it does not hold")
})

test("the persona names the unread ledger as the human's own and offers no way to clear it", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.match(prompt, /unread delivery ledger is the human's own record/u, "the persona leaves the ledger to the human")
  assert.equal(prompt.includes("focus_ack"), false, "no tool acknowledges a delivery for the human")
})

test("the persona and focus_open summary spell out nominal stage limits plus the hard buffer", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.ok(prompt.includes(`required stages (${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} unique short names, each 1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters ≤${FOCUS_STAGE_MAX_NAME_LENGTH}`), prompt)
  assert.ok(prompt.includes(`1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters ≤${FOCUS_STAGE_MAX_NAME_LENGTH}`), prompt)
  assert.match(prompt, /中文每字算 1/u)
  assert.match(prompt, /查现状\/改代码\/验证上线\/回报/u)
  assert.equal(prompt.includes("验证上线/报告"), false)
  assert.ok(prompt.includes(`最多 ${FOCUS_STAGE_MAX_STAGES} 个、多了合并`), prompt)
  assert.ok(prompt.includes(`each stage name over ${FOCUS_STAGE_MAX_NAME_HARD} characters or more than ${FOCUS_STAGE_MAX_STAGES_HARD} stages are rejected`), prompt)
  assert.ok(prompt.includes(`(the prompt target stays ${FOCUS_STAGE_MAX_NAME_LENGTH} chars / ${FOCUS_STAGE_MAX_STAGES} stages)`), prompt)
  assert.ok(prompt.includes(`Keep titles short (≤${MAX_FOCUS_TITLE} target, validators accept up to ${MAX_FOCUS_TITLE_HARD}`), prompt)
  assert.ok(prompt.includes(`validators tolerate a small buffer above them and reject only past the hard limit (title ${MAX_FOCUS_TITLE_HARD}, stage names ${FOCUS_STAGE_MAX_NAME_HARD}, checks ${MAX_FOCUS_CHECKS_HARD}×${MAX_FOCUS_CHECK_TEXT_HARD})`), prompt)
  assert.ok(prompt.includes(`stages ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} names each ≤${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode chars`), prompt)
  const summary = requireToolSummary("focus_open")
  assert.ok(summary.includes(`stages ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} short names ≤${FOCUS_STAGE_MAX_NAME_LENGTH} chars`), summary)
})

test("the persona defaults to plain-text deliverables and only asks for HTML reports when visualization is needed", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  for (const phrase of [
    "HTML report policy",
    "default to plain-text deliverables",
    "Do NOT put a default report path like .previews/<name>.html",
    "Small tasks (creating, querying, configuring, simple data operations, small edits) must not write HTML reports",
    "deliverable/evidence as plain text",
    "charts, screenshots, visual",
    "long-form analysis/research/retrospective",
    ".previews/<name>.html, <300KB self-contained",
    "no external links/CDN",
    ".previews/ is git-excluded",
    "never overwrite another focus's report",
  ]) {
    assert.ok(prompt.includes(phrase), `the persona states the HTML report policy phrase: ${phrase}`)
  }
  assert.equal(prompt.includes("查现状/改代码/验证上线/报告"), false, "the stage example does not push a report stage")
})

test("the persona describes reach as what the agent holds, never as what it lacks", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  const offender = prompt.match(ABSENCE)
  assert.equal(offender, null, `name the tools that answer, not the ones that are missing: ${offender?.[0] ?? ""}`)
})

test("the codemode description names the snippet's inputs instead of what is missing from it", () => {
  const description = createCodemodeTool({ tools: [] }).description
  assert.match(description, /The snippet's inputs are the read-only tools listed below/u)
  assert.equal(/\bhas no\b/iu.test(description), false, "the snippet is described by its inputs")
})

test("the ask_user description says when the question holds work, not what it fails to do", () => {
  const description = createAskTool({ db: undefined }).description
  assert.match(description, /`focus_id` is what holds that work until the answer/u)
  assert.equal(/^Without `focus_id`/u.test(description), false)
})

test("the ask_user description states when the decision is the human's, never which questions to skip", () => {
  const description = createAskTool({ db: undefined }).description
  assert.match(description, /Ask whenever the call belongs to the human/u, description.slice(-320))
  assert.match(description, /a small step that looks reversible is still theirs to decide/u)
  assert.equal(/do not ask about/iu.test(description), false, "the old rule listed what to keep quiet about")
  assert.equal(/something you can undo/iu.test(description), false, "an undoable step is still a decision to hand over")
  assert.equal(ABSENCE.test(description), false, "the description says when to ask, never what the tool cannot do")
})

test("the persona and tool summaries state when to reuse a settled focus instead of opening a new one", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  for (const phrase of [
    "Reuse vs new focus",
    "small change or follow-up on a delivered focus",
    "goes to focus_message(reopen=true)",
    "big change",
    "new focus",
    "focus_open",
    "fresh stages",
  ]) {
    assert.ok(prompt.includes(phrase), `the persona states "${phrase}" in the reuse-vs-new-focus rule`)
  }
  const openSummary = requireToolSummary("focus_open")
  assert.match(openSummary, /focus_message\(reopen=true\)/u)
  assert.match(openSummary, /reuse/iu)
  assert.match(openSummary, /(new work|new focus|big change)/iu)
  const messageSummary = requireToolSummary("focus_message")
  assert.match(messageSummary, /reopen=true/u)
  assert.match(messageSummary, /done\/dropped/u)
  assert.match(messageSummary, /reuse/iu)
})

test("the persona documents focus_open dependency wiring and forbids prose-only promises", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.match(prompt, /depends_on/u, "focus_open declares prerequisites through depends_on")
  assert.match(prompt, /\bkey\b/u, "focus_open takes an idempotent key")
  assert.match(prompt, /waiting_human/u, "a dropped prerequisite moves downstream work to waiting_human")
  assert.match(prompt, /Never announce/u, "the persona forbids prose-only action promises")
  assert.match(
    prompt,
    /without actually calling\s+focus_open or focus_message in the same turn/u,
    "the persona requires the routing tool call in the same turn",
  )
  const openSummary = requireToolSummary("focus_open")
  assert.match(openSummary, /depends_on/u)
  assert.match(openSummary, /key/u)
})
