import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const COUNTS_PATH = `${API_ROOT}/counts`

export interface CliCountReading {
  count?: number | null
  known?: boolean
}

export interface CliCounts {
  focus?: CliCountReading
  workers?: CliCountReading
  changes?: CliCountReading
  memories?: CliCountReading
}

export async function runCountsCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const counts = await apiRequest<CliCounts>(COUNTS_PATH, requestOf(options))
    out(options.json ? JSON.stringify(counts, null, 2) : formatCounts(counts))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatCounts(counts: CliCounts): string {
  return [
    `focus ${countOf(counts.focus)}`,
    `workers ${countOf(counts.workers)}`,
    `changes ${countOf(counts.changes)}`,
    `memories ${countOf(counts.memories)}`,
  ].join("   ")
}

function countOf(reading: CliCountReading | undefined): string {
  if (reading === undefined || typeof reading.count !== "number") return "?"
  return String(reading.count)
}
