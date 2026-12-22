export const RAIL_OPEN_ATTR: string

export const RAIL_KEY: string

export const RAIL_OPEN_VALUE: string

export const RAIL_MODE_QUERY: string

export const RAIL_OVERLAY_QUERY: string

export function railOpenOf(element: unknown): boolean

interface SideRailView {
  open(): boolean
  setOpen(open: boolean, moveFocus?: boolean, persist?: boolean): boolean
  render(): boolean
}

export function mountSideRail(doc: unknown, win: unknown): SideRailView | null
