import { join, resolve } from "node:path"
import { existsSync } from "node:fs"
import { resolveDataDir } from "../shared/data-dirs.ts"
import {
  applyEventsArchive,
  planEventsArchive,
  restoreEvents,
  searchWithArchives,
} from "../memory/events-archive-store.ts"
import { EVENTS_ARCHIVE_KEEP_DAYS, EVENTS_ARCHIVE_KEEP_ROWS, listEventsArchives } from "../memory/events-archive.ts"
import { createMemoryIndex } from "../memory/index.ts"

interface ArchiveArgs {
  home: string
  session: string | undefined
  keepDays: number
  keepRows: number
  apply: boolean
  restore: string | undefined
  search: string | undefined
  list: boolean
}

function agentsRoot(): string {
  return join(resolveDataDir({ env: process.env }).root, "agents")
}

export function parseArchiveArgs(argv: readonly string[]): ArchiveArgs {
  const args: ArchiveArgs = {
    home: "",
    session: undefined,
    keepDays: EVENTS_ARCHIVE_KEEP_DAYS,
    keepRows: EVENTS_ARCHIVE_KEEP_ROWS,
    apply: false,
    restore: undefined,
    search: undefined,
    list: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? ""
    const value = argv[index + 1]
    if (flag === "--home" && value !== undefined) {
      args.home = resolve(value)
      index += 1
      continue
    }
    if (flag === "--agent" && value !== undefined) {
      args.home = join(agentsRoot(), value)
      index += 1
      continue
    }
    if (flag === "--session" && value !== undefined) {
      args.session = value
      index += 1
      continue
    }
    if (flag === "--keep-days" && value !== undefined) {
      args.keepDays = positiveInt(value, args.keepDays)
      index += 1
      continue
    }
    if (flag === "--keep-rows" && value !== undefined) {
      args.keepRows = positiveInt(value, args.keepRows)
      index += 1
      continue
    }
    if (flag === "--restore" && value !== undefined) {
      args.restore = value
      index += 1
      continue
    }
    if (flag === "--search" && value !== undefined) {
      args.search = value
      index += 1
      continue
    }
    if (flag === "--apply") args.apply = true
    if (flag === "--list") args.list = true
  }
  return args
}

function positiveInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback
}

function describeAgentHome(args: ArchiveArgs): string {
  if (args.home !== "") return args.home
  return ""
}

interface ArchiveRunResult {
  ok: boolean
  mode: string
  report: unknown
}

function runArchiveTool(args: ArchiveArgs): ArchiveRunResult {
  const home = describeAgentHome(args)
  if (home === "") return { ok: false, mode: "help", report: usage() }
  if (!existsSync(home)) return { ok: false, mode: "missing-home", report: { home } }
  if (args.list) return { ok: true, mode: "list", report: listEventsArchives(home) }
  if (args.restore !== undefined) return { ok: true, mode: "restore", report: restoreEvents(home, args.restore) }
  if (args.search !== undefined) return { ok: true, mode: "search", report: searchArchive(home, args.search) }
  const policy = { keepDays: args.keepDays, keepRows: args.keepRows }
  const request = { agentHome: home, policy, ...(args.session !== undefined ? { sessionId: args.session } : {}) }
  if (args.apply) {
    const applied = applyEventsArchive(request)
    return { ok: applied.ok, mode: "apply", report: applied }
  }
  const planned = planEventsArchive(request)
  return { ok: planned.report.ok, mode: "dry-run", report: planned.report }
}

function searchArchive(home: string, query: string): unknown {
  const index = createMemoryIndex({ agentHome: home, eventsFile: join(home, "sessions", "main", "events.jsonl") })
  try {
    return searchWithArchives(index, query, { limit: 8 })
  } finally {
    index.close()
  }
}

export function usage(): Record<string, string> {
  return {
    usage: "node --experimental-strip-types src/tools/archive-events.ts --agent <name>|--home <path> [--dry-run|--apply] [--keep-days N] [--keep-rows N]",
    restore: "--restore <seqFrom-seqTo.jsonl.gz> replays one archive back into store.sqlite and memory.db",
    inspect: "--list shows every archive for the agent, --search <text> queries the archived tier",
    default: `the default keeps the newest ${EVENTS_ARCHIVE_KEEP_ROWS} rows inside ${EVENTS_ARCHIVE_KEEP_DAYS} days and only reports what would move`,
  }
}

function main(argv: readonly string[]): void {
  const result = runArchiveTool(parseArchiveArgs(argv))
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exitCode = result.ok ? 0 : 1
}

if (process.argv[1] !== undefined && process.argv[1].endsWith("archive-events.ts")) main(process.argv.slice(2))
