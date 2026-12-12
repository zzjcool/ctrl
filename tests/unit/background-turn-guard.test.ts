import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const serverDir = path.join(repoRoot, "src", "server")

const BACKGROUND_FILES = ["scheduler.ts", "wake.ts", "heartbeat.ts", "focus-resume.ts"]

const TURN_START_PATTERNS = [/\bturns\.start\s*\(/u, /\brunTurn\s*\(/u, /\bctx\.turns\b/u]

function source(name: string): string {
  return readFileSync(path.join(serverDir, name), "utf8")
}

function serverFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) serverFiles(full, out)
    else if (entry.isFile() && full.endsWith(".ts")) out.push(full)
  }
  return out.sort()
}

test("no background loop can start a main-conversation turn", () => {
  for (const name of BACKGROUND_FILES) {
    const file = path.join(serverDir, name)
    assert.ok(existsSync(file), `${name} is a module the server still loads`)
    const text = readFileSync(file, "utf8")
    for (const pattern of TURN_START_PATTERNS) {
      assert.doesNotMatch(text, pattern, `${name} must not reach for a turn: ${String(pattern)}`)
    }
  }
})

test("no background loop keeps a dependency shaped like a turn starter", () => {
  for (const name of BACKGROUND_FILES) {
    assert.doesNotMatch(source(name), /\bstart\s*:\s*\(\s*text/u, `${name} must not take a text-starting dependency`)
  }
})

test("only the human path starts a turn anywhere in the server", () => {
  const callers = serverFiles(serverDir)
    .filter((file) => /\bturns\.start\s*\(/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(serverDir, file).split(path.sep).join("/"))
  assert.deepEqual(callers.sort(), ["agent-routes.ts", "server.ts"], "the inbox consumer and the failed-turn retry are the only starters")
})

test("the inbox pump is the only writer that starts a queued turn", () => {
  const touching = serverFiles(serverDir)
    .filter((file) => /\bctx\.inboxStart\b/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(serverDir, file).split(path.sep).join("/"))
  assert.deepEqual(touching.sort(), ["inbox.ts", "routes.ts"], "routes wires the pump, the inbox owns the single writer")
  const pumping = serverFiles(serverDir)
    .filter((file) => /\bctx\.inboxStart\s*\(/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(serverDir, file).split(path.sep).join("/"))
  assert.deepEqual(pumping, [], "the start callback is always taken from the context, never called through it")
})

test("a focus notice hands the report to the inbox instead of running a turn itself", () => {
  const text = source("wake.ts")
  assert.match(text, /scheduleNoticeReport\(ctx\)/u, "the notice writer only arms the debounced inbox call")
  assert.doesNotMatch(text, /startInboxTurn|drainInbox\s*\(/u, "the waker never pumps the inbox on its own")
})

test("the server never runs a turn under a background origin", () => {
  const offenders: string[] = []
  for (const file of serverFiles(serverDir)) {
    const text = readFileSync(file, "utf8")
    for (const origin of ["wake", "scheduler", "heartbeat"]) {
      if (new RegExp(`runTurn\\([^)]*"${origin}"`, "u").test(text)) {
        offenders.push(`${path.relative(serverDir, file).split(path.sep).join("/")}: ${origin}`)
      }
    }
  }
  assert.deepEqual(offenders, [], "a turn may only be run for a human turn, a retry, or an inbox answer")
})
