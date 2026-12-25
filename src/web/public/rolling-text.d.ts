export interface RollingTextController {
  element: unknown
  update: (text: string) => boolean
  stop: () => void
  disconnect: () => void
}

export function attachRollingText(element: unknown, options?: Record<string, unknown>): RollingTextController | null
