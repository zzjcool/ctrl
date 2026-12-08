import { DEFAULT_MEMORY_EDGE_KIND, cleanEdgeKind } from "./edges.ts"
import { MAX_MEMORY_TAGS, MAX_MEMORY_TEXT, MEMORY_KINDS, isMemoryKind } from "./memories.ts"
import { PROFILE_PATCH_MAX_CHARS, PROFILE_PATCH_MODES, PROFILE_SECTIONS, isProfileSectionName, type ProfilePatchMode } from "./profile.ts"
import { asNumber, asString } from "./values.ts"

const COMPACTION_OP_NAMES = ["keep", "merge", "supersede", "retire", "edge", "promote"] as const
export type CompactionOpName = (typeof COMPACTION_OP_NAMES)[number]

export const COMPACTION_PROMOTE_TARGETS = ["profile", "agents_md"] as const
export type CompactionPromoteTarget = (typeof COMPACTION_PROMOTE_TARGETS)[number]

export interface OpKeep {
  op: "keep"
  ids: string[]
}

export interface OpMerge {
  op: "merge"
  ids: string[]
  into?: string
  text: string
  tags?: string[]
  importance?: number
}

export interface OpSupersede {
  op: "supersede"
  olds: string[]
  kind: string
  text: string
  tags?: string[]
  importance?: number
  evidence: string[]
}

export interface OpRetire {
  op: "retire"
  ids: string[]
  evidence: string[]
  note?: string
}

export interface OpEdge {
  op: "edge"
  from: string
  to: string
  kind: string
}

export interface OpPromote {
  op: "promote"
  target: CompactionPromoteTarget
  section?: string
  mode?: ProfilePatchMode
  text: string
  evidence: string[]
}

export type CompactionOpRequest = OpKeep | OpMerge | OpSupersede | OpRetire | OpEdge | OpPromote

function isCompactionOpName(value: unknown): value is CompactionOpName {
  return typeof value === "string" && (COMPACTION_OP_NAMES as readonly string[]).includes(value)
}

function cleanIdList(value: unknown, limit: number = 20): string[] {
  const raw = Array.isArray(value) ? value : []
  const out: string[] = []
  for (const entry of raw) {
    const id = typeof entry === "string" ? entry.trim() : ""
    if (id === "" || out.includes(id)) continue
    out.push(id)
    if (out.length >= limit) break
  }
  return out
}

export function foldTags(base: readonly string[], extra: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const tag of [...base, ...extra]) {
    const clean = typeof tag === "string" ? tag.trim().slice(0, 64) : ""
    if (clean === "" || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_MEMORY_TAGS) break
  }
  return out
}

export function parseCompactionOp<K extends CompactionOpName>(
  op: K,
  args: Record<string, unknown>,
): Extract<CompactionOpRequest, { op: K }> | { error: string } {
  const parsed = parseOpRequest(op, args)
  if ("error" in parsed) return parsed
  if (parsed.op !== op) return { error: `op ${parsed.op} cannot answer for ${op}` }
  return parsed as Extract<CompactionOpRequest, { op: K }>
}

export function parseOpRequest(op: unknown, args: Record<string, unknown>): CompactionOpRequest | { error: string } {
  if (!isCompactionOpName(op)) return { error: `unknown op ${JSON.stringify(op)}` }
  if (op === "keep") {
    const ids = cleanIdList(args.ids)
    return ids.length === 0 ? { error: "memory_keep needs ids" } : { op, ids }
  }
  if (op === "retire") {
    const ids = cleanIdList(args.ids)
    if (ids.length === 0) return { error: "memory_retire needs ids" }
    const note = asString(args.note)?.trim()
    return { op, ids, evidence: cleanIdList(args.evidence), ...(note === undefined || note === "" ? {} : { note }) }
  }
  if (op === "edge") return parseEdgeRequest(args)
  if (op === "promote") return parsePromoteRequest(args)
  return parseTextOp(op, args)
}

function parseEdgeRequest(args: Record<string, unknown>): CompactionOpRequest | { error: string } {
  const from = asString(args.from)?.trim() ?? ""
  const to = asString(args.to)?.trim() ?? ""
  const kind = cleanEdgeKind(args.kind) ?? (args.kind === undefined ? DEFAULT_MEMORY_EDGE_KIND : undefined)
  if (from === "" || to === "") return { error: "memory_edge needs from and to" }
  if (kind === undefined) return { error: `memory_edge kind must be related, refines, contradicts, supports or derives` }
  return { op: "edge", from, to, kind }
}

function parsePromoteRequest(args: Record<string, unknown>): CompactionOpRequest | { error: string } {
  const target = asString(args.target)?.trim().toLowerCase() ?? ""
  if (!(COMPACTION_PROMOTE_TARGETS as readonly string[]).includes(target)) {
    return { error: `memory_promote target must be profile or agents_md` }
  }
  const text = asString(args.text)?.trim() ?? ""
  if (text === "") return { error: "memory_promote needs text" }
  const limit = target === "profile" ? PROFILE_PATCH_MAX_CHARS : MAX_MEMORY_TEXT
  if (Array.from(text).length > limit) return { error: `memory_promote text is over ${limit} characters` }
  const section = parsePromoteSection(args, target)
  if (typeof section !== "string") return section
  const mode = parsePromoteMode(args, target)
  if (typeof mode !== "string") return mode
  return {
    op: "promote",
    target: target as CompactionPromoteTarget,
    ...(section === "" ? {} : { section }),
    ...(mode === "" ? {} : { mode: mode as ProfilePatchMode }),
    text,
    evidence: cleanIdList(args.evidence),
  }
}

function parsePromoteSection(args: Record<string, unknown>, target: string): string | { error: string } {
  const section = asString(args.section)?.trim() ?? ""
  if (target !== "profile" || section === "") return section
  if (!isProfileSectionName(section)) {
    return { error: `memory_promote section must be one of ${PROFILE_SECTIONS.join(", ")}` }
  }
  return section
}

function parsePromoteMode(args: Record<string, unknown>, target: string): string | { error: string } {
  const mode = asString(args.mode)?.trim().toLowerCase() ?? ""
  if (mode === "") return mode
  if (!(PROFILE_PATCH_MODES as readonly string[]).includes(mode)) {
    return { error: `memory_promote mode must be append or replace` }
  }
  if (target !== "profile") return { error: `memory_promote mode applies to target=profile only` }
  return mode
}

function parseTextOp(op: "merge" | "supersede", args: Record<string, unknown>): CompactionOpRequest | { error: string } {
  const ids = cleanIdList(op === "merge" ? args.ids : args.olds)
  if (ids.length === 0) return { error: `${op === "merge" ? "memory_merge needs ids" : "memory_supersede needs olds"}` }
  const text = asString(args.text)?.trim() ?? ""
  if (text === "") return { error: `${op} needs text` }
  if (Array.from(text).length > MAX_MEMORY_TEXT) return { error: `${op} text is over ${MAX_MEMORY_TEXT} characters` }
  const tags = cleanIdList(args.tags, MAX_MEMORY_TAGS + 1)
  const importance = clampImportance(asNumber(args.importance))
  if (op === "merge") {
    const into = asString(args.into)?.trim()
    return { op, ids, ...(into === undefined || into === "" ? {} : { into }), text, tags, importance }
  }
  const kind = asString(args.kind)?.trim() ?? ""
  if (!isMemoryKind(kind)) return { error: `memory_supersede kind must be one of ${MEMORY_KINDS.join(", ")}` }
  return { op, olds: ids, kind, text, tags, importance, evidence: cleanIdList(args.evidence) }
}

function clampImportance(value: number | undefined): number | undefined {
  if (value === undefined) return undefined
  return Math.max(0, Math.min(1, value))
}

export function opTargets(request: CompactionOpRequest): string[] {
  if (request.op === "edge") return [request.from, request.to]
  if (request.op === "supersede") return [...request.olds]
  if (request.op === "promote") return []
  const into = request.op === "merge" && request.into !== undefined && !request.ids.includes(request.into) ? [request.into] : []
  return [...request.ids, ...into]
}
