export const FALLBACK_FONT: string
export function estimateCharWidth(ch: string): number
export function measureCharWidth(ch: string, font?: string): number
export function measureTextWidth(text: string, font?: string): number
export function resolveFont(node: unknown): string
export function resetTextMetricsCache(): void
export function charWidthCacheSize(font?: string): number
