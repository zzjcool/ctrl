export class IuiSyntaxError extends Error {}
export function parseExpressionSource(source: string): unknown
export function parseIuiStatement(source: string):
  | { ok: true; kind: "state"; name: string; setter: string; defaultAst: unknown; key: string; hook: string }
  | { ok: true; kind: "const"; name: string; exprAst: unknown }
  | { ok: false; error: string }
export function tokenize(source: string): unknown[]
