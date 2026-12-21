export const THINKING_REVEAL_RATE_WINDOW_MS: number
export const THINKING_REVEAL_RATE_ALPHA: number
export const THINKING_REVEAL_MIN_RATE: number
export const THINKING_REVEAL_FLUSH_DRAIN_MS: number

export interface ThinkingRevealState {
  text: string
  shown: number
  carry: number
  rate: number
  arrivals: Array<{ at: number; chars: number }>
  flushLeft: number
  last: number
}

export function createThinkingReveal(): ThinkingRevealState
export function thinkingPrefix(text: string, shown: number): string
export function thinkingWindowRate(arrivals: Array<{ at: number; chars: number }>, at: number, chars: number): number
export function thinkingBlendRate(previous: number, instant: number): number
export function thinkingRate(rate: number, queue: number): number
export function feedThinkingReveal(reveal: ThinkingRevealState, text: string, at: number): void
export function showAllThinkingReveal(reveal: ThinkingRevealState, text?: string): void
export function flushThinkingReveal(reveal: ThinkingRevealState): void
export function stepThinkingReveal(reveal: ThinkingRevealState, at: number): string
export function revealThinkingNode(node: Record<string, unknown>, text: string, animate: boolean, at: number, apply: (node: Record<string, unknown>, normalized: string) => void): boolean
export function stepThinkingNode(node: Record<string, unknown>, at: number, apply: (node: Record<string, unknown>, normalized: string) => void): boolean
export function flushThinkingNode(node: Record<string, unknown>): boolean
export function completeThinkingNode(node: Record<string, unknown>, apply: (node: Record<string, unknown>, normalized: string) => void): void
export function pendingThinkingReveal(node: Record<string, unknown>): boolean
