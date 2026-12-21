export interface IuiParsed {
  ok: boolean
  fatal: boolean
  note: string
  nodes: unknown[]
  statements: unknown[]
  diagnostics: string[]
  recovery: string[]
}
export function parseIui(source: string, options?: { streaming?: boolean }): IuiParsed
export function iuiCheck(source: string): { ok: boolean; note?: string }
