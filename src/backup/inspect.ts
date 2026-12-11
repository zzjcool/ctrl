import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { isSessionEventShape } from "../kernel/events/schema.ts"
import { integrityIssues } from "../memory/store-sqlite.ts"
import { AGENT_FILENAME, readAgentMeta } from "../server/agents.ts"
import { errorMessage } from "../shared/strings.ts"
import { EVENTS_FILENAME, SESSIONS_DIR, SQLITE_FILES } from "./plan.ts"

export interface HomeInspection {
  events: number
  sessions: number
  sqlite: string[]
  issues: string[]
}

export function countEventLines(home: string): number {
  let total = 0
  for (const file of sessionEventFiles(home)) total += readEventLines(file, [])
  return total
}

export function inspectHome(home: string): HomeInspection {
  const issues: string[] = []
  verifyAgentMeta(home, issues)
  const files = sessionEventFiles(home)
  let events = 0
  for (const file of files) events += readEventLines(file, issues)
  const sqlite: string[] = []
  for (const name of SQLITE_FILES) verifySqlite(join(home, name), name, issues, sqlite)
  return { events, sessions: files.length, sqlite, issues }
}

function verifyAgentMeta(home: string, issues: string[]): void {
  const file = join(home, AGENT_FILENAME)
  if (!existsSync(file)) {
    issues.push(`${AGENT_FILENAME}: missing`)
    return
  }
  try {
    if (readAgentMeta(home) === undefined) issues.push(`${AGENT_FILENAME}: not an agent record`)
  } catch (error) {
    issues.push(`${AGENT_FILENAME}: ${errorMessage(error)}`)
  }
}

function sessionEventFiles(home: string): string[] {
  const dir = join(home, SESSIONS_DIR)
  if (!existsSync(dir)) return []
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = join(dir, entry.name, EVENTS_FILENAME)
    if (existsSync(file)) files.push(file)
  }
  return files.sort()
}

function readEventLines(file: string, issues: string[]): number {
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    issues.push(`${file}: ${errorMessage(error)}`)
    return 0
  }
  let rows = 0
  const lines = raw.split("\n")
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? ""
    if (line === "") continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (!isSessionEventShape(parsed)) {
        issues.push(`${file}:${index + 1}: not a session event`)
        continue
      }
      rows += 1
    } catch (error) {
      const reason = error instanceof SyntaxError ? "not json" : errorMessage(error)
      issues.push(`${file}:${index + 1}: ${reason}`)
    }
  }
  return rows
}

function verifySqlite(file: string, name: string, issues: string[], present: string[]): void {
  if (!existsSync(file)) return
  present.push(name)
  let rows: string[]
  try {
    rows = integrityIssues(file)
  } catch (error) {
    issues.push(`${name}: ${errorMessage(error)}`)
    return
  }
  const bad = rows.filter((row) => row !== "ok")
  if (bad.length > 0) issues.push(`${name}: ${bad.join("; ")}`)
}
