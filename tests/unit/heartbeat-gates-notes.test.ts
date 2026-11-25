import assert from "node:assert/strict"
import { test } from "node:test"
import { SETTING_SPECS, settingSpec } from "../../src/settings/registry.ts"

function notesFor(key: string): string {
  const spec = settingSpec(key)
  assert.ok(spec !== undefined, `${key} has to be registered before its notes can be read`)
  return spec.notes
}

function claimsTheSum(text: string): boolean {
  if (text.includes("叠加")) return true
  let at = text.indexOf("相加")
  while (at >= 0) {
    const lead = text.slice(Math.max(0, at - 3), at)
    if (!lead.includes("不是") && !lead.includes("而非")) return true
    at = text.indexOf("相加", at + 2)
  }
  return false
}

test("the safety window notes describe three separate lower bounds, never a sum", () => {
  const notes = notesFor("heartbeatSafetyMs")
  assert.equal(notes.includes("叠加"), false, "the safety notes must not claim the gates stack up")
  assert.equal(notes.includes("相加"), false, "the safety notes must not claim the gates are added together")
  assert.equal(notes.includes("取最严"), true, "the safety notes have to say the strictest gate wins")
  assert.equal(
    notes.includes("heartbeatTickMs"),
    true,
    "the safety notes have to name the check period they are only as sharp as",
  )
  assert.equal(
    notes.includes("heartbeatIdleMinutes"),
    true,
    "the safety notes have to name the idle gate they are measured against",
  )
  assert.equal(
    notes.includes("scheduler"),
    true,
    "the safety notes still have to explain the scheduler it gives way to",
  )
})

test("no registered setting claims the heartbeat gates add up", () => {
  const offenders = SETTING_SPECS.filter((spec) => claimsTheSum(spec.notes)).map((spec) => spec.key)
  assert.deepEqual(offenders, [], "every leftover claim that the gates stack up has to be gone")
})

test("the safety window keeps its min, max, fallback and restart flag untouched", () => {
  const spec = settingSpec("heartbeatSafetyMs")
  assert.ok(spec !== undefined)
  assert.equal(spec.kind, "int")
  assert.equal(spec.min, 0)
  assert.equal(spec.max, 3_600_000)
  assert.equal(spec.fallback(), 300_000)
  assert.equal(spec.restartRequired, true)
})

test("the tick notes keep the wording the previous pass settled on", () => {
  const notes = notesFor("heartbeatTickMs")
  assert.equal(notes.includes("叠加"), false)
  assert.equal(notes.includes("不是相加"), true, "the tick notes still spell out that the gates are not summed")
  assert.equal(notes.includes("取最严的那个"), true)
  assert.match(notes, /三个条件都满足之后的第一个 tick/)
  assert.match(notes, /默认 60000（1 分钟）/)
  assert.equal(notes.includes("上限 3600000（1 小时）是物理上限，不是推荐值"), true)
})
