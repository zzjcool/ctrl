import assert from "node:assert/strict"
import { test } from "node:test"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import {
  COMPACTION_PREVIOUS_SUMMARY_MAX_CHARS,
  boundCompactionPreviousSummary,
} from "../../src/runtime/compaction-guard.ts"
import { createCtrlProviderExtension } from "../../src/runtime/pi-provider-extension.ts"

test("boundCompactionPreviousSummary leaves short summaries untouched", () => {
  const summary = "short summary"
  const event = { preparation: { previousSummary: summary } }
  boundCompactionPreviousSummary(event)
  assert.equal(event.preparation.previousSummary, summary)
  const empty = { preparation: {} as { previousSummary?: string } }
  boundCompactionPreviousSummary(empty)
  assert.equal(empty.preparation.previousSummary, undefined)
  assert.doesNotThrow(() => boundCompactionPreviousSummary({}))
})

test("boundCompactionPreviousSummary keeps head and tail and truncates the middle", () => {
  const head = "HEAD-SECTION\n".repeat(200)
  const middle = `${"MIDDLE-HISTORY\n".repeat(2000)}CENTER-OMITTED\n${"MIDDLE-HISTORY\n".repeat(2000)}`
  const tail = "TAIL-SECTION\n".repeat(200)
  const previousSummary = `${head}${middle}${tail}`
  assert.ok(previousSummary.length > COMPACTION_PREVIOUS_SUMMARY_MAX_CHARS * 2)
  const event = { preparation: { previousSummary } }
  boundCompactionPreviousSummary(event)
  const bounded = event.preparation.previousSummary ?? ""
  assert.ok(bounded.length <= COMPACTION_PREVIOUS_SUMMARY_MAX_CHARS, `length ${bounded.length}`)
  assert.ok(bounded.startsWith(head.slice(0, 50)))
  assert.ok(bounded.endsWith(tail.slice(-50)))
  assert.match(bounded, /compaction summary truncated/u)
  assert.match(bounded, /omitted/u)
  assert.equal(bounded.includes("CENTER-OMITTED"), false)
  const applied = { preparation: { previousSummary: bounded } }
  boundCompactionPreviousSummary(applied)
  assert.equal(applied.preparation.previousSummary, bounded)
})

test("the ctrl provider extension bounds previousSummary on session_before_compact", async () => {
  const handlers: Array<(event: unknown) => unknown> = []
  const piApi = {
    on(event: string, handler: (input: unknown) => unknown) {
      if (event === "session_before_compact") handlers.push(handler)
      return () => undefined
    },
    registerProvider() {
      return undefined
    },
  } as unknown as ExtensionAPI
  createCtrlProviderExtension("/tmp/ctrl-compaction-guard-missing-agent-dir")(piApi)
  assert.equal(handlers.length, 1)
  const previousSummary = `BEGIN-${"x".repeat(COMPACTION_PREVIOUS_SUMMARY_MAX_CHARS * 2)}-END`
  const event = {
    type: "session_before_compact",
    preparation: { previousSummary },
    branchEntries: [],
    reason: "threshold",
    willRetry: false,
    signal: new AbortController().signal,
  }
  await handlers[0]?.(event)
  const bounded = (event.preparation as { previousSummary?: string }).previousSummary ?? ""
  assert.ok(bounded.length <= COMPACTION_PREVIOUS_SUMMARY_MAX_CHARS)
  assert.ok(bounded.startsWith("BEGIN-"))
  assert.ok(bounded.endsWith("-END"))
  assert.match(bounded, /truncated/u)
})
