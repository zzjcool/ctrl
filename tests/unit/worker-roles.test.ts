import assert from "node:assert/strict"
import { test } from "node:test"
import {
  BUILDER_SYSTEM_PROMPT,
  REVIEWER_SYSTEM_PROMPT,
  SCOUT_SYSTEM_PROMPT,
  WORKER_ROLES,
  isReadOnlyRole,
  isWorkerRole,
  workerRole,
} from "../../src/jobs/roles.ts"

test("worker roles keep their discipline prompts and read-only classification", () => {
  assert.deepEqual([...WORKER_ROLES], ["scout", "builder", "reviewer"])
  assert.equal(workerRole("hacker"), undefined)
  assert.equal(workerRole(""), undefined)
  assert.equal(workerRole(3), undefined)
  assert.equal(workerRole("  reviewer  "), "reviewer")
  assert.equal(isWorkerRole("builder"), true)
  assert.equal(isWorkerRole("hacker"), false)
  assert.equal(isReadOnlyRole("scout"), true)
  assert.equal(isReadOnlyRole("reviewer"), true)
  assert.equal(isReadOnlyRole("builder"), false)
  assert.match(SCOUT_SYSTEM_PROMPT, /只读/u)
  assert.match(SCOUT_SYSTEM_PROMPT, /file:line/u)
  assert.match(SCOUT_SYSTEM_PROMPT, /codemode/u)
  assert.match(SCOUT_SYSTEM_PROMPT, /批量并行收集事实/u)
  assert.match(BUILDER_SYSTEM_PROMPT, /当前工作目录/u)
  assert.match(BUILDER_SYSTEM_PROMPT, /零注释/u)
  assert.match(BUILDER_SYSTEM_PROMPT, /typecheck/u)
  assert.match(BUILDER_SYSTEM_PROMPT, /codemode/u)
  assert.match(BUILDER_SYSTEM_PROMPT, /同轮并行/u)
  assert.match(REVIEWER_SYSTEM_PROMPT, /"verdict":"PASS"\|"REQUEST_CHANGES"/u)
  assert.match(REVIEWER_SYSTEM_PROMPT, /blockers/u)
  assert.match(REVIEWER_SYSTEM_PROMPT, /codemode/u)
  assert.match(REVIEWER_SYSTEM_PROMPT, /批量/u)
})
