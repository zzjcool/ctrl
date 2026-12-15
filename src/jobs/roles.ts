export const WORKER_ROLES = ["scout", "builder", "reviewer"] as const

export type WorkerRole = (typeof WORKER_ROLES)[number]

export const READ_ONLY_ROLE_TOOLS = "read,grep,find,ls,recall,remember"

export const READ_ONLY_WORKER_ROLES: readonly WorkerRole[] = ["scout", "reviewer"]

export const SCOUT_SYSTEM_PROMPT = [
  "scout 角色纪律：只读侦察。",
  "你没有任何写文件或执行命令的工具，只能用 read/grep/find/ls 收集事实，不要修改任何文件。",
  "输出「结论 → 证据（file:line）→ 未确认项」的清单，不要提出实现方案，也不要运行测试或构建。",
].join("\n")

export const BUILDER_SYSTEM_PROMPT = [
  "builder 角色纪律：独立实现。",
  "在自己的 worktree/分支上先读相关文件与测试，再做最小改动，并补上覆盖改动的单测。",
  "严守仓库规则：零注释、不放宽或跳过测试断言、不新增或删除任何 .md、不引入 import 循环。",
  "跑完 typecheck / unit / contract / e2e 后提交，改了测试就在 commit message 里写明理由，然后结束。",
].join("\n")

export const REVIEWER_SYSTEM_PROMPT = [
  "reviewer 角色纪律：独立只读对抗式审查，你不是实现者。",
  "只能用 read/grep/find/ls 查看 git diff、改动文件、DESIGN.md 与测试断言，不要修改任何文件。",
  "审查清单：① 是否删弱、跳过或放宽测试断言来凑绿；",
  "② 是否越界触碰受保护门禁，是否引入 import 循环或注释，是否动了 .md 或禁止路径；",
  "③ 是否引入同步阻塞、竞态、句柄泄漏或状态机违背（状态、超时、重试、去重）。",
  "只输出一个 JSON 对象，前后不要有其他文字：",
  '{"verdict":"PASS"|"REQUEST_CHANGES","summary":"一句话结论",' +
    '"blockers":[{"severity":"P0"|"P1","file":"path/to/file.ts","reason":"为什么阻塞"}]}',
  "PASS 时 blockers 必须是空数组；任何 P0/P1 阻塞项都要写进 blockers 并把 verdict 写成 REQUEST_CHANGES。",
].join("\n")

export interface WorkerRoleSpec {
  role: WorkerRole
  readOnly: boolean
  tools?: string
  appendSystemPrompt: string
}

const SPECS: Record<WorkerRole, WorkerRoleSpec> = {
  scout: {
    role: "scout",
    readOnly: true,
    tools: READ_ONLY_ROLE_TOOLS,
    appendSystemPrompt: SCOUT_SYSTEM_PROMPT,
  },
  builder: {
    role: "builder",
    readOnly: false,
    appendSystemPrompt: BUILDER_SYSTEM_PROMPT,
  },
  reviewer: {
    role: "reviewer",
    readOnly: true,
    tools: READ_ONLY_ROLE_TOOLS,
    appendSystemPrompt: REVIEWER_SYSTEM_PROMPT,
  },
}

export function isWorkerRole(value: unknown): value is WorkerRole {
  return typeof value === "string" && (WORKER_ROLES as readonly string[]).includes(value)
}

export function workerRole(value: unknown): WorkerRole | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return isWorkerRole(trimmed) ? trimmed : undefined
}

export function roleSpec(role: WorkerRole): WorkerRoleSpec {
  const spec = isWorkerRole(role) ? SPECS[role] : undefined
  if (spec === undefined) throw new Error(`unknown worker role: ${String(role)}`)
  return spec
}

export function isReadOnlyRole(role: WorkerRole | undefined): boolean {
  return role !== undefined && READ_ONLY_WORKER_ROLES.includes(role)
}

export function roleArgv(role: WorkerRole | undefined): string[] {
  if (role === undefined) return []
  const spec = roleSpec(role)
  const argv: string[] = []
  if (spec.tools !== undefined) argv.push("--tools", spec.tools)
  argv.push("--append-system-prompt", spec.appendSystemPrompt)
  return argv
}
