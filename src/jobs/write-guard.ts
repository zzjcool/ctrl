import { isReadOnlyRole, type WorkerRole } from "./roles.ts"

export const READ_ONLY_WINDOW_CHARS = 400

const READ_ONLY_DECLARATIONS: readonly RegExp[] = [
  /只读/,
  /不(?:要|许|准|得)?(?:再)?(?:改|写|动|改动)(?:任何)?(?:文件|代码|源码|源文件|仓库文件|东西)/,
  /(?:不要|绝不|禁止|不许|不准|不得)(?:再)?修改/,
  /不(?:要|许|准|得)?(?:再)?修改(?:任何)?(?:文件|代码|源码|源文件|仓库文件)/,
  /read[-\s]?only/i,
  /do\s+not\s+(?:modify|edit|write|change)/i,
  /don['’]t\s+(?:modify|edit|write|change)/i,
  /no\s+(?:file\s+)?(?:edits?|writes?|changes?)/i,
  /never\s+(?:modify|edit|write|change)/i,
]

const MANUAL_MERGE_DECLARATIONS: readonly RegExp[] = [
  /手工合并/,
  /受保护路径合并/,
  /外层人工合并/,
  /manual\s+merge/i,
  /protected[\s-]?path\s+merge/i,
]

export type DelegateDeclaration =
  | { ok: true; kind: "read-only" | "manual-merge" }
  | { ok: false; kind: "rejected"; reason: string }

export type DelegateWorkKind = "read-only" | "manual-merge" | "code"

export function delegateWorkKind(task: string, role?: WorkerRole): DelegateWorkKind {
  const declaration = checkDelegateDeclaration(task, role)
  return declaration.ok ? declaration.kind : "code"
}

export function checkDelegateDeclaration(task: string, role?: WorkerRole): DelegateDeclaration {
  if (task.trim() !== "" && isReadOnlyRole(role)) return { ok: true, kind: "read-only" }
  const opening = task.slice(0, READ_ONLY_WINDOW_CHARS)
  if (READ_ONLY_DECLARATIONS.some((pattern) => pattern.test(opening))) {
    return { ok: true, kind: "read-only" }
  }
  if (MANUAL_MERGE_DECLARATIONS.some((pattern) => pattern.test(opening))) {
    return { ok: true, kind: "manual-merge" }
  }
  return {
    ok: false,
    kind: "rejected",
    reason:
      `delegate only starts tasks that declare, within their first ${READ_ONLY_WINDOW_CHARS} characters, ` +
      "either a read-only task or a manual merge: " +
      "put 「只读」 or 「不要修改任何文件」 at the start of a read-only task, " +
      "put 「手工合并」 at the start of a manual merge. " +
      "只读任务请在任务书开头声明「只读」；手工合并请在开头声明「手工合并」；写代码不是 delegate 的活——开一条 focus，scheduler 会按 focus 走 self_edit 派单。",
  }
}
