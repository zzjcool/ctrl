import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { gunzipSync, gzipSync } from "node:zlib"

export const EVENTS_ARCHIVE_DIR = "events-archive"

export const EVENTS_ARCHIVE_VERSION = 1

export const EVENTS_ARCHIVE_KEEP_DAYS = 90

export const EVENTS_ARCHIVE_KEEP_ROWS = 20_000

export const EVENTS_ARCHIVE_META_KEY = "events_archive_watermark"

export const EVENTS_ARCHIVE_SUFFIX = ".jsonl.gz"

export const EVENTS_ARCHIVE_MANIFEST_SUFFIX = ".manifest.json"

export const EVENTS_ARCHIVE_CACHE_LIMIT = 3

export const EVENTS_ARCHIVE_RESTORE_COMMAND =
  "node --experimental-strip-types src/tools/archive-events.ts --home <agentHome> --restore <archive>"

export interface EventsArchivePolicy {
  keepDays: number
  keepRows: number
  now: Date
}

export function resolveEventsArchivePolicy(input: Partial<EventsArchivePolicy> = {}): EventsArchivePolicy {
  const keepDays = Number.isFinite(input.keepDays) ? Math.max(1, Math.trunc(input.keepDays as number)) : EVENTS_ARCHIVE_KEEP_DAYS
  const keepRows = Number.isFinite(input.keepRows) ? Math.max(1, Math.trunc(input.keepRows as number)) : EVENTS_ARCHIVE_KEEP_ROWS
  return { keepDays, keepRows, now: input.now ?? new Date() }
}

export interface EventPoint {
  seq: number
  ts: string
}

export interface ArchiveCut {
  seqFrom: number
  seqTo: number
  rows: number
  byAge: number
  byCount: number
  reason: string
}

export const EMPTY_CUT: ArchiveCut = {
  seqFrom: 0,
  seqTo: -1,
  rows: 0,
  byAge: 0,
  byCount: 0,
  reason: "nothing to archive",
}

export interface ArchiveEvent {
  sessionId: string
  seq: number
  id: string
  ts: string
  type: string
  dataJson: string
}

export interface ArchiveChunk {
  sessionId: string
  seq: number
  chunk: number
  body: string
}

export interface EventsArchivePlan {
  sessionId: string
  cut: ArchiveCut
  events: ArchiveEvent[]
}

export interface EventsArchiveManifest {
  version: number
  agentHome: string
  sessionId: string
  seqFrom: number
  seqTo: number
  rows: number
  chunks: number
  bytes: number
  fileBytes: number
  sha256: string
  fileSha256: string
  createdAt: string
  policy: { keepDays: number; keepRows: number; reason: string }
  archivePath: string
  manifestPath: string
  restore: string
}

export interface ArchivedHit {
  seq: number
  ts: string
  type: string
  body: string
  score: number
}

export function eventsArchiveDir(agentHome: string): string {
  return join(agentHome, EVENTS_ARCHIVE_DIR)
}

export function archiveFileName(seqFrom: number, seqTo: number): string {
  return `${padSeq(seqFrom)}-${padSeq(seqTo)}${EVENTS_ARCHIVE_SUFFIX}`
}

export function padSeq(seq: number): string {
  return String(Math.max(0, Math.trunc(seq))).padStart(10, "0")
}

export function sha256Hex(payload: Buffer): string {
  return createHash("sha256").update(payload).digest("hex")
}

export function planArchiveCut(points: readonly EventPoint[], policy: EventsArchivePolicy): ArchiveCut {
  if (points.length === 0) return { ...EMPTY_CUT }
  const countIndex = points.length - policy.keepRows - 1
  const byCount = countIndex >= 0 ? countIndex + 1 : 0
  const cutoff = policy.now.getTime() - policy.keepDays * 24 * 60 * 60_000
  const byAge = ageBoundary(points, cutoff)
  const rows = Math.max(byAge, byCount)
  if (rows <= 0) return { ...EMPTY_CUT, reason: `keeps every row: ${points.length} rows are inside ${policy.keepDays} days and ${policy.keepRows} rows` }
  const seqTo = Math.trunc(points[rows - 1]?.seq ?? -1)
  return { seqFrom: Math.trunc(points[0]?.seq ?? 0), seqTo, rows, byAge, byCount, reason: cutReason(byAge, byCount, policy) }
}

function ageBoundary(points: readonly EventPoint[], cutoff: number): number {
  let rows = 0
  for (const point of points) {
    const at = Date.parse(point.ts)
    if (!Number.isFinite(at) || at >= cutoff) break
    rows += 1
  }
  return rows
}

function cutReason(byAge: number, byCount: number, policy: EventsArchivePolicy): string {
  const older = `${byAge} rows older than ${policy.keepDays} days`
  const newest = `${byCount} rows beyond the newest ${policy.keepRows}`
  if (byAge === 0) return newest
  if (byCount === 0) return older
  return `${older} and ${newest} (whichever reaches further)`
}

export function encodeArchivePayload(plan: EventsArchivePlan, createdAt: string): { payload: Buffer; sha256: string } {
  const lines: string[] = [
    JSON.stringify({
      kind: "header",
      version: EVENTS_ARCHIVE_VERSION,
      session: plan.sessionId,
      seqFrom: plan.cut.seqFrom,
      seqTo: plan.cut.seqTo,
      rows: plan.events.length,
      createdAt,
    }),
  ]
  for (const event of plan.events) {
    lines.push(
      JSON.stringify({
        kind: "event",
        session: event.sessionId,
        seq: event.seq,
        id: event.id,
        ts: event.ts,
        type: event.type,
        data_json: event.dataJson,
      }),
    )
  }
  const payload = Buffer.from(`${lines.join("\n")}\n`, "utf8")
  return { payload, sha256: sha256Hex(payload) }
}

export function encodeChunkLines(chunks: readonly ArchiveChunk[]): string[] {
  return chunks.map((chunk) =>
    JSON.stringify({ kind: "chunk", session: chunk.sessionId, seq: chunk.seq, chunk: chunk.chunk, body: chunk.body }),
  )
}

export function buildArchivePayload(plan: EventsArchivePlan, chunks: readonly ArchiveChunk[], createdAt: string): { payload: Buffer; sha256: string } {
  const encoded = encodeArchivePayload(plan, createdAt)
  if (chunks.length === 0) return encoded
  const body = encoded.payload.subarray(0, encoded.payload.length - 1).toString("utf8")
  const payload = Buffer.from(`${body}\n${encodeChunkLines(chunks).join("\n")}\n`, "utf8")
  return { payload, sha256: sha256Hex(payload) }
}

export interface WriteArchiveResult {
  manifest: EventsArchiveManifest
  payload: Buffer
}

export function writeEventsArchive(
  agentHome: string,
  plan: EventsArchivePlan,
  chunks: readonly ArchiveChunk[],
  policy: EventsArchivePolicy,
): WriteArchiveResult {
  const dir = eventsArchiveDir(agentHome)
  mkdirSync(dir, { recursive: true })
  const createdAt = new Date().toISOString()
  const name = archiveFileName(plan.cut.seqFrom, plan.cut.seqTo)
  const file = join(dir, name)
  const { payload, sha256 } = buildArchivePayload(plan, chunks, createdAt)
  const compressed = gzipSync(payload, { level: 9 })
  const partial = `${file}.partial`
  writeFileSync(partial, compressed)
  renameSync(partial, file)
  const manifest: EventsArchiveManifest = {
    version: EVENTS_ARCHIVE_VERSION,
    agentHome,
    sessionId: plan.sessionId,
    seqFrom: plan.cut.seqFrom,
    seqTo: plan.cut.seqTo,
    rows: plan.events.length,
    chunks: chunks.length,
    bytes: payload.length,
    fileBytes: statSync(file).size,
    sha256,
    fileSha256: sha256Hex(compressed),
    createdAt,
    policy: { keepDays: policy.keepDays, keepRows: policy.keepRows, reason: plan.cut.reason },
    archivePath: join(EVENTS_ARCHIVE_DIR, name),
    manifestPath: join(EVENTS_ARCHIVE_DIR, `${name.slice(0, -EVENTS_ARCHIVE_SUFFIX.length)}${EVENTS_ARCHIVE_MANIFEST_SUFFIX}`),
    restore: EVENTS_ARCHIVE_RESTORE_COMMAND,
  }
  writeFileSync(join(dir, manifestNameOf(name)), `${JSON.stringify(manifest, null, 2)}\n`)
  try {
    verifyEventsArchive(agentHome, name, sha256, plan.events.length)
  } catch (error) {
    rmSync(file, { force: true })
    rmSync(join(dir, manifestNameOf(name)), { force: true })
    throw error
  }
  cache.delete(file)
  return { manifest, payload }
}

export function manifestNameOf(archiveName: string): string {
  const base = archiveName.endsWith(EVENTS_ARCHIVE_SUFFIX)
    ? archiveName.slice(0, -EVENTS_ARCHIVE_SUFFIX.length)
    : archiveName
  return `${base}${EVENTS_ARCHIVE_MANIFEST_SUFFIX}`
}

export interface ArchiveContent {
  manifest: EventsArchiveManifest
  events: ArchiveEvent[]
  chunks: ArchiveChunk[]
}

export function verifyEventsArchive(agentHome: string, archiveName: string, sha256: string, rows: number): void {
  const dir = eventsArchiveDir(agentHome)
  const payload = gunzipSync(readFileSync(join(dir, archiveName)))
  const actual = sha256Hex(payload)
  if (actual !== sha256) throw new Error(`archive ${archiveName} checksum mismatch: expected ${sha256}, got ${actual}`)
  const counted = countKind(payload, '"kind":"event"')
  if (counted !== rows) throw new Error(`archive ${archiveName} holds ${counted} events, expected ${rows}`)
}

function countKind(payload: Buffer, needle: string): number {
  let count = 0
  let at = payload.indexOf(needle)
  while (at >= 0) {
    count += 1
    at = payload.indexOf(needle, at + needle.length)
  }
  return count
}

const cache = new Map<string, ArchiveContent>()

export function readEventsArchive(agentHome: string, archiveName: string): ArchiveContent {
  const dir = eventsArchiveDir(agentHome)
  const file = join(dir, archiveName)
  const cached = cache.get(file)
  if (cached !== undefined) return cached
  const manifest = readManifest(agentHome, archiveName)
  const payload = gunzipSync(readFileSync(file))
  const actual = sha256Hex(payload)
  if (actual !== manifest.sha256) throw new Error(`archive ${archiveName} checksum mismatch: expected ${manifest.sha256}, got ${actual}`)
  const parsed = parseArchiveText(payload.toString("utf8"))
  const content: ArchiveContent = { manifest, ...parsed }
  if (cache.size >= EVENTS_ARCHIVE_CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (oldest.done !== true) cache.delete(oldest.value)
  }
  cache.set(file, content)
  return content
}

export function parseArchiveText(text: string): { events: ArchiveEvent[]; chunks: ArchiveChunk[] } {
  const events: ArchiveEvent[] = []
  const chunks: ArchiveChunk[] = []
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    const record = parseRecord(line)
    if (record === undefined) continue
    if (record.kind === "event") events.push(toArchiveEvent(record))
    else if (record.kind === "chunk") chunks.push(toArchiveChunk(record))
  }
  return { events, chunks }
}

function parseRecord(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function toArchiveEvent(record: Record<string, unknown>): ArchiveEvent {
  return {
    sessionId: String(record.session ?? ""),
    seq: Math.trunc(Number(record.seq) || 0),
    id: String(record.id ?? ""),
    ts: String(record.ts ?? ""),
    type: String(record.type ?? ""),
    dataJson: String(record.data_json ?? ""),
  }
}

function toArchiveChunk(record: Record<string, unknown>): ArchiveChunk {
  return {
    sessionId: String(record.session ?? ""),
    seq: Math.trunc(Number(record.seq) || 0),
    chunk: Math.trunc(Number(record.chunk) || 0),
    body: String(record.body ?? ""),
  }
}

export function readManifest(agentHome: string, archiveName: string): EventsArchiveManifest {
  const file = join(eventsArchiveDir(agentHome), manifestNameOf(archiveName))
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
  const record = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {}
  return {
    version: Math.trunc(Number(record.version) || EVENTS_ARCHIVE_VERSION),
    agentHome: String(record.agentHome ?? agentHome),
    sessionId: String(record.sessionId ?? ""),
    seqFrom: Math.trunc(Number(record.seqFrom) || 0),
    seqTo: Math.trunc(Number(record.seqTo) || 0),
    rows: Math.trunc(Number(record.rows) || 0),
    chunks: Math.trunc(Number(record.chunks) || 0),
    bytes: Math.trunc(Number(record.bytes) || 0),
    fileBytes: Math.trunc(Number(record.fileBytes) || 0),
    sha256: String(record.sha256 ?? ""),
    fileSha256: String(record.fileSha256 ?? ""),
    createdAt: String(record.createdAt ?? ""),
    policy: readManifestPolicy(record.policy),
    archivePath: String(record.archivePath ?? ""),
    manifestPath: String(record.manifestPath ?? ""),
    restore: String(record.restore ?? EVENTS_ARCHIVE_RESTORE_COMMAND),
  }
}

function readManifestPolicy(value: unknown): EventsArchiveManifest["policy"] {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  return {
    keepDays: Math.trunc(Number(record.keepDays) || EVENTS_ARCHIVE_KEEP_DAYS),
    keepRows: Math.trunc(Number(record.keepRows) || EVENTS_ARCHIVE_KEEP_ROWS),
    reason: String(record.reason ?? ""),
  }
}

export function listEventsArchives(agentHome: string): EventsArchiveManifest[] {
  const dir = eventsArchiveDir(agentHome)
  if (!existsSync(dir)) return []
  const found: EventsArchiveManifest[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(EVENTS_ARCHIVE_SUFFIX)) continue
    try {
      found.push(readManifest(agentHome, name))
    } catch {
      continue
    }
  }
  return found.sort((left, right) => right.seqFrom - left.seqFrom)
}

export function searchArchivedEvents(
  agentHome: string,
  query: string,
  opts: { limit?: number; beforeSeq?: number } = {},
): ArchivedHit[] {
  const needle = query.trim().toLowerCase()
  if (needle === "") return []
  const terms = needle.split(/\s+/).filter((term) => term !== "")
  const limit = Math.max(1, Math.trunc(opts.limit ?? 8))
  const hits: ArchivedHit[] = []
  for (const manifest of listEventsArchives(agentHome)) {
    const name = manifest.archivePath.split("/").pop() ?? ""
    let content: ArchiveContent
    try {
      content = readEventsArchive(agentHome, name)
    } catch {
      continue
    }
    collectArchiveHits(content, needle, terms, opts.beforeSeq, limit, hits)
    if (hits.length >= limit) break
  }
  return hits.slice(0, limit)
}

function collectArchiveHits(
  content: ArchiveContent,
  needle: string,
  terms: string[],
  beforeSeq: number | undefined,
  limit: number,
  hits: ArchivedHit[],
): void {
  const events = new Map<number, ArchiveEvent>()
  for (const event of content.events) events.set(event.seq, event)
  const seen = new Set<number>()
  for (let index = content.chunks.length - 1; index >= 0; index -= 1) {
    const chunk = content.chunks[index]
    if (chunk === undefined) continue
    if (hits.length >= limit) return
    if (beforeSeq !== undefined && chunk.seq >= beforeSeq) continue
    if (seen.has(chunk.seq)) continue
    const lowered = chunk.body.toLowerCase()
    if (!lowered.includes(needle) && !(terms.length > 1 && terms.every((term) => lowered.includes(term)))) continue
    const event = events.get(chunk.seq)
    seen.add(chunk.seq)
    hits.push({
      seq: chunk.seq,
      ts: event?.ts ?? "",
      type: event?.type ?? "",
      body: archiveSnippet(chunk.body, needle, 400),
      score: 1_000_000,
    })
  }
}

export function archiveSnippet(body: string, needle: string, limit: number): string {
  const points = Array.from(body)
  if (points.length <= limit) return body
  const at = needle === "" ? -1 : body.toLowerCase().indexOf(needle)
  const start = at < 0 ? 0 : Math.max(0, Math.min(Array.from(body.slice(0, at)).length - 120, points.length - limit))
  const head = start > 0 ? "…" : ""
  const room = Math.max(1, limit - head.length - 1)
  const slice = points.slice(start, start + room).join("")
  const tail = start + room < points.length ? "…" : ""
  return `${head}${slice}${tail}`
}

export function memoryArchiveWatermark(db: DatabaseSync): number {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(EVENTS_ARCHIVE_META_KEY)
    const value = Number(row?.value)
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : -1
  } catch {
    return -1
  }
}

export function writeMemoryArchiveWatermark(db: DatabaseSync, seq: number): void {
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(EVENTS_ARCHIVE_META_KEY, String(Math.trunc(seq)))
}
