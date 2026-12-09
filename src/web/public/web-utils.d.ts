export function el(tag: string, className?: string, text?: unknown): any

export function sleep(ms: number): Promise<unknown>

export function oneLine(text: unknown): string

export function fill(node: any, rows: unknown[]): void

export function retryButton(onRetry: () => void): any

export function setBusy(button: any, busy: unknown): void

export interface EnterEventLike {
  key?: string
  keyCode?: number
  isComposing?: boolean
}

export function isEnterKey(event: EnterEventLike | null | undefined): boolean

export function isComposingEnter(event: EnterEventLike | null | undefined): boolean

export interface CompositionEnterGuard {
  note(event: EnterEventLike | null | undefined): void
  blocked(event: EnterEventLike | null | undefined): boolean
}

export function createCompositionEnterGuard(): CompositionEnterGuard
