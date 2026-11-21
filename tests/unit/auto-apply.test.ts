import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { autoApplyConfigPath, readAutoApplyConfig } from "../../src/server/auto-apply.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function agentHome(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-auto-apply-"))
  dirs.push(root)
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  return home
}

function rootOf(home: string): string {
  return path.dirname(path.dirname(home))
}

async function writeConfig(home: string, body: string): Promise<string> {
  const file = path.join(rootOf(home), "config.json")
  await writeFile(file, body, "utf8")
  return file
}

test("no config file anywhere means the switch is off by default", async () => {
  const home = await agentHome()
  assert.equal(autoApplyConfigPath(home), path.join(rootOf(home), "config.json"))
  assert.equal(autoApplyConfigPath(home).includes(path.join("agents", "scout")), false)
  assert.deepEqual(readAutoApplyConfig(home, {}), { enabled: false, source: "default" })
  await writeFile(path.join(home, "config.json"), JSON.stringify({ autoApply: true }), "utf8")
  assert.deepEqual(readAutoApplyConfig(home, {}), { enabled: false, source: "default" })
})

test("a config with autoApply true turns the switch on", async () => {
  const home = await agentHome()
  await writeConfig(home, JSON.stringify({ autoApply: true }))
  assert.deepEqual(readAutoApplyConfig(home, {}), { enabled: true, source: "config" })
})

test("a config with autoApply false keeps the switch off and says so", async () => {
  const home = await agentHome()
  await writeConfig(home, JSON.stringify({ autoApply: false }))
  assert.deepEqual(readAutoApplyConfig(home, {}), { enabled: false, source: "config" })
})

test("a broken config file falls back to off instead of throwing", async () => {
  const home = await agentHome()
  await writeConfig(home, "{ autoApply: true, ")
  assert.deepEqual(readAutoApplyConfig(home, {}), { enabled: false, source: "default" })
  await writeConfig(home, JSON.stringify({ autoApply: "true" }))
  assert.deepEqual(readAutoApplyConfig(home, {}), { enabled: false, source: "default" })
  await writeConfig(home, JSON.stringify(["autoApply"]))
  assert.deepEqual(readAutoApplyConfig(home, {}), { enabled: false, source: "default" })
})

test("the environment beats a config that turns auto-apply on", async () => {
  const home = await agentHome()
  await writeConfig(home, JSON.stringify({ autoApply: true }))
  assert.deepEqual(readAutoApplyConfig(home, { CTRL_AUTO_APPLY: "0" }), { enabled: false, source: "env" })
})

test("CTRL_AUTO_APPLY=1 turns the switch on without a config file", async () => {
  const home = await agentHome()
  assert.deepEqual(readAutoApplyConfig(home, { CTRL_AUTO_APPLY: "1" }), { enabled: true, source: "env" })
})

test("the false and true spellings work in any case and with padding", async () => {
  const home = await agentHome()
  for (const value of ["false", "FALSE", " False ", "0"]) {
    assert.deepEqual(readAutoApplyConfig(home, { CTRL_AUTO_APPLY: value }), { enabled: false, source: "env" })
  }
  for (const value of ["1", "true", "TRUE", " true "]) {
    assert.deepEqual(readAutoApplyConfig(home, { CTRL_AUTO_APPLY: value }), { enabled: true, source: "env" })
  }
  assert.deepEqual(readAutoApplyConfig(home, { CTRL_AUTO_APPLY: "yes" }), { enabled: false, source: "default" })
})
