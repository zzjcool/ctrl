import { existsSync, writeFileSync } from "node:fs"

export function appendNote(logFile: string, note: string): void {
  if (!existsSync(logFile)) return
  try {
    writeFileSync(logFile, `${note}\n`, { encoding: "utf8", flag: "a" })
  } catch {

  }
}
