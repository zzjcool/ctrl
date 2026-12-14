import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { isProcessAlive, readAgentLock } from "../server/agent-lock.ts"
import { AGENT_FILENAME, agentHome } from "../server/agents.ts"
import { errorMessage, utcStamp } from "../shared/strings.ts"
import { archiveBytes, archiveMembers, extractArchive, fileMembers } from "./archive.ts"
import { inspectHome } from "./inspect.ts"
import { DURABLE_DIR, isBackupEntry, isRuntimeTempName } from "./plan.ts"

export type RestoreRefusal = "busy" | "not-empty" | "invalid-archive"

export class RestoreRefused extends Error {
  readonly kind: RestoreRefusal

  constructor(kind: RestoreRefusal, message: string) {
    super(message)
    this.name = "RestoreRefused"
    this.kind = kind
  }
}

export interface RestoreOptions {
  root: string
  agent: string
  archive: string
  force?: boolean
  now?: Date
}

export interface RestoreResult {
  agent: string
  home: string
  archive: string
  bytes: number
  files: number
  events: number
  replaced: boolean
  sqlite: string[]
}

export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
  const home = agentHome(options.root, options.agent)
  const archive = resolve(options.archive)
  if (!existsSync(archive)) throw new RestoreRefused("invalid-archive", `no archive at ${archive}`)
  assertIdle(home, options.agent)
  const replaced = existsSync(home) && readdirSync(home).length > 0
  if (replaced && options.force !== true) {
    throw new RestoreRefused("not-empty", `${home} is not empty — pass --force to replace it`)
  }
  const members = await listing(archive)
  const problems = memberProblems(members)
  if (problems.length > 0) throw new RestoreRefused("invalid-archive", `${archive}: ${problems.join("; ")}`)
  mkdirSync(dirname(home), { recursive: true })
  const stage = mkdtempSync(join(dirname(home), ".restore-"))
  try {
    try {
      await extractArchive(archive, stage)
    } catch (error) {
      throw new RestoreRefused("invalid-archive", `${archive}: ${errorMessage(error)}`)
    }
    const inspection = inspectHome(stage)
    if (inspection.issues.length > 0) {
      throw new RestoreRefused("invalid-archive", `${archive}: ${inspection.issues.slice(0, 5).join("; ")}`)
    }
    swapHome(home, stage, replaced, options.now ?? new Date())
    return {
      agent: options.agent,
      home,
      archive,
      bytes: archiveBytes(archive),
      files: fileMembers(members).length,
      events: inspection.events,
      replaced,
      sqlite: inspection.sqlite,
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

async function listing(archive: string): Promise<string[]> {
  try {
    return await archiveMembers(archive)
  } catch (error) {
    throw new RestoreRefused("invalid-archive", `${archive}: ${errorMessage(error)}`)
  }
}

function assertIdle(home: string, agent: string): void {
  const holder = readAgentLock(home)
  if (holder === undefined || !isProcessAlive(holder.pid, holder.bootId)) return
  throw new RestoreRefused(
    "busy",
    `agent ${agent} is held by ${holder.owner} (pid ${holder.pid}, started ${holder.startedAt || "unknown"}) — stop it before restoring`,
  )
}

function memberProblems(members: readonly string[]): string[] {
  const problems: string[] = []
  for (const member of members) {
    const name = normalizeMember(member)
    if (name === "") continue
    const parts = name.split("/")
    if (name.startsWith("/") || parts.includes("..")) {
      problems.push(`${name}: escapes the agent home`)
      continue
    }
    const top = parts[0] ?? ""
    if (top === DURABLE_DIR) {
      problems.push(`${name}: durable/ is rebuilt from the log and may not be restored`)
      continue
    }
    if (isRuntimeTempName(name)) {
      problems.push(`${name}: runtime file may not be restored`)
      continue
    }
    if (!isBackupEntry(top)) problems.push(`${name}: not part of a backup`)
  }
  if (!members.some((member) => normalizeMember(member) === AGENT_FILENAME)) {
    problems.push(`${AGENT_FILENAME}: missing`)
  }
  return problems
}

function normalizeMember(member: string): string {
  let name = member.endsWith("/") ? member.slice(0, -1) : member
  while (name.startsWith("./")) name = name.slice(2)
  return name === "." ? "" : name
}

function swapHome(home: string, stage: string, replaced: boolean, now: Date): void {
  if (!replaced) {
    renameSync(stage, home)
    return
  }
  const aside = join(dirname(home), `.replaced-${utcStamp(now)}-${process.pid}`)
  renameSync(home, aside)
  try {
    renameSync(stage, home)
  } catch (error) {
    renameSync(aside, home)
    throw error
  }
  try {
    rmSync(aside, { recursive: true, force: true })
  } catch {}
}
