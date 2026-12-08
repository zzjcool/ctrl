import assert from "node:assert/strict"
import { test } from "node:test"
import { DELEGATE_TIMEOUT_MS } from "../../src/jobs/tools.ts"

test("delegate is a fire-and-forget call that cannot trip the shared ten second timeout", () => {
  assert.ok(DELEGATE_TIMEOUT_MS > 10_000, `delegate needs its own timeout above the shared one, got ${DELEGATE_TIMEOUT_MS}`)
})
