interface OverlaySurface {
  hidden?: boolean
  focus?: () => void
  addEventListener?: (type: string, handler: () => void) => void
  removeEventListener?: (type: string, handler: () => void) => void
}

type OverlayNode = OverlaySurface | (() => OverlaySurface | null | undefined) | null

interface OverlayOptions {
  surface: OverlayNode
  scrim?: OverlayNode
  onClose?: () => void
  returnFocusTo?: OverlayNode
  initialFocus?: OverlayNode | string
  closeDelay?: number
  trap?: string | ((doc?: unknown) => string | null | undefined)
  escape?: boolean
  doc?: unknown
  win?: { setTimeout?: (fn: () => void, ms: number) => number; clearTimeout?: (id: number) => void }
}

interface Overlay {
  readonly dismissible: boolean
  open(): Overlay
  close(): boolean
  isOpen(): boolean
  destroy(): boolean
}

export function createOverlay(options: OverlayOptions): Overlay

export function overlayDepth(): number

export function topOverlay(): Overlay | null

export function escapeTaken(event: unknown): boolean
