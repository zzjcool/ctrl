import { rmSync } from "node:fs"
import { rm } from "node:fs/promises"

const TREE_RETRIES = 20
const TREE_RETRY_DELAY_MS = 100

export async function rmTree(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: TREE_RETRIES, retryDelay: TREE_RETRY_DELAY_MS })
}

export function rmTreeSync(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: TREE_RETRIES, retryDelay: TREE_RETRY_DELAY_MS })
}
