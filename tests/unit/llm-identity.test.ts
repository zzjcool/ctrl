import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { CLIENT_NAME, identityHeaders } from "../../src/engine/llm.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const source = readFileSync(path.join(repoRoot, "src/engine/llm.ts"), "utf8")

test("the user agent names the client, the agent and the task", () => {
  const headers = identityHeaders({ agent: "scout", task: "dream" }, {})
  assert.equal(headers["user-agent"], `${CLIENT_NAME}/0.0.1 agent=scout task=dream`)
  assert.equal(headers["x-ctrl-agent"], "scout")
  assert.equal(headers["x-ctrl-task"], "dream")
  assert.equal(headers["x-ctrl-client"], CLIENT_NAME)
})

test("a missing identity still produces a recognisable user agent", () => {
  const headers = identityHeaders(undefined, {})
  assert.match(headers["user-agent"], /^ctrl\//)
  assert.equal(headers["x-ctrl-agent"], "ctrl")
  assert.equal(headers["x-ctrl-task"], "turn")
})

test("the version comes from the environment when set", () => {
  const headers = identityHeaders({ agent: "a", task: "turn" }, { CTRL_VERSION: " 1.2.3 " })
  assert.equal(headers["user-agent"], "ctrl/1.2.3 agent=a task=turn")
})

test("both request paths send the identity headers", () => {
  const sends = [...source.matchAll(/\.\.\.identityHeaders\(opts\.identity, env\)/g)]
  assert.equal(sends.length, 2, "the streaming and the blocking request must both carry the identity")
})
