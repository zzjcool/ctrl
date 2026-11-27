export const NARROW_BREAKPOINT_PX: number

export const ESCAPE_ORDER: string[]

export interface SideMenuStateOptions {
  onOpen?: (id: string) => void
  onClose?: (id: string) => void
}

export interface SideMenuState {
  openId(): string | null
  open(id: string): string | null
  close(): string | null
  toggle(id: string): string | null
}

export function nextEscapeTarget(layers: Record<string, boolean> | null | undefined): string | null

export function createSideMenuState(options?: SideMenuStateOptions): SideMenuState
