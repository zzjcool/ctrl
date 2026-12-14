import assert from "node:assert/strict"
import { test } from "node:test"
import { agentSystemPrompt } from "../../src/server/routes.ts"

const TRUTH_RULE =
  "A count is a claim: before you say how many rules, contracts, assertions or files pin something, quote the assertion that counts it in your answer; if you cannot, write 未核实 and say where the evidence would be."

test("the persona closes with the rule that a count without quoted assertions is not an answer", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.ok(prompt.endsWith(TRUTH_RULE), `the rule must be the last thing the agent reads: ${prompt.slice(-120)}`)
})

test("the truth rule appears once at the end of the persona", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.equal(prompt.split(TRUTH_RULE).length - 1, 1, "the rule appears exactly once")
  assert.equal(prompt.indexOf(TRUTH_RULE), prompt.length - TRUTH_RULE.length, "nothing follows the rule")
  assert.match(agentSystemPrompt({ name: "other", cwd: "/tmp" }), /quote the assertion that counts it in your answer/u)
})
