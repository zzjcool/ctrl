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

export interface ReadOnlyDeclaration {
  ok: boolean
  reason?: string
}

export function checkReadOnlyDeclaration(task: string): ReadOnlyDeclaration {
  const opening = task.slice(0, READ_ONLY_WINDOW_CHARS)
  if (READ_ONLY_DECLARATIONS.some((pattern) => pattern.test(opening))) return { ok: true }
  return {
    ok: false,
    reason:
      `delegate only starts tasks that declare read-only within their first ${READ_ONLY_WINDOW_CHARS} characters: ` +
      "put 「只读」 or 「不要修改任何文件」 at the start of the task text. " +
      "写代码请用 self_edit；只读任务请在任务书开头声明「只读」。",
  }
}
