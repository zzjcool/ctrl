import type { ArgIssue, ArgIssueKind } from "./arg-check.ts"

export const ARG_ISSUE_KINDS: readonly ArgIssueKind[] = ["unknown-key", "missing-required", "type", "enum"]

export interface ArgCheckToolStats {
  calls: number
  warned: number
  issues: Record<ArgIssueKind, number>
}

export interface ArgCheckStats {
  uptimeMs: number
  calls: number
  warned: number
  warnRate: number
  issues: Record<ArgIssueKind, number>
  tools: Record<string, ArgCheckToolStats>
}

const startedAt = Date.now()

const byTool = new Map<string, ArgCheckToolStats>()

const totals = emptyIssues()

let calls = 0
let warned = 0

function emptyIssues(): Record<ArgIssueKind, number> {
  return { "unknown-key": 0, "missing-required": 0, "type": 0, "enum": 0 }
}

function newToolStats(): ArgCheckToolStats {
  return { calls: 0, warned: 0, issues: emptyIssues() }
}

export function recordArgCheck(tool: string, found: readonly ArgIssue[]): void {
  calls += 1
  if (found.length > 0) warned += 1
  const stats = byTool.get(tool) ?? newToolStats()
  stats.calls += 1
  if (found.length > 0) stats.warned += 1
  for (const entry of found) {
    totals[entry.kind] += 1
    stats.issues[entry.kind] += 1
  }
  byTool.set(tool, stats)
}

export function argCheckStats(): ArgCheckStats {
  const tools: Record<string, ArgCheckToolStats> = {}
  for (const [name, stats] of byTool) {
    tools[name] = { calls: stats.calls, warned: stats.warned, issues: { ...stats.issues } }
  }
  return {
    uptimeMs: Date.now() - startedAt,
    calls,
    warned,
    warnRate: calls === 0 ? 0 : Math.round((warned / calls) * 10_000) / 10_000,
    issues: { ...totals },
    tools,
  }
}

export function __resetArgCheckStatsForTests(): void {
  byTool.clear()
  calls = 0
  warned = 0
  for (const kind of ARG_ISSUE_KINDS) totals[kind] = 0
}
