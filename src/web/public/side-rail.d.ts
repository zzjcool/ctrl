export const RAIL_OPEN_ATTR: string

export const RAIL_MODE_QUERY: string

export function railOpenOf(element: unknown): boolean

export interface SideRailView {
  open(): boolean
  setOpen(open: boolean, moveFocus?: boolean): boolean
  render(): boolean
}

export function mountSideRail(doc: unknown, win: unknown): SideRailView | null
