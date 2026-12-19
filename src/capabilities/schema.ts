import type { DatabaseSync } from "node:sqlite"

export const CAPABILITIES_DDL = `
CREATE TABLE IF NOT EXISTS capabilities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('skill','mcp','extension')),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_json TEXT NOT NULL DEFAULT '{}',
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  validation_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(kind, name)
);

CREATE INDEX IF NOT EXISTS capabilities_kind_name ON capabilities(kind, name);
`

export function ensureCapabilitiesTable(db: DatabaseSync): void {
  db.exec(CAPABILITIES_DDL)
}
