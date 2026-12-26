export interface InkInlineOps {
  raw: (state: unknown, block: unknown, text: string) => void
  breakBatch: (state: unknown, block: unknown) => void
}

export function feedInlineText(state: unknown, block: unknown, text: string, ops: InkInlineOps): boolean
export function flushInlineText(state: unknown, block: unknown, ops: InkInlineOps): boolean
export function inkUsesRichFence(text: string): boolean
export function quoteContentStart(rawLine: string): number
