export class IuiEvalError extends Error {}
export function iuiEval(ast: unknown, scope: unknown): unknown
export function iuiInvoke(callee: unknown, args: unknown[]): unknown
export function iuiBuiltinScope(): unknown
export function iuiScope(parent?: unknown): unknown
export function iuiBind(scope: unknown, name: string, value: unknown): void
export function iuiLookup(scope: unknown, name: string): unknown
