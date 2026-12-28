interface ShapeAnimation {
  finished: Promise<unknown>
  cancel: () => void
  playState?: string
  effect?: { setKeyframes?: (keyframes: Array<Record<string, string>>) => void }
}

interface ShapeOptions {
  duration: number
  easing: string
  delay?: number
  fill?: string
}

interface ShapeRect {
  left: number
  top: number
}

export interface ShapeRest {
  height: number
  line: number
  attach: ShapeRect
  expand?: ShapeRect | null
  send: ShapeRect
  pad?: number | null
  panel?: number | null
}

interface ComposerShape {
  guardHeld: boolean
  sync: (held?: ShapeRest) => boolean
  refit: (before: ShapeRest) => boolean
  guard: (before: ShapeRest, field?: boolean) => void
  release: () => void
  snapshot: () => ShapeRest
  isWide: () => boolean
}

interface ShapeNode {
  nodeType?: number
  offsetHeight?: number
  scrollHeight?: number
  style?: { paddingBottom?: string }
  getBoundingClientRect?: () => { left: number; top: number }
  animate?: (keyframes: Record<string, string>[], options: ShapeOptions) => ShapeAnimation
}

interface ComposerShapeDeps {
  form: { classList: { contains: (name: string) => boolean; toggle: (name: string, force: boolean) => void } }
  box: ShapeNode
  line: ShapeNode
  attach: ShapeNode
  expand?: ShapeNode
  send: ShapeNode
  rows?: ShapeNode
  panel?: ShapeNode
  input: { value: string }
  desktop: () => boolean
  reducedMotion: () => boolean
  motionMs?: () => number
  fieldMs?: () => number
  morphMs?: (kind: "box" | "travel" | "name") => number
  watch?: (run: () => void) => void
  onToggle?: (expanded: boolean) => void
  onResize?: () => void
}

export function composerExpanded(
  input: { value: string },
  dragging: boolean,
  attaching?: boolean,
  holding?: boolean,
  manual?: boolean,
  focused?: boolean,
): boolean

interface ShapeEls {
  composer: ComposerShapeDeps["form"] & Record<string, unknown>
  composerBox: ShapeNode
  composerLine: ShapeNode
  attach: ShapeNode
  expand: ShapeNode
  send: ShapeNode
  runPanel?: ShapeNode
  input: { value: string }
}

export function mountComposerShape(els: ShapeEls, reducedMotion: () => boolean, hooks?: { onToggle?: (expanded: boolean) => void; onResize?: () => void }): ComposerShape

export function motionTokenMs(node: unknown, name: string): number

export function createComposerShape(deps: ComposerShapeDeps): ComposerShape
