import assert from "node:assert/strict"
import { test } from "node:test"
import { agentSystemPrompt } from "../../src/server/routes.ts"

const TRUTH_RULE =
  "A count is a claim: before you say how many rules, contracts, assertions or files pin something, quote the assertion that counts it in your answer; if you cannot, write 未核实 and say where the evidence would be."

test("the persona closes with the rule that a count without quoted assertions is not an answer", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.ok(prompt.endsWith(TRUTH_RULE), `the rule must be the last thing the agent reads: ${prompt.slice(-120)}`)
})

test("the truth rule lands after the design-guide sentence, not inside another one", () => {
  const prompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  const design = prompt.indexOf("The web client under src/web/public follows DESIGN.md")
  assert.ok(design >= 0, "the design sentence is still there")
  assert.ok(design < prompt.indexOf(TRUTH_RULE), "the rule follows the design sentence")
  assert.equal(prompt.split(TRUTH_RULE).length - 1, 1, "the rule appears exactly once")
  assert.match(agentSystemPrompt({ name: "other", cwd: "/tmp" }), /quote the assertion that counts it in your answer/u)
})
