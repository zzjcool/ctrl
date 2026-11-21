import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EXPERIENCE_SCRIPT, EXPERIENCE_TIMEOUT_MS, EXPERIENCE_URL_ENV } from "../selfedit/gate.ts"
import type { ExperienceRun, ExperienceRunner } from "../selfedit/gate.ts"
import { errorMessage, runCommand } from "../selfedit/git.ts"
import type { CommandOptions, CommandResult } from "../selfedit/git.ts"
import { EXPERIENCE_URL_KEY, readExperienceUrl } from "./auto-apply.ts"

export type ExperienceCommandRunner = (command: string, args: string[], opts: CommandOptions) => Promise<CommandResult>

export interface ExperienceRunnerDeps {
  run?: ExperienceCommandRunner
}

export function createExperienceRunner(
  repoRoot: string,
  agentHome: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: ExperienceRunnerDeps = {},
): ExperienceRunner {
  const run = deps.run ?? runCommand
  return async (): Promise<ExperienceRun> => {
    const target = readExperienceUrl(agentHome, env)
    if (target === undefined) {
      return {
        ok: false,
        reason: `set ${EXPERIENCE_URL_ENV} or ${EXPERIENCE_URL_KEY} in ~/.ctrl/config.json to run the experience script before an auto-merge`,
      }
    }
    let out: string
    try {
      out = mkdtempSync(join(tmpdir(), "ctrl-experience-"))
    } catch (error) {
      return { ok: false, reason: `could not create the experience output dir: ${errorMessage(error)}` }
    }
    try {
      const result = await run(
        process.execPath,
        [join(repoRoot, EXPERIENCE_SCRIPT), "--url", target.url, "--out", out],
        { cwd: repoRoot, timeoutMs: EXPERIENCE_TIMEOUT_MS },
      )
      const output = [result.stdout, result.stderr]
        .map((part) => part.trim())
        .filter((part) => part !== "")
        .join("\n")
      if (result.timedOut) {
        const detail = output === "" ? "" : ` — ${clip(output, 300)}`
        return { ok: false, reason: `experience script timeout after ${EXPERIENCE_TIMEOUT_MS}ms${detail}` }
      }
      if (!result.ok) {
        const detail = output === "" ? `exit ${result.code ?? result.signal ?? "unknown"}` : output
        return { ok: false, reason: clip(detail, 300) }
      }
      const failing = experienceFailing(output)
      if (failing === undefined) return { ok: false, reason: `no failing count in: ${clip(output, 300)}` }
      if (failing > 0) return { ok: false, reason: `${failing} failing — ${clip(output, 300)}` }
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    } finally {
      try {
        rmSync(out, { recursive: true, force: true })
      } catch {}
    }
  }
}

function experienceFailing(output: string): number | undefined {
  const match = /(\d+)\s+failing/.exec(output)
  if (match === null) return undefined
  const value = Number.parseInt(match[1] as string, 10)
  return Number.isFinite(value) ? value : undefined
}

function clip(text: string, max = 500): string {
  const flat = text.trim()
  return flat.length <= max ? flat : flat.slice(0, max)
}
