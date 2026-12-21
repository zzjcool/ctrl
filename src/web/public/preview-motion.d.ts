export function previewReduced(doc: unknown): boolean

export function previewAnimated(doc: unknown): boolean

export function previewCloseMs(doc: unknown): number

export function previewReveal(panel: unknown, doc: unknown): void

export function previewConceal(panel: unknown, doc?: unknown): void

export function previewHideDone(panel: unknown, doc: unknown): void

export function previewContentBusy(body: unknown): boolean

export function previewLeaveContent(body: unknown, doc: unknown): number

export function previewEnterContent(body: unknown, doc: unknown): boolean

export function previewDeadline(view: unknown, controller: { abort?: () => void } | null, timeoutMs: number): { deadline: Promise<unknown>; disarm: () => void }

export function previewSleep(doc: unknown, ms: number): Promise<void>
