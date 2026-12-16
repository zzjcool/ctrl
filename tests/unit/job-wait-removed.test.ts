import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { JobRunner } from "../../src/jobs/runner.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { SETTING_KEYS, settingSpec } from "../../src/settings/registry.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const FORBIDDEN = /waitForJob|waitMs\(|jobStatusWait/g

function toolProperties(name: string): Record<string, unknown> {
  const agentHome = mkdtempSync(path.join(tmpdir(), "ctrl-no-wait-home-"))
  const runner = new JobRunner({ agentHome, model: "test-model" })
  const tool = createJobTools({ runner, agentHome }).find((candidate) => candidate.name === name)
  assert.ok(tool, `tool ${name} is missing`)
  return tool.parameters.properties as Record<string, unknown>
}

function sourceFiles(directory: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) found.push(...sourceFiles(full))
    else if (entry.name.endsWith(".ts")) found.push(full)
  }
  return found
}

test("job_status does not advertise a wait parameter", () => {
  assert.equal(toolProperties("job_status").wait, undefined)
})

test("the removed delegate and job_continue tools are absent", () => {
  const agentHome = mkdtempSync(path.join(tmpdir(), "ctrl-no-wait-home-"))
  const runner = new JobRunner({ agentHome, model: "test-model" })
  const names = createJobTools({ runner, agentHome }).map((tool) => tool.name)
  assert.deepEqual(names, ["job_status", "job_stop"])
})

test("the job_status wait settings are gone from the registry", () => {
  assert.equal(settingSpec("jobStatusWaitMs"), undefined)
  assert.equal(settingSpec("jobStatusMaxWaitMs"), undefined)
  assert.ok(!SETTING_KEYS.includes("jobStatusWaitMs"))
  assert.ok(!SETTING_KEYS.includes("jobStatusMaxWaitMs"))
})

test("the source tree carries no waiting poller and no wait setting key", () => {
  const offenders: string[] = []
  for (const file of sourceFiles(path.join(repoRoot, "src"))) {
    const source = readFileSync(file, "utf8")
    for (const match of source.matchAll(FORBIDDEN)) {
      offenders.push(`${path.relative(repoRoot, file)}: ${match[0]}`)
    }
  }
  assert.deepEqual(offenders, [], ["src still waits on a job:", ...offenders].join("\n"))
})
