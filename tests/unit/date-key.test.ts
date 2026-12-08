import assert from "node:assert/strict"
import { test } from "node:test"
import { dateKey, dateKeyRange, dayStartInstant, shiftDateKey } from "../../src/shared/dates.ts"

function legacyLocalDate(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, "0")
  const day = String(at.getDate()).padStart(2, "0")
  return `${at.getFullYear()}-${month}-${day}`
}

const MACHINE_MOMENTS = [
  new Date(2026, 0, 20, 0, 0, 0),
  new Date(2026, 0, 19, 23, 59, 59),
  new Date(2026, 11, 31, 23, 30, 0),
  new Date(2028, 1, 29, 12, 0, 0),
  new Date(1970, 0, 1, 0, 0, 0),
]

test("dateKey without a zone keeps the machine-local behaviour of the old localDate", () => {
  for (const at of MACHINE_MOMENTS) {
    assert.equal(dateKey(at), legacyLocalDate(at))
    assert.equal(dateKey(at, ""), legacyLocalDate(at))
    assert.equal(dateKey(at, "   "), legacyLocalDate(at))
  }
})

test("dateKey reads the calendar date of the requested zone", () => {
  assert.equal(dateKey(new Date("2026-01-20T15:59:59Z"), "Asia/Shanghai"), "2026-01-20")
  assert.equal(dateKey(new Date("2026-01-20T16:00:00Z"), "Asia/Shanghai"), "2026-01-21")
  assert.equal(dateKey(new Date("2026-01-21T04:30:00Z"), "America/New_York"), "2026-01-20")
  assert.equal(dateKey(new Date("2026-01-21T05:30:00Z"), "America/New_York"), "2026-01-21")
  assert.equal(dateKey(new Date("2026-07-01T03:30:00Z"), "America/New_York"), "2026-06-30")
  assert.equal(dateKey(new Date("2026-07-01T04:30:00Z"), "America/New_York"), "2026-07-01")
})

test("dateKey falls back to the machine zone when the zone name is unknown", () => {
  const at = new Date("2026-01-20T16:00:00Z")
  assert.equal(dateKey(at, "Invalid/Zone"), legacyLocalDate(at))
  assert.equal(dateKey(at, "Asia/Nowhere"), legacyLocalDate(at))
})

test("dateKey refuses offset zone names and falls back to the machine zone", () => {
  const at = new Date("2026-01-20T16:00:00Z")
  for (const zone of ["+08:00", "+0800", "+08", "-05:00", "-0500", "+08:00:30"]) {
    assert.equal(dateKey(at, zone), legacyLocalDate(at), `${zone} is not an IANA zone name`)
  }
})

test("the UTC evening lands on the next calendar day east of Greenwich", () => {
  const at = new Date("2026-01-20T16:00:00Z")
  assert.equal(dateKey(at, "UTC"), "2026-01-20")
  assert.equal(dateKey(at, "Asia/Shanghai"), "2026-01-21")
  assert.equal(dateKey(at, "America/New_York"), "2026-01-20")
  assert.equal(dateKey(at, "Pacific/Kiritimati"), "2026-01-21")
})

test("the day formatter of a zone is constructed once and reused", () => {
  const Real = Intl.DateTimeFormat
  let built = 0
  class CountingDateTimeFormat extends Real {
    constructor(...args: ConstructorParameters<typeof Real>) {
      super(...args)
      built += 1
    }
  }
  Intl.DateTimeFormat = CountingDateTimeFormat as unknown as typeof Intl.DateTimeFormat
  try {
    assert.equal(dateKey(new Date("2026-01-20T16:00:00Z"), "Europe/Berlin"), "2026-01-20")
    assert.equal(dateKey(new Date("2026-03-20T16:00:00Z"), "Europe/Berlin"), "2026-03-20")
    assert.equal(dateKey(new Date("2026-06-20T16:00:00Z"), "Europe/Berlin"), "2026-06-20")
    assert.equal(built, 1)
  } finally {
    Intl.DateTimeFormat = Real
  }
})

test("shiftDateKey walks calendar days across month and year boundaries", () => {
  assert.equal(shiftDateKey("2026-01-20", -1), "2026-01-19")
  assert.equal(shiftDateKey("2026-01-01", -1), "2025-12-31")
  assert.equal(shiftDateKey("2026-12-31", 1), "2027-01-01")
  assert.equal(shiftDateKey("2028-02-28", 1), "2028-02-29")
  assert.equal(shiftDateKey("2026-03-01", -1), "2026-02-28")
  assert.equal(shiftDateKey("2026-01-20", 0), "2026-01-20")
})

test("dateKeyRange ends on today in the requested zone", () => {
  const now = new Date("2026-01-20T16:30:00Z")
  assert.deepEqual(dateKeyRange(now, 3, "Asia/Shanghai"), ["2026-01-19", "2026-01-20", "2026-01-21"])
  assert.deepEqual(dateKeyRange(now, 1, "Asia/Shanghai"), ["2026-01-21"])
  assert.deepEqual(dateKeyRange(now, 3, "America/New_York"), ["2026-01-18", "2026-01-19", "2026-01-20"])
  assert.deepEqual(dateKeyRange(now, 3), dateKeyRange(now, 3, ""))
  const machine = dateKeyRange(now, 2)
  assert.equal(machine[0], shiftDateKey(machine[1] as string, -1))
})

test("dayStartInstant and dateKeyRange treat an offset zone as the machine zone", () => {
  const at = new Date("2026-01-20T16:30:00Z")
  for (const zone of ["+08:00", "+0800", "+08"]) {
    assert.equal(dayStartInstant("2026-01-20", zone).getTime(), new Date(2026, 0, 20).getTime(), `${zone} keeps the machine midnight`)
    assert.equal(dayStartInstant("2026-01-20", zone).getTime(), dayStartInstant("2026-01-20").getTime())
    assert.deepEqual(dateKeyRange(at, 3, zone), dateKeyRange(at, 3, ""))
    assert.deepEqual(dateKeyRange(at, 3, zone), dateKeyRange(at, 3))
  }
})

test("dayStartInstant resolves local midnight to the matching instant", () => {
  assert.equal(dayStartInstant("2026-01-21", "Asia/Shanghai").toISOString(), "2026-01-20T16:00:00.000Z")
  assert.equal(dayStartInstant("2026-01-20", "America/New_York").toISOString(), "2026-01-20T05:00:00.000Z")
  assert.equal(dayStartInstant("2026-07-01", "America/New_York").toISOString(), "2026-07-01T04:00:00.000Z")
  assert.equal(dayStartInstant("2026-01-20").getTime(), new Date(2026, 0, 20).getTime())
  assert.equal(dayStartInstant("2026-01-20", "Invalid/Zone").getTime(), new Date(2026, 0, 20).getTime())
  const start = dayStartInstant("2026-01-21", "Asia/Shanghai")
  assert.equal(dateKey(new Date(start.getTime() - 1), "Asia/Shanghai"), "2026-01-20")
  assert.equal(dateKey(start, "Asia/Shanghai"), "2026-01-21")
})
