import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemorySection } from "../../src/server/observe-runtime.ts"
import { closeFixture, newFixture, seedTexts } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-08T12:00:00.000Z")

test("a healthy library paints the section from the metrics read, not from a second count", () => {
  const fixture = newFixture("ctrl-observe-memory-")
  try {
    seedTexts(fixture, ["a raw row for the observe section", "another raw row"])
    const section = buildMemorySection(fixture.db, NOW)
    assert.equal(section.raw, 2)
    assert.equal(section.memories, 2)
    assert.equal(section.metrics?.raw.count, section.raw, "the section and the metrics agree because they share one read")
    assert.equal(section.metrics?.live.count, 0)
    const sql = fixture.db.prepare("SELECT count(*) AS n FROM memories WHERE state IN ('raw', 'live')").get()
    assert.equal(section.memories, Number(sql?.n ?? -1))
  } finally {
    closeFixture(fixture)
  }
})

test("a metrics read that fails makes the whole memory section unknown instead of a zero next to a real count", () => {
  const fixture = newFixture("ctrl-observe-memory-broken-")
  try {
    seedTexts(fixture, ["a raw row that a broken metrics read must not turn into zero"])
    fixture.db.exec("DROP TABLE memory_ops")
    const section = buildMemorySection(fixture.db, NOW)
    assert.equal(section.metrics, null, "the metrics cannot be read, so they are unknown and not zero")
    assert.equal(section.raw, null, "the raw count came from the same read")
    assert.equal(section.memories, null)
    assert.equal(section.compaction.failures, 0, "the compaction status still answers from the tables it keeps")
  } finally {
    closeFixture(fixture)
  }
})
