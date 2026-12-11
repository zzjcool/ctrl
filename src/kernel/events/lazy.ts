export const LAZY_EVENT_DATA = "lazyEventData"

export function isLazyEvent(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  return (value as Record<string, unknown>)[LAZY_EVENT_DATA] === true
}
