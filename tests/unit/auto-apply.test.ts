import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { autoApplyConfigPath, readAutoApplyConfig, readExperienceUrl } from "../../src/server/auto-apply.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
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

const URL_ENV = "CTRL_EXPERIENCE_URL"

test("an experience url in the environment is reported as coming from the environment", async () => {
  const home = await agentHome()
  assert.deepEqual(readExperienceUrl(home, { [URL_ENV]: "http://127.0.0.1:7333/" }), {
    url: "http://127.0.0.1:7333/",
    source: "env",
  })
  assert.deepEqual(readExperienceUrl(home, { [URL_ENV]: "  http://127.0.0.1:7444/live  " }), {
    url: "http://127.0.0.1:7444/live",
    source: "env",
  })
})

test("an experience url in the config is used when the environment has none", async () => {
  const home = await agentHome()
  await writeConfig(home, JSON.stringify({ experienceUrl: "http://127.0.0.1:7333/config" }))
  assert.deepEqual(readExperienceUrl(home, {}), {
    url: "http://127.0.0.1:7333/config",
    source: "config",
  })
  await writeConfig(home, JSON.stringify({ experienceUrl: "  http://127.0.0.1:7555/config  " }))
  assert.deepEqual(readExperienceUrl(home, {}), {
    url: "http://127.0.0.1:7555/config",
    source: "config",
  })
})

test("the environment beats a config that carries an experience url", async () => {
  const home = await agentHome()
  await writeConfig(home, JSON.stringify({ experienceUrl: "http://127.0.0.1:7333/config" }))
  assert.deepEqual(readExperienceUrl(home, { [URL_ENV]: "http://127.0.0.1:8666/env" }), {
    url: "http://127.0.0.1:8666/env",
    source: "env",
  })
})

test("a blank environment value does not hide the config url", async () => {
  const home = await agentHome()
  await writeConfig(home, JSON.stringify({ experienceUrl: "http://127.0.0.1:7333/config" }))
  for (const value of ["", "   ", "\t\n"]) {
    assert.deepEqual(readExperienceUrl(home, { [URL_ENV]: value }), {
      url: "http://127.0.0.1:7333/config",
      source: "config",
    })
  }
})

test("no url anywhere means the experience step stays skipped", async () => {
  const home = await agentHome()
  assert.equal(readExperienceUrl(home, {}), undefined)
  await writeConfig(home, JSON.stringify({ autoApply: true }))
  assert.equal(readExperienceUrl(home, {}), undefined)
})

test("a missing config file returns undefined instead of throwing", async () => {
  const home = await agentHome()
  assert.equal(autoApplyConfigPath(home).includes("scout"), false)
  assert.equal(readExperienceUrl(home, {}), undefined)
  await writeConfig(home, JSON.stringify({ experienceUrl: "http://127.0.0.1:7333/config" }))
  assert.equal(readExperienceUrl(path.join(home, "nested", "deeper"), {}), undefined)
})

test("a broken config file returns undefined instead of throwing", async () => {
  const home = await agentHome()
  await writeConfig(home, "{ experienceUrl: ")
  assert.equal(readExperienceUrl(home, {}), undefined)
  await writeConfig(home, "null")
  assert.equal(readExperienceUrl(home, {}), undefined)
  await writeConfig(home, JSON.stringify(["experienceUrl"]))
  assert.equal(readExperienceUrl(home, {}), undefined)
  await writeConfig(home, JSON.stringify("experienceUrl"))
  assert.equal(readExperienceUrl(home, {}), undefined)
})

test("a non string experienceUrl is ignored", async () => {
  const home = await agentHome()
  for (const value of [42, 0, true, null, { url: "http://127.0.0.1:7333/" }, ["http://127.0.0.1:7333/"]]) {
    await writeConfig(home, JSON.stringify({ experienceUrl: value }))
    assert.equal(readExperienceUrl(home, {}), undefined)
  }
})

test("a blank experienceUrl in the config is ignored", async () => {
  const home = await agentHome()
  for (const value of ["", "   ", "\t\n", " \n "]) {
    await writeConfig(home, JSON.stringify({ experienceUrl: value }))
    assert.equal(readExperienceUrl(home, {}), undefined)
  }
})
