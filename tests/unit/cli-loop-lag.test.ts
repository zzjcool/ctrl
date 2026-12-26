import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loopLagEnabled } from "../../src/cli/index.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const publicIndex = path.join(repoRoot, "src/web/public/index.html")

test("loop lag monitoring is on by default", () => {
  const previous = process.env.CTRL_LOOP_LAG
  delete process.env.CTRL_LOOP_LAG
  try {
    assert.equal(loopLagEnabled(), true)
  } finally {
    if (previous !== undefined) process.env.CTRL_LOOP_LAG = previous
  }
  assert.equal(loopLagEnabled({}), true)
})

test("loopLagEnabled stays on for unset, empty and truthy values", () => {
  for (const value of ["1", "", "  ", "true", "TRUE", "on", "yes"]) {
    assert.equal(loopLagEnabled({ CTRL_LOOP_LAG: value }), true, `CTRL_LOOP_LAG=${JSON.stringify(value)}`)
  }
  assert.equal(loopLagEnabled({ CTRL_LOOP_LAG: undefined }), true)
})

test("loopLagEnabled turns off for 0, false and off regardless of case and padding", () => {
  for (const value of ["0", "false", "off", " FALSE ", "Off", " 0\n"]) {
    assert.equal(loopLagEnabled({ CTRL_LOOP_LAG: value }), false, `CTRL_LOOP_LAG=${JSON.stringify(value)}`)
  }
})

test("the login unlock hint points at the real auth-token path", () => {
  const source = readFileSync(publicIndex, "utf8")
  assert.match(source, /token 在服务器的数据根 auth-token 文件里（默认 ~\/\.ctrl\/auth-token）/u)
  assert.doesNotMatch(source, /state\/auth-token/u)
  assert.doesNotMatch(source, /token 在服务器的 state\//u)
})
