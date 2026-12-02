export interface ArrivingNode {
  setAttribute?: (name: string, value: string) => void
  removeAttribute?: (name: string) => void
  addEventListener?: (type: string, handler: (event: unknown) => void) => void
  removeEventListener?: (type: string, handler: (event: unknown) => void) => void
  querySelector?: (selector: string) => unknown
  children?: unknown[]
  dataset?: Record<string, string>
}

export interface LandingRecord {
  el: ArrivingNode
}

export function proseArrive(nodes: readonly unknown[]): void

export function rowBlocks(row: ArrivingNode | null | undefined): unknown[]

export function landingArrivals(records: readonly LandingRecord[], streamed: boolean): unknown[]
