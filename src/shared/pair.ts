import { randomBytes } from "node:crypto"

export const PAIR_CODE_LENGTH = 8

export const PAIR_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

export const PAIR_CODE_TTL_MS = 5 * 60_000

export const PAIR_PAGE_PATH = "/pair"

const PAIR_CODE_PATTERN = new RegExp(`^[${PAIR_CODE_ALPHABET}]{${PAIR_CODE_LENGTH}}$`)

export function isPairCode(value: string): boolean {
  return PAIR_CODE_PATTERN.test(value)
}

export function newPairCode(bytes: () => Buffer = () => randomBytes(PAIR_CODE_LENGTH)): string {
  const raw = bytes()
  let code = ""
  for (let index = 0; index < PAIR_CODE_LENGTH; index += 1) {
    code += PAIR_CODE_ALPHABET[(raw[index] ?? 0) & 31]
  }
  return code
}
