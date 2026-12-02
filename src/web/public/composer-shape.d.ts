export interface ShapeAnimation {
  finished: Promise<unknown>
  cancel: () => void
}

export interface ShapeRect {
  left: number
  top: number
}

export interface ShapeNode {
  offsetHeight: number
  getBoundingClientRect: () => { left: number; top: number }
  animate?: (keyframes: Record<string, string>[], options: { duration: number; easing: string }) => ShapeAnimation
}

export interface ComposerShapeDeps {
  form: { classList: { contains: (name: string) => boolean; toggle: (name: string, force: boolean) => void } }
  box: ShapeNode
  attach: ShapeNode
  send: ShapeNode
  input: { value: string }
  desktop: () => boolean
  reducedMotion: () => boolean
  motionMs?: () => number
  watch?: (run: () => void) => void
  onToggle?: (expanded: boolean) => void
}

export function composerExpanded(input: { value: string }, dragging: boolean, attaching?: boolean): boolean

export interface ShapeEls {
  composer: ComposerShapeDeps["form"] & Record<string, unknown>
  composerBox: ShapeNode
  attach: ShapeNode
  send: ShapeNode
  input: { value: string }
}

export function mountComposerShape(els: ShapeEls, reducedMotion: () => boolean, hooks?: { onToggle?: (expanded: boolean) => void }): { sync: () => boolean; release: () => void }

export function motionTokenMs(node: unknown, name: string): number

export function createComposerShape(deps: ComposerShapeDeps): { sync: () => boolean; release: () => void }
