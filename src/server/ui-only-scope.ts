import type { DiffEntry } from "../selfedit/apply.ts"

export const UI_ONLY_PREFIXES = ["src/web/public/", "tests/"]

export const UI_ONLY_DESCRIPTION = "src/web/public/** and tests/**"

export interface ScopeCheck {
  ok: boolean
  reason?: string
}

export function withinUiOnly(file: string): boolean {
  return UI_ONLY_PREFIXES.some((prefix) => file.startsWith(prefix))
}

export function uiOnlyScope(entries: DiffEntry[]): ScopeCheck {
  if (entries.length === 0) return { ok: false, reason: "no changes" }
  for (const entry of entries) {
    for (const file of [entry.from, entry.to]) {
      if (file === "") continue
      if (!withinUiOnly(file)) return { ok: false, reason: `touches ${file} outside ${UI_ONLY_DESCRIPTION}` }
    }
  }
  return { ok: true }
}
