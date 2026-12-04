export interface DreamEvent {
  seq: number
  type: string
  role: string
  text: string
}

export interface DreamMemoryDraft {
  text: string
  kind?: string
  tags?: string[]
  importance?: number
  sourceSeqs?: number[]
  supersedes?: string[]
}

export interface DreamBatch {
  events: DreamEvent[]

  fromSeq: number
  toSeq: number
  chars: number
}

export function extractJsonObject(text: string): string | undefined {
  if (typeof text !== "string") return undefined
  let body = text.trim()
  if (body === "") return undefined

  const fence = /```[a-zA-Z0-9_-]*\s*([\s\S]*?)```/.exec(body)
  if (fence !== null && typeof fence[1] === "string" && fence[1].trim() !== "") body = fence[1].trim()

  const start = body.indexOf("{")
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < body.length; index += 1) {
    const char = body[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{") depth += 1
    else if (char === "}") {
      depth -= 1
      if (depth === 0) return body.slice(start, index + 1)
    }
  }
  return undefined
}
