export interface VirtualLayout {
  offsets: number[]
  total: number
}

export interface VirtualRange {
  start: number
  end: number
}

export interface VirtualListStats {
  virtualized: boolean
  plain: boolean
  count: number
  rendered: number
  first: number
  last: number
  domNodes: number
  totalHeight: number
  anchorKey: string | null
}

export interface VirtualListOptions {
  doc?: Document | null
  win?: Window | null
  host: Element
  scroller?: Element | (() => Element | null) | null
  threshold?: number
  overscan?: number | ((info: Record<string, unknown>) => number | { before?: number; after?: number })
  estimateHeight?: number | ((item: unknown, index: number) => number)
  keyOf?: (item: unknown, index: number) => string | number
  renderItem: (item: unknown, index: number, key: string) => Element | null
  updateItem?: (node: Element, item: unknown, index: number, key: string) => void
  keepMounted?: (item: unknown, index: number, key: string) => boolean
  gap?: number
  activeElement?: () => Element | null
  ResizeObserver?: unknown
  aria?: boolean
  role?: string
  isActive?: () => boolean
}

export declare const DEFAULT_THRESHOLD: number
export declare const DEFAULT_OVERSCAN: number
export declare const DEFAULT_ESTIMATE: number

export declare function buildLayout(heights: number[], gap?: number): VirtualLayout
export declare function rangeFor(offsets: number[], startPx: number, endPx: number): VirtualRange
export declare function findScrollParent(start: Element | null, win?: Window | null): Element | null

export declare class VirtualList {
  constructor(options: VirtualListOptions)
  host: Element
  items: unknown[]
  sync(items: unknown[], options?: { immediate?: boolean; reset?: boolean }): void
  reset(items: unknown[]): void
  append(items: unknown[], options?: { immediate?: boolean }): void
  refresh(options?: { immediate?: boolean }): void
  flush(): void
  scrollToIndex(index: number, align?: "start" | "center" | "end" | "auto"): void
  scrollToKey(key: string | number, align?: "start" | "center" | "end" | "auto"): boolean
  scrollToTop(): void
  destroy(): void
  stats(): VirtualListStats
}

export declare function createVirtualList(options: VirtualListOptions): VirtualList
