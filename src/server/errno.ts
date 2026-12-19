const ERRNO_STATUS: Record<string, number> = {
  ENOENT: 404,
  EACCES: 403,
  EPERM: 403,
  ELOOP: 400,
  ENOTDIR: 400,
  ENAMETOOLONG: 400,
  EINVAL: 400,
  ERR_INVALID_ARG_VALUE: 400,
}

const STATUS_WORD: Record<number, string> = {
  400: "bad path",
  403: "forbidden",
  404: "not found",
  500: "server error",
}

export function errnoStatus(error: unknown): number {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined
  return typeof code === "string" ? (ERRNO_STATUS[code] ?? 500) : 500
}

export function statusWord(status: number): string {
  return STATUS_WORD[status] ?? "request failed"
}
