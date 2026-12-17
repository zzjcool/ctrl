import assert from "node:assert/strict"
import { test } from "node:test"
import type { JobRunner } from "../../src/jobs/runner.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { pumpQueueOnSettingsChange } from "../../src/server/server.ts"
import {
  deleteSetting,
  onSettingsChange,
  resetSettings,
  setSettings,
} from "../../src/settings/settings.ts"

function withDb<T>(body: (db: ReturnType<typeof openMemoryDb>) => T): T {
  const db = openMemoryDb(":memory:")
  try {
    return body(db)
  } finally {
    db.close()
  }
}

test("deleting one setting and resetting all of them both notify the listeners", () => {
  const seen: string[][] = []
  const off = onSettingsChange((keys) => seen.push([...keys]))
  try {
    withDb((db) => {
      setSettings(db, { focusMaxConcurrent: 4, jobTimeoutMinutes: 90 })
      seen.length = 0

      deleteSetting(db, "focusMaxConcurrent")
      assert.deepEqual(seen, [["focusMaxConcurrent"]], "a delete is a settings change and must pump the queue")

      deleteSetting(db, "focusMaxConcurrent")
      assert.deepEqual(seen, [["focusMaxConcurrent"]], "deleting a value that is not stored is not a change")

      resetSettings(db)
      assert.deepEqual(seen[1], ["jobTimeoutMinutes"], "a reset names every key it dropped")
    })
  } finally {
    off()
  }
  seen.length = 0
  withDb((db) => {
    resetSettings(db)
  })
  assert.deepEqual(seen, [], "an unsubscribed listener hears nothing")
})

test("onSettingsChange(undefined) still clears every listener", () => {
  let calls = 0
  onSettingsChange(() => {
    calls += 1
  })
  onSettingsChange(undefined)
  withDb((db) => {
    setSettings(db, { focusMaxConcurrent: 3 })
    deleteSetting(db, "focusMaxConcurrent")
  })
  assert.equal(calls, 0, "the clear path is part of the contract")
})

test("the queue pump hook hands back an unsubscribe that close can call", () => {
  let pumped = 0
  const runner = {
    pumpQueue: () => {
      pumped += 1
      return []
    },
  } as unknown as JobRunner
  const off = pumpQueueOnSettingsChange(runner)
  assert.equal(typeof off, "function", "the hook must expose the unsubscribe")

  withDb((db) => {
    setSettings(db, { focusMaxConcurrent: 5 })
  })
  assert.equal(pumped, 1, "a settings write pumps while the hook is attached")

  off()
  withDb((db) => {
    setSettings(db, { focusMaxConcurrent: 6 })
  })
  assert.equal(pumped, 1, "after the unsubscribe a settings write no longer pumps")
})
