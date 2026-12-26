import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { snapshotDatabase } from "../memory/store-sqlite.ts"
import { resolveTmpDir } from "../shared/data-dirs.ts"
import { agentHome } from "../server/agents.ts"
import { archiveBytes, archiveMembers, fileMembers, writeArchive, type ArchiveGroup } from "./archive.ts"
import { countEventLines } from "./inspect.ts"
import { EVENTS_FILENAME, MEDIA_DIR, SESSIONS_DIR, SQLITE_FILES, defaultArchivePath, isRuntimeTempName, presentEntries } from "./plan.ts"

interface BackupOptions {
  root: string
  agent: string
  out?: string
  now?: Date
}

export interface BackupResult {
  agent: string
  home: string
  archive: string
  bytes: number
  files: number
  events: number
  snapshots: string[]
}

export async function createBackup(options: BackupOptions): Promise<BackupResult> {
  const home = agentHome(options.root, options.agent)
  if (!existsSync(home)) throw new Error(`no agent ${options.agent} in ${options.root}`)
  const archive =
    options.out !== undefined
      ? resolve(options.out)
      : defaultArchivePath(options.root, options.agent, options.now ?? new Date())
  mkdirSync(dirname(archive), { recursive: true })
  const stage = mkdtempSync(join(resolveTmpDir(), "ctrl-backup-"))
  try {
    const snapshots = SQLITE_FILES.filter((name) => existsSync(join(home, name)))
    const staged = stagedEntries(home, stage)
    const groups: ArchiveGroup[] = [{ dir: stage, names: staged }]
    if (existsSync(join(home, MEDIA_DIR))) groups.push({ dir: home, names: [MEDIA_DIR] })
    await writeArchive(archive, groups)
    try {
      chmodSync(archive, 0o600)
    } catch {}
    const members = await archiveMembers(archive)
    return {
      agent: options.agent,
      home,
      archive,
      bytes: archiveBytes(archive),
      files: fileMembers(members).length,
      events: countEventLines(stage),
      snapshots: [...snapshots],
    }
  } catch (error) {
    rmSync(archive, { force: true })
    throw error
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

function stagedEntries(home: string, stage: string): string[] {
  const staged: string[] = []
  for (const name of presentEntries(home)) {
    if (name === MEDIA_DIR) continue
    if (SQLITE_FILES.includes(name)) snapshotDatabase(join(home, name), join(stage, name))
    else cpSync(join(home, name), join(stage, name), { recursive: true, filter: (source) => !isRuntimeTempName(source) })
    staged.push(name)
  }
  trimTornTails(stage)
  return staged
}

function trimTornTails(stage: string): void {
  const dir = join(stage, SESSIONS_DIR)
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = join(dir, entry.name, EVENTS_FILENAME)
    if (!existsSync(file)) continue
    const raw = readFileSync(file, "utf8")
    if (raw === "" || raw.endsWith("\n")) continue
    writeFileSync(file, raw.slice(0, raw.lastIndexOf("\n") + 1))
  }
}
