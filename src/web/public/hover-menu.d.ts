export const OPEN_DELAY_MS: number

export const CLOSE_DELAY_MS: number

export const NARROW_BREAKPOINT_PX: number

export const ESCAPE_ORDER: string[]

export interface MenuPoint {
  x: number
  y: number
}

export interface MenuRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface MenuGeometry {
  anchor: MenuPoint
  nearEdgeA: MenuPoint
  nearEdgeB: MenuPoint
  trigger: MenuRect
  menu: MenuRect
}

export type PointerOutcome = "stay" | "protected" | "pending" | "scheduled" | "idle" | "inside" | "closing"

export interface HoverControllerOptions {
  openDelayMs?: number
  closeDelayMs?: number
  onOpen?: (id: string) => void
  onClose?: (id: string) => void
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  geometryFor?: (id: string) => MenuGeometry | null
}

export interface HoverController {
  openId(): string | null
  pendingOpenId(): string | null
  open(id: string): string | null
  closeNow(): string | null
  pointerAt(pointer: MenuPoint | null, hoveredId?: string | null): PointerOutcome
  dispose(): void
}

export function inSafeTriangle(
  pointer: MenuPoint | null | undefined,
  trigger: MenuPoint | null | undefined,
  menuNearEdgeA: MenuPoint | null | undefined,
  menuNearEdgeB: MenuPoint | null | undefined,
): boolean

export function nearEdgeEndpoints(
  trigger: MenuRect | null | undefined,
  menu: MenuRect | null | undefined,
): [MenuPoint, MenuPoint] | null

export function hoverWiringEnabled(signals: { canHover: boolean; width: number } | null | undefined): boolean

export function nextEscapeTarget(layers: Record<string, boolean> | null | undefined): string | null

export function createHoverController(options?: HoverControllerOptions): HoverController
