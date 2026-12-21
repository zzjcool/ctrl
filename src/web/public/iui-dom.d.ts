export function nodeOf(doc: unknown, tag: string, className?: string, text?: unknown): unknown
export function svgOf(doc: unknown, tag: string): unknown
export function setClass(node: unknown, className: string): void
export function setAttr(node: unknown, name: string, value: unknown): void
export function setText(node: unknown, value: unknown): void
export function setHidden(node: unknown, hidden: boolean): void
export function numberArg(value: unknown, fallback: number): number
export function arrayOf(value: unknown): unknown[]
