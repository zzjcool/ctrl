import assert from "node:assert/strict"
import { test } from "node:test"
import {
  isValidTimeZone,
  nextTriggerAfter,
  nextTriggerRunAt,
  nextTriggerRuns,
  normalizeTriggerExpr,
  parseOnceInstant,
  parseTriggerSchedule,
  resolveTimeZone,
} from "../../src/triggers/schedule.ts"
import type { CronTriggerSchedule, TriggerKind } from "../../src/triggers/types.ts"

const UTC = "UTC"
const NY = "America/New_York"
const BERLIN = "Europe/Berlin"

function iso(ms: number | undefined): string | undefined {
  return ms === undefined ? undefined : new Date(ms).toISOString()
}

function at(text: string): number {
  return Date.parse(text)
}

function cronSpec(expr: string, timeZone = UTC): CronTriggerSchedule {
  const parsed = parseTriggerSchedule("cron", expr, timeZone)
  if (!parsed.ok) throw new Error(parsed.error)
  assert.equal(parsed.spec.kind, "cron")
  if (parsed.spec.kind !== "cron") throw new Error("wrong spec kind")
  return parsed.spec
}

test("timezone validation rejects empty and unknown zones and accepts IANA names", () => {
  assert.equal(isValidTimeZone("UTC"), true)
  assert.equal(isValidTimeZone(NY), true)
  assert.equal(isValidTimeZone("Asia/Shanghai"), true)
  assert.equal(isValidTimeZone(" Europe/Berlin "), true)
  assert.equal(isValidTimeZone(""), false)
  assert.equal(isValidTimeZone("   "), false)
  assert.equal(isValidTimeZone("Mars/Phobos"), false)
  assert.equal(isValidTimeZone("Not/AZone"), false)
  assert.equal(isValidTimeZone(undefined as unknown as string), false)
  assert.equal(isValidTimeZone(42 as unknown as string), false)
})

test("resolveTimeZone prefers valid trigger timezone then valid global then machine", () => {
  assert.equal(resolveTimeZone("America/New_York", "Asia/Shanghai"), "America/New_York")
  assert.equal(resolveTimeZone(" America/New_York ", "Asia/Shanghai"), "America/New_York")
  assert.equal(resolveTimeZone(null, "Asia/Shanghai"), "Asia/Shanghai")
  assert.equal(resolveTimeZone(undefined, "Asia/Shanghai"), "Asia/Shanghai")
  assert.equal(resolveTimeZone("", "Asia/Shanghai"), "Asia/Shanghai")
  assert.equal(resolveTimeZone("Bad/Zone", "Asia/Shanghai"), "Asia/Shanghai")
  const machine = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  assert.equal(resolveTimeZone("Bad/Zone", "Also/Bad"), machine)
  assert.equal(resolveTimeZone(null, ""), machine)
  assert.equal(isValidTimeZone(resolveTimeZone("Bad/Zone", "Bad/Zone")), true)
})

test("parseTriggerSchedule parses standard cron fields and ranges", () => {
  const spec = cronSpec("*/15 0-6,22 1,15 * 0-6")
  assert.deepEqual(spec.minutes, [0, 15, 30, 45])
  assert.deepEqual(spec.hours, [0, 1, 2, 3, 4, 5, 6, 22])
  assert.deepEqual(spec.days, [1, 15])
  assert.equal(spec.months.length, 12)
  assert.deepEqual(spec.weekdays, [0, 1, 2, 3, 4, 5, 6])
  assert.equal(spec.anyDays, false)
  assert.equal(spec.anyWeekdays, false)
  const stepped = cronSpec("5-30/7 9 1,15 3,12 1-5/2")
  assert.deepEqual(stepped.minutes, [5, 12, 19, 26])
  assert.deepEqual(stepped.hours, [9])
  assert.deepEqual(stepped.days, [1, 15])
  assert.deepEqual(stepped.months, [3, 12])
  assert.deepEqual(stepped.weekdays, [1, 3, 5])
  const deduped = cronSpec("0,0,15 * * * *")
  assert.deepEqual(deduped.minutes, [0, 15])
  assert.equal(deduped.anyDays, true)
  assert.equal(deduped.anyWeekdays, true)
  const sunday = cronSpec("0 0 * * 7")
  assert.deepEqual(sunday.weekdays, [0])
  const fullWeek = cronSpec("0 0 * * 0-7")
  assert.deepEqual(fullWeek.weekdays, [0, 1, 2, 3, 4, 5, 6])
})

test("parseTriggerSchedule supports cron aliases and canonicalizes whitespace", () => {
  const daily = parseTriggerSchedule("cron", " @DAILY ", UTC)
  assert.equal(daily.ok, true)
  if (!daily.ok) return
  assert.equal(daily.expr, "@daily")
  assert.equal(daily.spec.kind, "cron")
  const expanded = parseTriggerSchedule("cron", "0 0 * * *", UTC)
  assert.equal(expanded.ok, true)
  if (!expanded.ok) return
  assert.equal(expanded.expr, "0 0 * * *")
  assert.deepEqual(daily.spec, expanded.spec)
  for (const alias of ["@hourly", "@weekly", "@monthly"]) {
    const parsed = parseTriggerSchedule("cron", alias, UTC)
    assert.equal(parsed.ok, true, alias)
    if (parsed.ok) assert.equal(parsed.expr, alias)
  }
  const spaced = parseTriggerSchedule("cron", "  0   9 * * 1-5  ", UTC)
  assert.equal(spaced.ok, true)
  if (spaced.ok) assert.equal(spaced.expr, "0 9 * * 1-5")
  const hourly = nextTriggerRunAt("cron", "@hourly", UTC, at("2026-03-02T09:00:00Z"))
  assert.equal(iso(hourly), "2026-03-02T10:00:00.000Z")
})

test("parseTriggerSchedule rejects invalid cron expressions", () => {
  const invalid = [
    "",
    "   ",
    "* * *",
    "* * * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 0 *",
    "* * * 13 *",
    "* * * * 8",
    "*/0 * * * *",
    "5-1 * * * *",
    "1.5 * * * *",
    "abc * * * *",
    "1,,2 * * * *",
    "*/2/3 * * * *",
    "1-10/0 * * * *",
    "@yearly",
    "? * * * *",
  ]
  for (const expr of invalid) {
    const parsed = parseTriggerSchedule("cron", expr, UTC)
    assert.equal(parsed.ok, false, JSON.stringify(expr))
    if (!parsed.ok) assert.match(parsed.error, /cron/)
    assert.equal(nextTriggerRunAt("cron", expr, UTC, at("2026-01-01T00:00:00Z")), undefined, expr)
  }
})

test("parseTriggerSchedule validates every durations from 1s through 366d", () => {
  const min = parseTriggerSchedule("every", "every 1s", UTC)
  assert.equal(min.ok, true)
  if (min.ok) {
    assert.equal(min.expr, "every 1s")
    assert.equal(min.spec.kind, "every")
    if (min.spec.kind === "every") assert.equal(min.spec.everyMs, 1_000)
  }
  const max = parseTriggerSchedule("every", "EVERY  366 D", UTC)
  assert.equal(max.ok, true)
  if (max.ok) {
    assert.equal(max.expr, "every 366d")
    if (max.spec.kind === "every") assert.equal(max.spec.everyMs, 366 * 86_400_000)
  }
  const spaced = parseTriggerSchedule("every", "every 30 m", UTC)
  assert.equal(spaced.ok, true)
  if (spaced.ok) assert.equal(spaced.expr, "every 30m")
  for (const expr of ["every 0s", "every 0m", "every 367d", "every 1.5h", "every 1w", "every -1s", "every soon", "every s", "30m", "every 99999999999999999999s"]) {
    const parsed = parseTriggerSchedule("every", expr, UTC)
    assert.equal(parsed.ok, false, expr)
    if (!parsed.ok) assert.match(parsed.error, /every/)
  }
})

test("parseOnceInstant parses absolute ISO strings with Z and offsets", () => {
  assert.equal(iso(parseOnceInstant("2026-03-08T02:30:00Z", UTC)), "2026-03-08T02:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-03-08T02:30:00.250Z", UTC)), "2026-03-08T02:30:00.250Z")
  assert.equal(iso(parseOnceInstant("2026-03-08T02:30:00-05:00", UTC)), "2026-03-08T07:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-03-08T10:30+08:00", UTC)), "2026-03-08T02:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-03-08T02:30:00+0000", UTC)), "2026-03-08T02:30:00.000Z")
  const parsed = parseTriggerSchedule("once", "2026-03-08T10:30:00+08:00", UTC)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.expr, "2026-03-08T02:30:00.000Z")
  assert.equal(parsed.spec.kind, "once")
  if (parsed.spec.kind === "once") assert.equal(parsed.spec.atMs, at("2026-03-08T02:30:00Z"))
})

test("parseOnceInstant interprets local datetimes in the trigger timezone", () => {
  assert.equal(iso(parseOnceInstant("2026-01-15T02:30", NY)), "2026-01-15T07:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-03-09T02:30", NY)), "2026-03-09T06:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-07-01T02:30", NY)), "2026-07-01T06:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-07-01 02:30:15", NY)), "2026-07-01T06:30:15.000Z")
  assert.equal(iso(parseOnceInstant("2026-07-01T02:30:15.5", NY)), "2026-07-01T06:30:15.500Z")
  const parsed = parseTriggerSchedule("once", "2026-07-01T08:00", "Asia/Shanghai")
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.expr, "2026-07-01T00:00:00.000Z")
  const again = parseTriggerSchedule("once", parsed.expr, "Asia/Shanghai")
  assert.equal(again.ok, true)
  if (again.ok) assert.equal(again.expr, parsed.expr)
})

test("parseOnceInstant applies DST gap and fold rules to local datetimes", () => {
  assert.equal(iso(parseOnceInstant("2026-03-08T02:30", NY)), "2026-03-08T07:00:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-03-08T02:00", NY)), "2026-03-08T07:00:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-03-08T02:59", NY)), "2026-03-08T07:00:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-03-08T03:00", NY)), "2026-03-08T07:00:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-11-01T01:30", NY)), "2026-11-01T05:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-11-01T01:30:30", NY)), "2026-11-01T05:30:30.000Z")
  assert.equal(iso(parseOnceInstant("2026-11-01T01:30:00-05:00", NY)), "2026-11-01T06:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-03-29T02:30", BERLIN)), "2026-03-29T01:00:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-10-25T02:30", BERLIN)), "2026-10-25T00:30:00.000Z")
  assert.equal(iso(parseOnceInstant("2026-10-04T02:15", "Australia/Lord_Howe")), "2026-10-03T15:30:00.000Z")
})

test("parseOnceInstant rejects malformed and impossible datetimes", () => {
  const invalid = [
    "",
    "2026-03-08",
    "2026-13-01T10:00",
    "2026-02-30T10:00",
    "2026-02-29T10:00",
    "2026-04-31T10:00",
    "2026-00-10T10:00",
    "2026-01-00T10:00",
    "2026-01-01T24:00",
    "2026-01-01T10:60",
    "2026-01-01T10:00:60",
    "2026-01-01T10:00+24:00",
    "2026-01-01T10:00+08:99",
    "2026-01-01T10:00XYZ",
    "not-a-date",
  ]
  for (const expr of invalid) {
    assert.equal(parseOnceInstant(expr, UTC), undefined, expr)
    const parsed = parseTriggerSchedule("once", expr, UTC)
    assert.equal(parsed.ok, false, expr)
    if (!parsed.ok) assert.match(parsed.error, /once/)
  }
  assert.equal(parseOnceInstant("2028-02-29T10:00", UTC) !== undefined, true)
})

test("parseTriggerSchedule rejects invalid timezone, kind and empty expressions", () => {
  for (const kind of ["cron", "every", "once"] as const) {
    const badZone = parseTriggerSchedule(kind, "0 0 * * *", "Bad/Zone")
    assert.equal(badZone.ok, false)
    if (!badZone.ok) assert.match(badZone.error, /timezone/)
    const empty = parseTriggerSchedule(kind, "   ", UTC)
    assert.equal(empty.ok, false)
  }
  const badKind = parseTriggerSchedule("weekly" as TriggerKind, "0 0 * * *", UTC)
  assert.equal(badKind.ok, false)
  if (!badKind.ok) assert.match(badKind.error, /kind/)
  assert.equal(parseOnceInstant("2026-03-08T02:30:00Z", "Bad/Zone"), undefined)
  assert.equal(nextTriggerRunAt("cron", "0 0 * * *", "Bad/Zone", 0), undefined)
  assert.equal(nextTriggerRunAt("every", "every 1m", "Bad/Zone", 0), undefined)
  assert.equal(nextTriggerRunAt("once", "2026-03-08T02:30:00Z", "Bad/Zone", 0), undefined)
  assert.equal(normalizeTriggerExpr("cron", "0 0 * * *", "Bad/Zone"), undefined)
})

test("nextTriggerRunAt cron is strictly after afterMs and aligns to minute boundaries", () => {
  const base = at("2026-03-02T09:00:00Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 * * *", UTC, base)), "2026-03-03T09:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 * * *", UTC, base - 1)), "2026-03-02T09:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "* * * * *", UTC, at("2026-01-01T00:00:30.500Z"))), "2026-01-01T00:01:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "* * * * *", UTC, at("2026-01-01T00:00:00Z"))), "2026-01-01T00:01:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "30 9 * * *", UTC, at("2026-01-01T09:30:00Z"))), "2026-01-02T09:30:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "*/15 * * * *", UTC, at("2026-01-01T09:00:01Z"))), "2026-01-01T09:15:00.000Z")
  assert.equal(nextTriggerRunAt("cron", "0 0 * * *", UTC, Number.NaN), undefined)
  assert.equal(nextTriggerRunAt("cron", "bogus", UTC, base), undefined)
})

test("cron DOM and DOW combine with OR when both are restricted", () => {
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 13 * 5", UTC, at("2026-04-01T00:00:00Z"))), "2026-04-03T09:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 13 * 5", UTC, at("2026-04-11T00:00:00Z"))), "2026-04-13T09:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 13 * *", UTC, at("2026-04-01T00:00:00Z"))), "2026-04-13T09:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 * * 1", UTC, at("2026-04-01T00:00:00Z"))), "2026-04-06T09:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 * * 7", UTC, at("2026-03-02T00:00:00Z"))), "2026-03-08T09:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 * * 0", UTC, at("2026-03-02T00:00:00Z"))), "2026-03-08T09:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 9 * * 1-5", UTC, at("2026-04-03T10:00:00Z"))), "2026-04-06T09:00:00.000Z")
})

test("cron handles month ends, leap days and impossible dates", () => {
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 31 * *", UTC, at("2026-04-01T00:00:00Z"))), "2026-05-31T00:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 31 * *", UTC, at("2026-01-31T00:00:00Z"))), "2026-03-31T00:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 30 * *", UTC, at("2026-02-01T00:00:00Z"))), "2026-03-30T00:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 29 2 *", UTC, at("2026-01-01T00:00:00Z"))), "2028-02-29T00:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 29 2 *", UTC, at("2028-02-29T00:00:00Z"))), "2032-02-29T00:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 29 2 *", UTC, at("2029-01-01T00:00:00Z"))), "2032-02-29T00:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 29 2 *", UTC, at("2097-01-01T00:00:00Z"))), "2104-02-29T00:00:00.000Z")
  assert.equal(nextTriggerRunAt("cron", "0 0 30 2 *", UTC, at("2026-01-01T00:00:00Z")), undefined)
  assert.equal(nextTriggerRunAt("cron", "0 0 31 4 *", UTC, at("2026-01-01T00:00:00Z")), undefined)
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 1 1,7 *", UTC, at("2026-03-15T00:00:00Z"))), "2026-07-01T00:00:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "0 0 1 1,7 *", UTC, at("2026-07-01T00:00:00Z"))), "2027-01-01T00:00:00.000Z")
})

test("cron spring-forward gaps resolve to the first valid instant after the gap", () => {
  const runs = nextTriggerRuns("cron", "30 2 * * *", NY, at("2026-03-07T00:00:00Z"), 3)
  assert.deepEqual(runs.map(iso), [
    "2026-03-07T07:30:00.000Z",
    "2026-03-08T07:00:00.000Z",
    "2026-03-09T06:30:00.000Z",
  ])
  assert.equal(iso(nextTriggerRunAt("cron", "30 2 * * *", NY, at("2026-03-08T07:00:00Z"))), "2026-03-09T06:30:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "30 2 * * *", BERLIN, at("2026-03-28T01:30:00Z"))), "2026-03-29T01:00:00.000Z")
})

test("cron fall-back repeated wall times fire only at their earliest instant", () => {
  const runs = nextTriggerRuns("cron", "30 1 * * *", NY, at("2026-10-31T00:00:00Z"), 3)
  assert.deepEqual(runs.map(iso), [
    "2026-10-31T05:30:00.000Z",
    "2026-11-01T05:30:00.000Z",
    "2026-11-02T06:30:00.000Z",
  ])
  assert.equal(iso(nextTriggerRunAt("cron", "30 1 * * *", NY, at("2026-11-01T05:30:00Z"))), "2026-11-02T06:30:00.000Z")
  assert.equal(iso(nextTriggerRunAt("cron", "30 1 * * *", NY, at("2026-11-01T05:29:59.999Z"))), "2026-11-01T05:30:00.000Z")
  const berlin = nextTriggerRuns("cron", "30 2 * * *", BERLIN, at("2026-10-24T00:00:00Z"), 3)
  assert.deepEqual(berlin.map(iso), [
    "2026-10-24T00:30:00.000Z",
    "2026-10-25T00:30:00.000Z",
    "2026-10-26T01:30:00.000Z",
  ])
})

test("every next runs stay strictly after the cursor and step by exact interval", () => {
  const base = at("2026-01-01T00:00:00Z")
  assert.equal(iso(nextTriggerRunAt("every", "every 90s", UTC, base)), "2026-01-01T00:01:30.000Z")
  assert.equal(iso(nextTriggerRunAt("every", "every 2h", NY, base)), "2026-01-01T02:00:00.000Z")
  const runs = nextTriggerRuns("every", "every 30m", UTC, base, 3)
  assert.deepEqual(runs.map(iso), [
    "2026-01-01T00:30:00.000Z",
    "2026-01-01T01:00:00.000Z",
    "2026-01-01T01:30:00.000Z",
  ])
  const odd = nextTriggerRuns("every", "every 7s", UTC, base + 123, 4)
  assert.deepEqual(odd, [base + 7123, base + 14123, base + 21123, base + 28123])
  assert.equal(nextTriggerRunAt("every", "every 0s", UTC, base), undefined)
  assert.equal(nextTriggerRunAt("every", "every 1m", UTC, Number.NaN), undefined)
})

test("once next calls return the instant itself and runs filter past instants", () => {
  const instant = at("2026-06-01T12:00:00Z")
  const past = instant - 1
  assert.equal(nextTriggerRunAt("once", "2026-06-01T12:00:00Z", UTC, past), instant)
  assert.equal(nextTriggerRunAt("once", "2026-06-01T12:00:00Z", UTC, instant), instant)
  assert.equal(nextTriggerRunAt("once", "2026-06-01T12:00:00Z", UTC, instant + 1), instant)
  assert.deepEqual(nextTriggerRuns("once", "2026-06-01T12:00:00Z", UTC, past, 3), [instant])
  assert.deepEqual(nextTriggerRuns("once", "2026-06-01T12:00:00Z", UTC, instant, 3), [])
  assert.deepEqual(nextTriggerRuns("once", "2026-06-01T12:00:00Z", UTC, past, 0), [])
  assert.equal(nextTriggerRunAt("once", "2026-06-01T12:00:00Z", UTC, Number.NaN), undefined)
  assert.equal(nextTriggerAfter("once", "2026-06-01T12:00:00Z", UTC, past), instant)
})

test("nextTriggerRuns repeats cron slots and handles counts and invalid options", () => {
  const base = at("2026-01-01T00:00:00Z")
  assert.deepEqual(nextTriggerRuns("cron", "* * * * *", UTC, base).map(iso), [
    "2026-01-01T00:01:00.000Z",
    "2026-01-01T00:02:00.000Z",
    "2026-01-01T00:03:00.000Z",
  ])
  assert.deepEqual(nextTriggerRuns("cron", "0 9 * * *", UTC, base, 2).map(iso), [
    "2026-01-01T09:00:00.000Z",
    "2026-01-02T09:00:00.000Z",
  ])
  assert.deepEqual(nextTriggerRuns("cron", "0 9 * * *", UTC, base, 0), [])
  assert.deepEqual(nextTriggerRuns("cron", "0 9 * * *", UTC, base, -2), [])
  assert.deepEqual(nextTriggerRuns("cron", "0 9 * * *", UTC, base, 0.5), [])
  assert.deepEqual(nextTriggerRuns("cron", "0 9 * * *", UTC, Number.NaN, 3), [])
  assert.deepEqual(nextTriggerRuns("cron", "0 9 * * *", UTC, base, Number.NaN), [])
  assert.deepEqual(nextTriggerRuns("cron", "0 0 30 2 *", UTC, base, 3), [])
  assert.equal(nextTriggerAfter("cron", "0 9 * * *", UTC, base), nextTriggerRunAt("cron", "0 9 * * *", UTC, base))
  assert.equal(nextTriggerAfter("every", "every 5m", UTC, base), nextTriggerRunAt("every", "every 5m", UTC, base))
})

test("normalizeTriggerExpr returns canonical expressions or undefined", () => {
  assert.equal(normalizeTriggerExpr("cron", "  0   9 * * 1-5 ", UTC), "0 9 * * 1-5")
  assert.equal(normalizeTriggerExpr("cron", " @DAILY ", UTC), "@daily")
  assert.equal(normalizeTriggerExpr("every", " EVERY  30 M ", UTC), "every 30m")
  assert.equal(normalizeTriggerExpr("once", "2026-03-08T02:30", NY), "2026-03-08T07:00:00.000Z")
  assert.equal(normalizeTriggerExpr("once", "2026-03-08T02:30:00+08:00", UTC), "2026-03-07T18:30:00.000Z")
  assert.equal(normalizeTriggerExpr("cron", "bad expr", UTC), undefined)
  assert.equal(normalizeTriggerExpr("every", "every 0s", UTC), undefined)
  assert.equal(normalizeTriggerExpr("once", "2026-02-30T10:00", UTC), undefined)
  assert.equal(normalizeTriggerExpr("cron", "0 0 * * *"), "0 0 * * *")
})

test("nextTriggerRunAt rejects unknown kinds, malformed expressions and non-finite cursors", () => {
  const base = at("2026-01-01T00:00:00Z")
  assert.equal(nextTriggerRunAt("weekly" as TriggerKind, "0 0 * * *", UTC, base), undefined)
  assert.equal(nextTriggerRunAt("cron", "0 0 * * *", "", base), undefined)
  assert.equal(nextTriggerRunAt("every", "every 1s", UTC, Number.POSITIVE_INFINITY), undefined)
  assert.equal(nextTriggerRunAt("once", "bad", UTC, base), undefined)
  assert.equal(nextTriggerRunAt("cron", "", UTC, base), undefined)
  const parsed = parseTriggerSchedule("cron", "0 9 * * 1-5", NY)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  const next = nextTriggerRunAt("cron", parsed.expr, NY, at("2026-03-06T14:00:00Z"))
  assert.equal(iso(next), "2026-03-09T13:00:00.000Z")
})
