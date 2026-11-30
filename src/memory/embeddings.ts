import type { DatabaseSync } from "node:sqlite"

export const EMBEDDING_URL_ENV = "CTRL_EMBEDDING_URL"
export const EMBEDDING_MODEL_ENV = "CTRL_EMBEDDING_MODEL"
export const EMBEDDING_KEY_ENV = "CTRL_EMBEDDING_API_KEY"
export const EMBEDDING_TIMEOUT_MS = 4_000
export const MAX_EMBEDDING_BATCH = 32
export const RRF_K = 60
export const MAX_EMBEDDING_ROWS = 2_000

export type EmbeddingBackend = "openai" | "ollama"

export interface EmbeddingConfig {
  url: string
  model: string
  apiKey?: string
  backend: EmbeddingBackend
  timeoutMs: number
}

export type Embedder = (texts: string[]) => Promise<number[][]>

export type QueryEmbedder = (text: string) => number[] | undefined

export interface EmbeddingVectorRow {
  memoryId: string
  vector: number[]
}

export function detectEmbeddingBackend(url: string): EmbeddingBackend {
  const lowered = url.toLowerCase()
  if (lowered.includes("/api/embeddings") || lowered.includes("/api/embed") || lowered.includes(":11434")) {
    return "ollama"
  }
  return "openai"
}

export function embeddingConfig(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig | undefined {
  const url = (env[EMBEDDING_URL_ENV] ?? "").trim()
  if (url === "") return undefined
  const backend = detectEmbeddingBackend(url)
  const configured = (env[EMBEDDING_MODEL_ENV] ?? "").trim()
  const model = configured !== "" ? configured : backend === "ollama" ? "nomic-embed-text" : "text-embedding-3-small"
  const key = (env[EMBEDDING_KEY_ENV] ?? "").trim()
  return {
    url,
    model,
    backend,
    timeoutMs: EMBEDDING_TIMEOUT_MS,
    ...(key !== "" ? { apiKey: key } : {}),
  }
}

export function embeddingEndpoint(config: EmbeddingConfig): string {
  const base = config.url.replace(/\/+$/, "")
  if (config.backend === "ollama") {
    if (base.endsWith("/api/embeddings") || base.endsWith("/api/embed") || base.endsWith("/embeddings")) return base
    return `${base}/api/embed`
  }
  if (base.endsWith("/embeddings")) return base
  return `${base}/embeddings`
}

export function parseEmbeddingResponse(backend: EmbeddingBackend, body: unknown): number[][] | undefined {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
  if (backend === "ollama") {
    const single = record.embedding
    if (Array.isArray(single)) {
      const vector = toVector(single)
      return vector.length === 0 ? undefined : [vector]
    }
    const many = record.embeddings
    if (Array.isArray(many)) {
      const vectors = many.map((entry) => (Array.isArray(entry) ? toVector(entry) : []))
      return vectors.length === 0 || vectors.some((vector) => vector.length === 0) ? undefined : vectors
    }
    if (Array.isArray(record.data)) return parseOpenAiData(record.data)
    return undefined
  }
  if (!Array.isArray(record.data)) return undefined
  return parseOpenAiData(record.data)
}

function parseOpenAiData(rows: unknown[]): number[][] | undefined {
  const vectors: number[][] = []
  for (const row of rows) {
    if (typeof row !== "object" || row === null) return undefined
    const embedding = (row as Record<string, unknown>).embedding
    if (!Array.isArray(embedding)) return undefined
    const vector = toVector(embedding)
    if (vector.length === 0) return undefined
    vectors.push(vector)
  }
  return vectors.length === 0 ? undefined : vectors
}

function toVector(values: unknown[]): number[] {
  const out: number[] = []
  for (const value of values) {
    const parsed = typeof value === "number" ? value : Number(value)
    if (!Number.isFinite(parsed)) return []
    out.push(parsed)
  }
  return out
}

export function createHttpEmbedder(config: EmbeddingConfig, fetchImpl: typeof fetch = fetch): Embedder {
  const endpoint = embeddingEndpoint(config)
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (config.apiKey !== undefined) headers.authorization = `Bearer ${config.apiKey}`
  const legacyOllama = endpoint.endsWith("/api/embeddings")
  return async (texts: string[]): Promise<number[][]> => {
    const out: number[][] = []
    if (texts.length === 0) return out
    if (legacyOllama) {
      for (const prompt of texts) {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ model: config.model, prompt }),
          signal: AbortSignal.timeout(config.timeoutMs),
        })
        if (response.ok !== true) throw new Error(`embedding request failed: ${response.status}`)
        const parsed = parseEmbeddingResponse(config.backend, await response.json())
        if (parsed === undefined || parsed.length !== 1) {
          throw new Error("embedding response did not match the request")
        }
        out.push(parsed[0]!)
      }
      return out
    }
    for (let start = 0; start < texts.length; start += MAX_EMBEDDING_BATCH) {
      const batch = texts.slice(start, start + MAX_EMBEDDING_BATCH)
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: config.model, input: batch }),
        signal: AbortSignal.timeout(config.timeoutMs),
      })
      if (response.ok !== true) throw new Error(`embedding request failed: ${response.status}`)
      const parsed = parseEmbeddingResponse(config.backend, await response.json())
      if (parsed === undefined || parsed.length !== batch.length) {
        throw new Error("embedding response did not match the request")
      }
      out.push(...parsed)
    }
    return out
  }
}

export async function embedSafely(embedder: Embedder | undefined, texts: string[]): Promise<number[][] | undefined> {
  if (embedder === undefined || texts.length === 0) return undefined
  try {
    const vectors = await embedder(texts)
    return vectors.length === texts.length ? vectors : undefined
  } catch {
    return undefined
  }
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    dot += a * b
    leftNorm += a * a
    rightNorm += b * b
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

export function float32ToBlob(vector: readonly number[]): Uint8Array {
  const floats = Float32Array.from(vector)
  return new Uint8Array(floats.buffer.slice(0))
}

export function blobToFloat32(blob: Uint8Array): number[] {
  if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return []
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return Array.from(new Float32Array(copy.buffer))
}

export function rrfScore(rankBm25: number, rankVec: number, k: number = RRF_K): number {
  const lexical = 1 / (k + Math.max(1, rankBm25))
  const vector = 1 / (k + Math.max(1, rankVec))
  return lexical + vector
}

export function saveEmbedding(
  db: DatabaseSync,
  memoryId: string,
  model: string,
  vector: readonly number[],
  now: Date = new Date(),
): boolean {
  if (memoryId === "" || vector.length === 0) return false
  try {
    db.prepare(
      "INSERT INTO memory_embeddings(memory_id, model, dim, vector, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(memory_id) DO UPDATE SET model=excluded.model, dim=excluded.dim, " +
        "vector=excluded.vector, updated_at=excluded.updated_at",
    ).run(memoryId, model, vector.length, float32ToBlob(vector), now.toISOString())
    return true
  } catch {
    return false
  }
}

export function loadEmbeddings(
  db: DatabaseSync,
  memoryIds?: readonly string[],
  model?: string,
): Map<string, number[]> {
  const found = new Map<string, number[]>()
  try {
    if (memoryIds !== undefined && memoryIds.length === 0) return found
    const rows =
      memoryIds === undefined
        ? model !== undefined && model !== ""
          ? db
              .prepare(
                "SELECT e.memory_id, e.vector FROM memory_embeddings e " +
                  "JOIN memories m ON m.id = e.memory_id " +
                  "WHERE m.superseded_by IS NULL AND e.model = ? ORDER BY e.updated_at DESC LIMIT ?",
              )
              .all(model, MAX_EMBEDDING_ROWS)
          : db
              .prepare(
                "SELECT e.memory_id, e.vector FROM memory_embeddings e " +
                  "JOIN memories m ON m.id = e.memory_id " +
                  "WHERE m.superseded_by IS NULL ORDER BY e.updated_at DESC LIMIT ?",
              )
              .all(MAX_EMBEDDING_ROWS)
        : db
            .prepare(
              `SELECT memory_id, vector FROM memory_embeddings WHERE memory_id IN (${memoryIds
                .map(() => "?")
                .join(", ")})` + (model !== undefined && model !== "" ? " AND model = ?" : ""),
            )
            .all(...memoryIds, ...(model !== undefined && model !== "" ? [model] : []))
    for (const row of rows as Array<Record<string, unknown>>) {
      const id = typeof row.memory_id === "string" ? row.memory_id : undefined
      const blob = row.vector instanceof Uint8Array ? row.vector : undefined
      if (id === undefined || blob === undefined) continue
      const vector = blobToFloat32(blob)
      if (vector.length > 0) found.set(id, vector)
    }
  } catch {
    return new Map()
  }
  return found
}

export function deleteEmbedding(db: DatabaseSync, memoryId: string): void {
  if (memoryId === "") return
  try {
    db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(memoryId)
  } catch {

  }
}

export function missingEmbeddingRows(
  db: DatabaseSync,
  rows: Array<{ id: string; text: string }>,
  model: string,
): Array<{ id: string; text: string }> {
  const have = new Set<string>()
  try {
    for (const row of db.prepare("SELECT memory_id FROM memory_embeddings WHERE model = ?").all(model) as Array<
      Record<string, unknown>
    >) {
      const id = typeof row.memory_id === "string" ? row.memory_id : undefined
      if (id !== undefined) have.add(id)
    }
  } catch {
    return []
  }
  return rows.filter((row) => !have.has(row.id)).slice(0, MAX_EMBEDDING_ROWS)
}

export async function indexMemoryEmbeddings(
  db: DatabaseSync,
  rows: Array<{ id: string; text: string }>,
  opts: { embedder: Embedder; model: string; now?: Date; limit?: number },
): Promise<number> {
  const limit = Math.max(1, Math.floor(opts.limit ?? MAX_EMBEDDING_BATCH * 4))
  const pending = missingEmbeddingRows(db, rows, opts.model).slice(0, limit)
  if (pending.length === 0) return 0
  const vectors = await embedSafely(opts.embedder, pending.map((row) => row.text))
  if (vectors === undefined) return 0
  let written = 0
  const now = opts.now ?? new Date()
  for (let index = 0; index < pending.length; index += 1) {
    const vector = vectors[index] ?? []
    if (saveEmbedding(db, pending[index]!.id, opts.model, vector, now)) written += 1
  }
  return written
}

export function createCachedQueryEmbedder(embed: (text: string) => number[] | undefined): QueryEmbedder {
  const cache = new Map<string, number[]>()
  return (text: string): number[] | undefined => {
    const key = text.trim()
    if (key === "") return undefined
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const fresh = embed(key)
    if (fresh === undefined) return undefined
    if (cache.size >= 256) cache.clear()
    cache.set(key, fresh)
    return fresh
  }
}
