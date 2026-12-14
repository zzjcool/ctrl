export interface ShapeAnimation {
  finished: Promise<unknown>
  cancel: () => void
}

export interface ShapeOptions {
  duration: number
  easing: string
  delay?: number
}

export interface ShapeRect {
  left: number
  top: number
}

export interface ShapeRest {
  height: number
  line: number
  attach: ShapeRect
  expand?: ShapeRect | null
  send: ShapeRect
}

export interface ComposerShape {
  sync: (held?: ShapeRest) => boolean
  release: () => void
  snapshot: () => ShapeRest
  isWide: () => boolean
}

export interface ShapeNode {
  offsetHeight: number
  getBoundingClientRect: () => { left: number; top: number }
  animate?: (keyframes: Record<string, string>[], options: ShapeOptions) => ShapeAnimation
}

export interface ComposerShapeDeps {
  form: { classList: { contains: (name: string) => boolean; toggle: (name: string, force: boolean) => void } }
  box: ShapeNode
  line: ShapeNode
  attach: ShapeNode
  expand?: ShapeNode
  send: ShapeNode
  input: { value: string }
  desktop: () => boolean
  reducedMotion: () => boolean
  motionMs?: () => number
  morphMs?: (kind: "box" | "travel" | "name") => number
  watch?: (run: () => void) => void
  onToggle?: (expanded: boolean) => void
}

export function composerExpanded(
  input: { value: string },
  dragging: boolean,
  attaching?: boolean,
  holding?: boolean,
  manual?: boolean,
): boolean

export interface ShapeEls {
  composer: ComposerShapeDeps["form"] & Record<string, unknown>
  composerBox: ShapeNode
  composerLine: ShapeNode
  attach: ShapeNode
  expand: ShapeNode
  send: ShapeNode
  input: { value: string }
}

export function mountComposerShape(els: ShapeEls, reducedMotion: () => boolean, hooks?: { onToggle?: (expanded: boolean) => void }): ComposerShape

export function motionTokenMs(node: unknown, name: string): number

export function createComposerShape(deps: ComposerShapeDeps): ComposerShape
