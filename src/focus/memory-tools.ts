import { join } from "node:path"
import type { ToolSpec } from "../engine/types.ts"
import type { MemoryIndex } from "../memory/index.ts"
import { createMemoryIndex } from "../memory/index.ts"
import { createRecallTool } from "../memory/recall.ts"
import { createSearchContextTool } from "../memory/search-context-tool.ts"
import { createSharedRememberTool, focusMemoryOrigin } from "../memory/shared-memory.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"

export interface FocusMemoryToolDeps {
  focusId: string
  memoryDb?: MemoryDb
  agentHome?: string
}

const searchIndexes = new Map<string, MemoryIndex>()

function sharedSearchIndex(agentHome: string): MemoryIndex {
  const existing = searchIndexes.get(agentHome)
  if (existing !== undefined) return existing
  const index = createMemoryIndex({
    agentHome,
    eventsFile: join(agentHome, "sessions", "main", "events.jsonl"),
  })
  searchIndexes.set(agentHome, index)
  return index
}

export function createFocusMemoryTools(deps: FocusMemoryToolDeps): ToolSpec[] {
  const search =
    deps.agentHome === undefined || deps.agentHome === ""
      ? createSearchContextTool({ unavailableReason: "focus has no agent home for the event index" })
      : createSearchContextTool({ index: sharedSearchIndex(deps.agentHome) })
  return [
    search,
    createRecallTool({ db: deps.memoryDb }),
    createSharedRememberTool({ db: deps.memoryDb, origin: focusMemoryOrigin(deps.focusId) }),
  ]
}
