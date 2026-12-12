import type { DatabaseSync } from "node:sqlite"
import { META_PENDING_WAKE, readMeta } from "../memory/db.ts"
import { errorMessage } from "../shared/strings.ts"

export interface PendingWakeDeps {
  db: () => DatabaseSync | undefined

  deliver: (text: string) => boolean

  warn?: (message: string) => void
}

export function flushPendingWake(deps: PendingWakeDeps): boolean {
  const warn = deps.warn ?? ((message: string) => process.stderr.write(`ctrl: ${message}\n`))
  const db = deps.db()
  if (db === undefined) return false

  let text: string | undefined
  try {
    text = readMeta(db, META_PENDING_WAKE)
  } catch (error) {
    warn(`could not read the pending wake: ${errorMessage(error)}`)
    return false
  }
  const body = text === undefined ? "" : text.trim()
  if (body === "") return false

  let consumed = false
  try {
    consumed = deps.deliver(body)
  } catch (error) {
    warn(`the pending focus notice could not be written, keeping it for the next boot: ${errorMessage(error)}`)
    return false
  }
  if (!consumed) {
    warn("the pending focus notice was not written, keeping it for the next attempt")
    return false
  }

  try {
    db.prepare("DELETE FROM meta WHERE key = ?").run(META_PENDING_WAKE)
  } catch (error) {
    warn(`the pending focus notice was written but not cleared: ${errorMessage(error)}`)
  }
  return true
}
