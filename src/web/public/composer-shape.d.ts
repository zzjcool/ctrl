export interface ShapeTimers {
  setTimeout: (run: () => void, ms: number) => number
  clearTimeout: (id: number) => void
}

export interface ShapeRect {
  left: number
  top: number
}

export interface ShapeNode {
  style: Record<string, string>
  offsetHeight: number
  getBoundingClientRect: () => { left: number; top: number }
  addEventListener?: (type: string, handler: (event: unknown) => void) => void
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
  timers?: ShapeTimers
}

export function composerExpanded(input: { value: string }, dragging: boolean): boolean

export interface ShapeEls {
  composer: ComposerShapeDeps["form"] & Record<string, unknown>
  composerBox: ShapeNode
  attach: ShapeNode
  send: ShapeNode
  input: { value: string }
}

export function mountComposerShape(els: ShapeEls, reducedMotion: () => boolean): { sync: () => boolean; release: () => void }

export function motionTokenMs(node: unknown, name: string): number

export function createComposerShape(deps: ComposerShapeDeps): { sync: () => boolean; release: () => void }
