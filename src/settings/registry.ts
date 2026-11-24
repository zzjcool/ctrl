import {
  COMPACTION_RESERVE_TOKENS,
  DEFAULT_MAX_RECALL,
  RECALL_BLOCK_MAX_CHARS,
  REPLAY_TOOL_CHARS,
  SDK_MAX_TOKENS,
} from "../engine/sdk-agent.ts"
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from "../jobs/store.ts"
import { DEFAULT_WAIT_MS, MAX_WAIT_MS } from "../jobs/tools.ts"
import { MAX_SEARCH_CHARS, MAX_SEARCH_QUERIES } from "../memory/tools.ts"
import { MAX_PENDING_ATTEMPTS, PENDING_RETRY_MS } from "../server/pending-turns.ts"
import { WAKE_TAIL_LINES } from "../server/wake.ts"

export type SettingKind = "int" | "enum" | "string"

export type SettingGroup = "core" | "tuning" | "advanced"

export type SettingValue = number | string

export interface SettingSpec {
  key: string
  group: SettingGroup
  kind: SettingKind
  min?: number
  max?: number
  options?: readonly string[]
  fallback: () => SettingValue
  label: string
  unit?: string
  notes: string
  restartRequired?: boolean
}

export const SETTING_SPECS: readonly SettingSpec[] = [
  {
    key: "jobStatusWaitMs",
    group: "tuning",
    kind: "int",
    min: 0,
    max: 60_000,
    fallback: () => DEFAULT_WAIT_MS,
    label: "job_status 默认等待",
    unit: "毫秒",
    notes:
      "job_status 没传 wait 时最多阻塞多久，单位毫秒，默认 30000（30 秒）。调大：模型一次调用就能等到更久的任务，少一轮往返，但这一轮会一直占着；调小：更快把控制权交回模型，更容易只拿到“还在跑”。0 表示完全不等，立刻返回当前状态。",
  },
  {
    key: "jobStatusMaxWaitMs",
    group: "tuning",
    kind: "int",
    min: 1_000,
    max: 600_000,
    fallback: () => MAX_WAIT_MS,
    label: "job_status 单次等待硬上限",
    unit: "毫秒",
    notes:
      "job_status 显式传了 wait 时的硬上限，单位毫秒，默认 120000（2 分钟）。调大：模型可以一次阻塞好几分钟，长任务少一次查询，但整轮响应更慢、更容易撞上工具超时；调小：强制模型分批查询、频繁返回。传更大的 wait 会被压到这个值，不报错。0 不生效（最小值 1000），真不想等就调 jobStatusWaitMs。",
  },
  {
    key: "maxRecall",
    group: "tuning",
    kind: "int",
    min: 0,
    max: 50,
    fallback: () => DEFAULT_MAX_RECALL,
    label: "每轮自动召回条数",
    unit: "条",
    notes:
      "每轮对话开始时自动召回多少条记忆（条数，不是字符数），默认 8。调大：模型记得更多旧事，但注入块更长、更费上下文，也更容易被 recallBlockMaxChars 截断；调小：只带最相关的几条，prompt 更省。0 表示完全不注入记忆，召回块为空，模型只能自己用 search_context 去查。",
  },
  {
    key: "recallBlockMaxChars",
    group: "tuning",
    kind: "int",
    min: 200,
    max: 8_000,
    fallback: () => RECALL_BLOCK_MAX_CHARS,
    label: "召回块字符预算",
    unit: "字符",
    notes:
      "召回块（带 Recalled memory: 标题的那一段）的总字符预算，包含标题和“…还有 N 条未展示”的尾巴，默认 1000 字符。调大：一次能塞进更多记忆原文，但每轮 prompt 更长、更费 token；调小：记忆被截断得更早，长条目会被裁成“…(entry truncated)”。0 不生效（最小值 200），预算至少要放得下一条条目。",
  },
  {
    key: "maxSearchChars",
    group: "tuning",
    kind: "int",
    min: 200,
    max: 20_000,
    fallback: () => MAX_SEARCH_CHARS,
    label: "search_context 结果字符上限",
    unit: "字符",
    notes:
      "search_context 单次返回的总字符预算，所有命中行加起来算，默认 2000 字符。调大：一次拿到更多原文、少翻几次页，但工具结果更长、更占上下文；调小：结果更短更省，但更容易看到“more hits withheld”的提示。0 不生效（最小值 200）。",
  },
  {
    key: "maxSearchQueries",
    group: "tuning",
    kind: "int",
    min: 1,
    max: 10,
    fallback: () => MAX_SEARCH_QUERIES,
    label: "search_context 批量查询上限",
    unit: "个",
    notes:
      "search_context 一次调用里最多接受几个查询词（queries 数组的长度上限），默认 4 个。调大：一次能并行检索更多说法、减少反复调用；调小：批量查询被砍掉，模型得多次调用同一个工具。最小值 1，不接受 0（至少得问一个问题）。",
  },
  {
    key: "replayToolChars",
    group: "tuning",
    kind: "int",
    min: 100,
    max: 20_000,
    fallback: () => REPLAY_TOOL_CHARS,
    label: "历史回放工具输出上限",
    unit: "字符",
    notes:
      "重建历史时单个工具结果保留多少字符，超出就掐掉中间、保留头尾并写明丢了多少，默认 2000 字符。调大：模型回看得到更多旧工具输出，但历史 prompt 更长、缓存前缀更差；调小：历史更省，但模型可能忘记之前查到的细节（完整输出仍在日志里）。0 不生效（最小值 100）。",
  },
  {
    key: "wakeTailLines",
    group: "tuning",
    kind: "int",
    min: 0,
    max: 200,
    fallback: () => WAKE_TAIL_LINES,
    label: "唤醒尾巴行数",
    unit: "行",
    notes:
      "worker 跑完唤醒主 agent 时，带上日志最后几行，默认 15 行。调大：唤醒消息里就有更多输出、模型少读一次日志，但唤醒文本更长；调小：唤醒更短，模型得自己再读日志。0 表示唤醒只报结论，完全不带输出尾巴。",
  },
  {
    key: "maxPendingAttempts",
    group: "tuning",
    kind: "int",
    min: 0,
    max: 10,
    fallback: () => MAX_PENDING_ATTEMPTS,
    label: "失败 turn 自动重试次数",
    unit: "次",
    notes:
      "一条失败的 turn 最多累计尝试几次，达到这个数就不再自动重试，默认 3 次。调大：偶发失败更容易自愈，但坏请求会反复烧模型调用；调小：更快放弃，失败留在 pending 里等人工。0 表示不重试，失败一次就停。",
  },
  {
    key: "pendingRetryMs",
    group: "tuning",
    kind: "int",
    min: 1_000,
    max: 300_000,
    fallback: () => PENDING_RETRY_MS,
    label: "待重试 turn 扫描间隔",
    unit: "毫秒",
    notes:
      "后台多久检查一次有没有待重试的 turn，单位毫秒，默认 30000（30 秒）。调大：失败重试来得慢，但更少扫文件；调小：重试更及时，代价是更频繁地读 pending 文件。它是一次性注册的定时器周期，改完要重启才生效。0 不生效（最小值 1000）。",
    restartRequired: true,
  },
  {
    key: "jobsListLimit",
    group: "tuning",
    kind: "int",
    min: 1,
    max: 200,
    fallback: () => DEFAULT_LIST_LIMIT,
    label: "任务列表默认条数",
    unit: "条",
    notes:
      "GET /api/jobs 不带 limit 时返回多少条任务，也就是任务列表的默认分页大小，默认 20 条。调大：一页看得更多，但单次响应更大；调小：分页更细、要多翻几次。它的取值还会被 jobsListLimitMax 再压一次，永远不会超过那个硬上限。0 不生效（最小值 1）。",
  },
  {
    key: "jobsListLimitMax",
    group: "tuning",
    kind: "int",
    min: 1,
    max: 1_000,
    fallback: () => MAX_LIST_LIMIT,
    label: "任务列表硬上限",
    unit: "条",
    notes:
      "单个请求能要到的任务条数硬上限，?limit= 传再大也压到这个值，默认 200 条。调大：允许一次拉完整历史，响应可能很大；调小：强制分页，保护内存和带宽。它同时约束 jobsListLimit，所以要先改这个再改 jobsListLimit，否则后者会被它钳住。0 不生效（最小值 1）。",
  },
  {
    key: "compactionReserveTokens",
    group: "advanced",
    kind: "int",
    min: 100_000,
    max: 900_000,
    fallback: () => COMPACTION_RESERVE_TOKENS,
    label: "压缩预留 token",
    unit: "token",
    notes:
      "上下文压缩时的预留量，压缩触发点是 SDK_CONTEXT_WINDOW 减去它（1M 减 600k 约等于 400k 处开始压缩），默认 600000。调大：更早、更频繁地压缩，摘要之后还剩充裕余量；调小：更晚压缩、压缩次数变少，但把更多原始上下文压在窗口里，接近上限时溢出风险更大。0 不生效（最小值 100000）。",
  },
  {
    key: "sdkMaxTokens",
    group: "advanced",
    kind: "int",
    min: 256,
    max: 65_536,
    fallback: () => SDK_MAX_TOKENS,
    label: "单轮输出 token 上限",
    unit: "token",
    notes:
      "引擎交给 sdk 的模型定义里的 maxTokens，也就是单轮最多生成多少 token，默认 8192（和 server.ts 的 DEFAULT_MAX_TOKENS 是两套值）。调大：一次能写更长的回答或更大的 diff，但更慢更贵，还可能撞上模型自己的上限；调小：回答更短更快，长文件改写容易被截断。0 不生效（最小值 256）。",
  },
]

const BY_KEY = new Map<string, SettingSpec>(SETTING_SPECS.map((spec) => [spec.key, spec]))

export function settingSpec(key: string): SettingSpec | undefined {
  return BY_KEY.get(key)
}

export const SETTING_KEYS: readonly string[] = SETTING_SPECS.map((spec) => spec.key)
