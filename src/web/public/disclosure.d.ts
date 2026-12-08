export type DisclosureMode = "native" | "hidden" | "track" | "none"

export const DISCLOSURE_MODES: readonly DisclosureMode[]

export const DISCLOSURE_OPEN_ATTR: string

export interface DisclosureNodes {
  root?: any
  head?: any
  content?: any
  body?: any
}

export interface DisclosureOptions {
  mode?: DisclosureMode
  doc?: any
  win?: any
  nodes?: DisclosureNodes
  className?: string
  headClassName?: string
  bodyClassName?: string
  trackClassName?: string
  clipClassName?: string
  label?: string
  labelOf?: (open: boolean) => string
  icon?: string
  contents?: unknown[] | unknown
  open?: boolean
  stopPropagation?: boolean
  animate?: boolean
  transition?: boolean
  link?: boolean
  controlsId?: string
  userAttrs?: Record<string, string>
  onToggle?: (open: boolean) => void
}

export interface DisclosureView {
  root: any
  head: any
  track: any
  clip: any
  body: any
  content: any
  mode: DisclosureMode
  isOpen: () => boolean
  setOpen: (open: boolean) => boolean
  toggle: (open?: boolean) => boolean
  grow: (skip?: () => boolean) => boolean
  sync: () => boolean
  opening: () => boolean
  destroy: () => void
}

export function createDisclosure(options?: DisclosureOptions): DisclosureView
