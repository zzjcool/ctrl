export function setIuiMainSender(handler: ((payload: { text: string; focusId?: string; idempotencyKey?: string }) => Promise<unknown> | unknown) | null): void
export function setIuiFocusSender(handler: ((payload: { text: string; focusId?: string; idempotencyKey?: string; host?: unknown }) => Promise<unknown> | unknown) | null): void
export function iuiPaint(host: unknown): unknown
