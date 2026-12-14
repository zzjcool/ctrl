import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocus } from "../../src/memory/focus.ts"

const SEEDED_FOCUS_ID = "foc-seeded-doing"

export function seedDoingFocus(agentHome: string, text: string): void {
  const db = openMemoryDb(memoryDbPath(agentHome))
  try {
    if (getFocus(db, SEEDED_FOCUS_ID) === undefined) {
      upsertFocus(db, { id: SEEDED_FOCUS_ID, text, title: text, state: "review", why: "没有可机器执行的检查，等你核实是否真正完成" })
    }
  } finally {
    db.close()
  }
}

export function seedUsage(agentHome: string, promptTokens: number, completionTokens: number): void {
  const db = openMemoryDb(memoryDbPath(agentHome))
  try {
    db.prepare(
      "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
    ).run("contract-seed", new Date().toISOString(), "dream", "fake-model", promptTokens, completionTokens, 5)
  } finally {
    db.close()
  }
}
