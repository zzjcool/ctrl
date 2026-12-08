export const REJECT_VISIBILITY = "visibility"

export const REJECT_ANCHORS = "anchors"

export const REJECT_INVENTED = "invented"

export const REJECT_EVIDENCE = "evidence"

export const REJECT_PROTECTED = "protected"

export const REJECT_OTHER = "other"

export const MEMORY_OP_REJECT_CODES = [
  REJECT_VISIBILITY,
  REJECT_ANCHORS,
  REJECT_INVENTED,
  REJECT_EVIDENCE,
  REJECT_PROTECTED,
  REJECT_OTHER,
] as const

export type MemoryOpRejectCode = (typeof MEMORY_OP_REJECT_CODES)[number]

export interface CodedProblem {
  code: MemoryOpRejectCode
  text: string
}

const CODE_RANK: Record<MemoryOpRejectCode, number> = {
  invented: 0,
  visibility: 1,
  evidence: 2,
  anchors: 3,
  protected: 4,
  other: 5,
}

export function isMemoryOpRejectCode(value: string): value is MemoryOpRejectCode {
  return (MEMORY_OP_REJECT_CODES as readonly string[]).includes(value)
}

export class MemoryOpRejection extends Error {
  readonly code: MemoryOpRejectCode

  constructor(code: MemoryOpRejectCode, message: string) {
    super(message)
    this.name = "MemoryOpRejection"
    this.code = code
  }
}

export function rejectCodeOf(error: unknown): MemoryOpRejectCode {
  return error instanceof MemoryOpRejection ? error.code : REJECT_OTHER
}

export function issueCode(problems: readonly CodedProblem[]): MemoryOpRejectCode {
  let code: MemoryOpRejectCode = REJECT_OTHER
  for (const problem of problems) {
    if (CODE_RANK[problem.code] < CODE_RANK[code]) code = problem.code
  }
  return code
}

export function problem(code: MemoryOpRejectCode, text: string): CodedProblem {
  return { code, text }
}
