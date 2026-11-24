import { openMemoryDb } from "../../src/memory/db.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"

export function seedSettings(patch: Record<string, number>): void {
  const db = openMemoryDb(":memory:")
  try {
    setSettings(db, patch)
  } finally {
    db.close()
  }
}

export function resetSettings(): void {
  clearSettingsCache()
}
