export function setOpenuiMainSender(handler: ((payload: { text: string; idempotencyKey: string; focusId: string; host: unknown }) => unknown) | null): void

export function setOpenuiFocusSender(handler: ((payload: { text: string; idempotencyKey: string; focusId: string; host: unknown }) => unknown) | null): void

export function openuiPaint(host: unknown): any
