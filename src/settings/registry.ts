import {
  DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS,
  DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS,
  DEFAULT_WORKER_BACKEND,
  WORKER_BACKENDS,
  DEFAULT_DREAM_REASONING_EFFORT,
  DEFAULT_DURABLE_RESUME_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_IDLE_MINUTES,
  DEFAULT_HEARTBEAT_MAX_PER_DAY,
  DEFAULT_HEARTBEAT_SAFETY_MS,
  DEFAULT_HEARTBEAT_TICK_MS,
  DEFAULT_HEARTBEAT_TOKEN_BUDGET,
  DEFAULT_MAX_INBOX_PENDING,
  DEFAULT_NOTICE_REPORT_DEBOUNCE_MS,
  DEFAULT_SCHEDULER_COOLDOWN_MS,
  DEFAULT_SCHEDULER_DEBOUNCE_MS,
  DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY,
  DEFAULT_SCHEDULER_TICK_MS,
  DEFAULT_SCHEDULER_TOKEN_BUDGET,
  DREAM_IDLE_MS,
  DREAM_TICK_MS,
  MAX_PENDING_ATTEMPTS,
  MAX_SEARCH_CHARS,
  MAX_SEARCH_QUERIES,
  PENDING_RETRY_MS,
  SDK_MAX_TOKENS,
} from "./defaults.ts"
import {
  DEFAULT_LLM_BASE_URL,
  DEFAULT_LLM_MODEL,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_TURN_MODEL,
  MODEL_INHERIT,
  REASONING_EFFORT_VALUES,
} from "../shared/llm-defaults.ts"
import {
  DEFAULT_JOB_TIMEOUT_MINUTES,
  DEFAULT_LIST_LIMIT,
  DEFAULT_MAX_QUEUED_JOBS,
  DEFAULT_MAX_WORKERS,
  DEFAULT_STALL_MINUTES,
  MAX_LIST_LIMIT,
  STALL_GRACE_MS,
} from "./job-defaults.ts"
import { MAX_TIMER_MS, SDK_MAX_TOKENS_CEILING, SETTING_AMOUNT_CEILING, SETTING_COUNT_CEILING, SETTING_ROW_CEILING, SETTING_TOKEN_CEILING } from "./limits.ts"
import { knownModels } from "./models.ts"
import { FOCUS_AUTOMATION_SPECS } from "./registry-focus.ts"
import type {
  SettingBlock,
  SettingGroup,
  SettingKind,
  SettingSpec,
  SettingTier,
  SettingValue,
} from "./spec.ts"

export type { SettingBlock, SettingGroup, SettingKind, SettingSpec, SettingTier, SettingValue } from "./spec.ts"

export const SETTING_SPECS: readonly SettingSpec[] = [
  {
    key: "maxWorkers",
    group: "core",
    block: "jobs",
    tier: "basic",
    kind: "int",
    min: 1,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_MAX_WORKERS,
    label: "worker 并发上限",
    unit: "个",
    notes:
      "同时最多跑几个 worker，默认 6。调大：一次能并行更多任务，已经在排队的任务会立刻启动，不用等某个 worker 退出、也不用重启，但每轮 LLM 调用也更多、更烧额度和机器；调小：并发更省，不会杀掉正在跑的 worker，只是不再启动新的，多出来的那几个照常跑完，再新来的任务进队列等空位。0 不生效（最小值 1，上限 999），改完立刻生效，不用重启。优先级：设置页/API 显式改过的值 > ctrl serve --max-workers 传进来的值 > 代码默认 6；flag 只在设置里还没有这项时写入，之后以设置页为准。",
  },
  {
    key: "focusMaxConcurrent",
    group: "core",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS,
    label: "focus 子 agent 全局并发上限",
    unit: "个",
    notes:
      "所有 focus 同时最多跑几个 dispatch_subagent / dispatch_workers 派出去的 worker，默认 8（旧版写死在代码里是 4）。" +
      "调大：多条 focus 可以同时各自铺开一批 worker；调小：总并发更省、更不容易撞到模型限流。" +
      "0 表示不设这个上限。实际生效值还会被 maxWorkers 压一次，取两者里更小的那个，免得 focus worker 和 delegate 的 job 抢穿同一台机器的额度。" +
      "它在下一次派发时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "focusMaxPerFocus",
    group: "core",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS,
    label: "单 focus 子 agent 并发上限",
    unit: "个",
    notes:
      "一条 focus 同时最多跑几个自己派出去的 worker，默认 4（旧版写死在代码里是 2）。" +
      "调大：一条 focus 能一次并发更多 worker（dispatch_workers 的批次上限也跟着放大）；调小：单条 focus 并发更省。" +
      "一次 dispatch_workers 批次里的 N 个任务要么整批拿到空位、要么整批被拒，不会只起一半。" +
      "0 表示不设这个上限。它在下一次派发时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "maxQueuedJobs",
    group: "core",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_MAX_QUEUED_JOBS,
    label: "排队上限",
    unit: "个",
    notes:
      "并发满了以后最多排队几个任务，默认 8。调大：突发任务都能排在队里、少收到拒绝；调小：队列更浅，排不进来的直接拒绝。0 表示关闭排队，并发满时 delegate 直接拒绝而不是入队。改完立刻生效。",
  },
  {
    key: "jobTimeoutMinutes",
    group: "core",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => DEFAULT_JOB_TIMEOUT_MINUTES,
    label: "任务硬超时",
    unit: "分钟",
    notes:
      "worker 跑多久算超时被强杀，单位分钟，默认 120（2 小时）。调大：长任务不容易被打断；调小：卡住的任务更快被清掉，但正在跑的长任务会被提前杀掉。0 表示关闭硬超时，任务可以一直跑。改完立刻生效。优先级：设置页/API 显式改过的值 > ctrl serve --job-timeout 传进来的值 > 代码默认 120；flag 只在设置里还没有这项时写入。",
  },
  {
    key: "stallMinutes",
    group: "core",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => DEFAULT_STALL_MINUTES,
    label: "stall 判定分钟数",
    unit: "分钟",
    notes:
      "worker 日志多久没有新输出就判定卡死并强杀，单位分钟，默认 8。调大：慢但还在干活的任务不会被误杀；调小：真卡死的任务更快被回收，但输出稀疏的长任务容易误判。0 表示关闭 stall 检测。这里只管 worker 任务；focus agent 的卡死通知看 focusStallMinutes。改完立刻生效。优先级：设置页/API 显式改过的值 > ctrl serve --stall-minutes 传进来的值 > 代码默认 8；flag 只在设置里还没有这项时写入。",
  },
  {
    key: "stallGraceMs",
    group: "core",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: MAX_TIMER_MS,
    fallback: () => STALL_GRACE_MS,
    label: "stall 宽限期",
    unit: "毫秒",
    notes:
      "stall 判定的宽限期，单位毫秒，默认 120000（2 分钟）：任务启动后这段时间内不管输出多旧都不做 stall 判断。调大：冷启动慢的任务更安全、误杀更少；调小：刚起来就停住的任务更快被抓出来。注意这里的 0 和其他三项相反：不是关闭，而是没有宽限期、立刻判定；要关掉 stall 检测请设 stallMinutes=0。改完立刻生效。",
  },

  {
    key: "durableResumeTimeoutMs", group: "core", block: "model", tier: "advanced", kind: "int",
    min: 1_000, max: MAX_TIMER_MS, fallback: () => DEFAULT_DURABLE_RESUME_TIMEOUT_MS, label: "durable 恢复等待上限", unit: "毫秒",
    notes:
      "durable 崩溃后重开时，进程要等上一轮没答完的输入跑完才接着干；这是那次等待的上限，单位毫秒，默认 120000（2 分钟）。" +
      "调大：被 kill 的那一轮模型请求更可能在重开后自己跑完，不用重发、不重计额度；调小：重开更快回到可用，但慢模型那一轮会被判超时，以 error{fatal:true} 收场。等待期间再提交同一条问就是复用它，不重复发请求；超时只在日志里写一条 error，durable 存储本身不受影响。环境变量 CTRL_DURABLE_RESUME_MS 优先于本项（一次性排障用，不落库）；它只在 durable 引擎处理未答完的输入时读，改完下一轮就生效，不用重启。",
  },
  {
    key: "modelsUri",
    group: "core",
    block: "model",
    tier: "advanced",
    kind: "string",
    fallback: () => "",
    label: "模型列表地址",
    notes:
      "模型列表从哪里拉，默认留空，留空就用 baseUrl 拼出 {baseUrl}/models 推导（baseUrl 取环境变量 PI_DURABLE_BASE_URL，没设就是内置的 " +
      `${DEFAULT_LLM_BASE_URL}，所以默认地址是 ${DEFAULT_LLM_BASE_URL}/models）。` +
      "服务端按 OpenAI 的 GET /v1/models 格式返回 {\"data\":[{\"id\":\"模型名\"}]}，只有 data 里那些 id 会并进下面的模型白名单，" +
      "静态来源一个都不会被挤掉；启动时拉一次，之后每 5 分钟在后台刷新一次，拉取在服务端内部完成、设置面板只读内存里那份缓存，" +
      "所以服务端一时不可达也不会让面板等响应。改了这项下一次刷新就生效、不用重启，服务端新增模型也就用不着再改配置重开。" +
      "OpenAI 的 /v1/models 要鉴权，所以 modelsUri 和 LLM 的 baseUrl 在同一个域名下时，拉取会带上和 LLM 调用相同的那把 key；" +
      "指向别的域名时不带任何 key，免得把它送给别家——那个地址要么公开可读，要么拉不到就回落到静态来源。" +
      "拉取失败（超时、非 2xx、返回的不是合法 JSON、data 不是数组、或者过滤完一个可用 id 都不剩）时保留上一次成功的结果，" +
      "从没成功过就只用静态来源，名单不会因为服务端一时不可用而变短。",
  },
  {
    key: "turnModel",
    group: "core",
    block: "model",
    tier: "basic",
    kind: "enum",
    optionsOf: () => knownModels(),
    allowUnknownValue: true,
    fallback: () => MODEL_INHERIT,
    label: "对话模型",
    notes:
      "每轮对话（含 wake 唤醒轮和 heartbeat 轮）用哪个 model，默认 inherit，也就是跟随代码默认 " +
      `${DEFAULT_TURN_MODEL}、ctrl serve --model 传进来的值或日志里记下的 model。` +
      "可选值是一份白名单，取 config.json 的 models 数组、环境变量 CTRL_MODELS（逗号分隔，PI_DURABLE_MODEL 也会并入）和内置的 " +
      `${DEFAULT_TURN_MODEL}、${DEFAULT_LLM_MODEL} 的并集，内置那两个永远在名单里，配置里列了别的模型也不会把它们挤掉；` +
      "除此之外，modelsUri 指向的服务如果按 OpenAI 格式给出模型列表，它返回的模型 id 也会并进这份白名单，每种来源都只是追加、不会把别的来源挤掉，" +
      "后台每 5 分钟刷新一次；拉取失败时保留上一次成功的结果、并回落到上面这些静态来源，名单不会因此变短。" +
      "因为 inherit 指向的就是内置 model，把内置 model 写进来必须一直合法。inherit 永远可选，每次读取先比 config.json 的 mtime 和大小、" +
      "没变就直接用上一次的结果，改了才重读，改完配置不用重启。" +
      "换成具体 model 后下一次 LLM 调用就会按新 model 重建 client 并立刻生效，不用重启；model 没变时 client 复用，没有额外开销。" +
      "白名单以外的名字写入会被直接拒绝（400），既不写库也不影响正在跑的轮次，错字写不进来；库里已经存着的旧名字仍然会显示出来，" +
      "只是标成当前已不可用，实际调用回落到 inherit。压缩（dreamModel）和 scheduler 各有一项，跟这里互不影响。",
  },
  {
    key: "dreamModel",
    group: "core",
    block: "model",
    tier: "advanced",
    kind: "enum",
    optionsOf: () => knownModels(),
    allowUnknownValue: true,
    fallback: () => MODEL_INHERIT,
    label: "压缩模型",
    notes:
      "压缩（离线把 raw 记忆整理成 live）用哪个 model，默认 inherit，也就是沿用当前 agent 的模型。" +
      "可选值是一份白名单，取 config.json 的 models 数组、环境变量 CTRL_MODELS（逗号分隔，PI_DURABLE_MODEL 也会并入）和内置的 " +
      `${DEFAULT_TURN_MODEL}、${DEFAULT_LLM_MODEL} 的并集，内置那两个永远在名单里，配置里列了别的模型也不会把它们挤掉；` +
      "除此之外，modelsUri 指向的服务如果按 OpenAI 格式给出模型列表，它返回的模型 id 也会并进这份白名单，每种来源都只是追加、不会把别的来源挤掉，" +
      "后台每 5 分钟刷新一次；拉取失败时保留上一次成功的结果、并回落到上面这些静态来源，名单不会因此变短。" +
      "inherit 永远可选，每次读取先比 config.json 的 mtime 和大小、没变就用上一次的结果，改了才重读。" +
      "换成具体 model 后下一次压缩就会用新 model，立刻生效、不用重启；model 没变时 client 复用。" +
      "压缩比对话便宜，想省钱可以把这里单独调到一个轻的 model，而不影响对话用的 turnModel。白名单以外的名字写不进来（400），" +
      "库里已存的旧名字照样显示但标成当前已不可用，实际调用回落到 inherit。",
  },
  {
    key: "schedulerModel",
    group: "core",
    block: "model",
    tier: "advanced",
    kind: "enum",
    optionsOf: () => knownModels(),
    allowUnknownValue: true,
    fallback: () => MODEL_INHERIT,
    label: "scheduler 模型",
    notes:
      "scheduler 自动推进 focus 时用哪个 model，默认 inherit，也就是沿用当前 agent 的模型。" +
      "可选值是一份白名单，取 config.json 的 models 数组、环境变量 CTRL_MODELS（逗号分隔，PI_DURABLE_MODEL 也会并入）和内置的 " +
      `${DEFAULT_TURN_MODEL}、${DEFAULT_LLM_MODEL} 的并集，内置那两个永远在名单里，配置里列了别的模型也不会把它们挤掉；` +
      "除此之外，modelsUri 指向的服务如果按 OpenAI 格式给出模型列表，它返回的模型 id 也会并进这份白名单，每种来源都只是追加、不会把别的来源挤掉，" +
      "后台每 5 分钟刷新一次；拉取失败时保留上一次成功的结果、并回落到上面这些静态来源，名单不会因此变短。" +
      "inherit 永远可选，每次读取先比 config.json 的 mtime 和大小、没变就用上一次的结果，改了才重读。" +
      "换成具体 model 后下一次自动调度轮次就用新 model，立刻生效、不用重启；model 没变时 client 复用。" +
      "自动调度是无人监督的轮次，想让它的模型和对话分开就改这里，不影响 turnModel。白名单以外的名字写不进来（400），" +
      "库里已存的旧名字照样显示但标成当前已不可用，实际调用回落到 inherit。",
  },
  {
    key: "turnEffort",
    group: "core",
    block: "model",
    tier: "basic",
    kind: "enum",
    options: REASONING_EFFORT_VALUES,
    fallback: () => DEFAULT_REASONING_EFFORT,
    label: "对话 reasoning effort",
    notes:
      "每轮对话的 reasoning effort，默认 max（代码默认）。可选 off / low / medium / high / max：off 最省最快、思考最少，max 想得最久也最贵。" +
      "它每次请求都重新读，改完下一次 LLM 调用就用新值，连 client 都不用重建、不用重启。" +
      "优先级：设置页/API 显式改过的值 > ctrl serve --reasoning-effort 或 PI_DURABLE_REASONING_EFFORT > 代码默认 max；" +
      "没显式改过时这里显示的是代码默认，实际生效值可能来自 flag。",
  },
  {
    key: "dreamEffort",
    group: "core",
    block: "model",
    tier: "advanced",
    kind: "enum",
    options: REASONING_EFFORT_VALUES,
    fallback: () => DEFAULT_DREAM_REASONING_EFFORT,
    label: "压缩 reasoning effort",
    notes:
      "压缩的 reasoning effort，默认 off（代码默认，config.json 里的 dreamReasoningEffort 也能设）。" +
      "可选 off / low / medium / high / max：调高会让压缩想得更细、整理出的记忆更准，但更慢更贵；调低更省。" +
      "优先级：设置页/API 显式改过的值 > config.json 的 dreamReasoningEffort > 代码默认 off；" +
      "显式改过的值下一次压缩就生效，连 client 都不用重建、不用重启。没显式改过时这里显示代码默认 off。",
  },
  {
    key: "schedulerEffort",
    group: "core",
    block: "model",
    tier: "advanced",
    kind: "enum",
    options: REASONING_EFFORT_VALUES,
    fallback: () => DEFAULT_REASONING_EFFORT,
    label: "scheduler reasoning effort",
    notes:
      "scheduler 自动推进 focus 时的 reasoning effort，默认 max（代码默认）。" +
      "可选 off / low / medium / high / max：调高更会挑下一步该做什么，但每轮更慢更贵；调低更省，适合 focus 简单、只要照着做的场景。" +
      "它每次请求都重新读，改完下一次自动调度轮次就用新值，不用重启。" +
      "优先级：设置页/API 显式改过的值 > ctrl serve --reasoning-effort 或 PI_DURABLE_REASONING_EFFORT > 代码默认 max；" +
      "没显式改过时这里显示的是代码默认。",
  },
  {
    key: "heartbeatIdleMinutes",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => DEFAULT_HEARTBEAT_IDLE_MINUTES,
    label: "heartbeat 空闲分钟数",
    unit: "分钟",
    notes:
      "主 agent 空闲多久以后 heartbeat 才允许自发开一轮，单位分钟，默认 60。" +
      "调大：更少自己找活干，打扰更少、额度更省；调小：一闲下来就更主动地推进 focus 和待办提案。" +
      "0 表示关闭 heartbeat，这是关掉它的唯一开关。它每次 tick 判断时都重新读，改完立刻生效、不用重启；" +
      "只有在 tick 周期到了以后才会看出来，想连 tick 周期一起改得重启。" +
      "优先级：设置页/API 显式改过的值 > ctrl serve --heartbeat 传进来的值 > 代码默认 60；flag 只在设置里还没有这项时写入，之后以设置页为准。",
  },
  {
    key: "heartbeatMaxPerDay",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_HEARTBEAT_MAX_PER_DAY,
    label: "heartbeat 每天上限",
    unit: "次",
    notes:
      "heartbeat 一天最多自发开几轮，默认 4 次。" +
      "调大：一天能自己推进更多轮，无人值守时更活跃，但也更烧额度；调小：更克制，留额度给人发起的对话。" +
      "0 表示不限次数（每天都会尝试，只受 heartbeatIdleMinutes、heartbeatTokenBudget 和焦点是否有活约束）；想彻底不跑 heartbeat 就把 heartbeatIdleMinutes 设成 0。" +
      "它按自然日计数（本地时区），每次 tick 判断时重新读，改完立刻生效、不用重启。" +
      "优先级：设置页/API 显式改过的值 > ctrl serve --heartbeat-max 传进来的值 > 代码默认 4；flag 只在设置里还没有这项时写入，之后以设置页为准。",
  },
  {
    key: "heartbeatTokenBudget",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_TOKEN_CEILING,
    fallback: () => DEFAULT_HEARTBEAT_TOKEN_BUDGET,
    label: "heartbeat 每日 token 预算",
    unit: "token",
    notes:
      "heartbeat 自己的每日 token 预算：当天累计花掉多少 billable token 以后就不再自发开新一轮，单位 token，默认 2500000。" +
      "它只算 heartbeat 自己开出来的回合，和 schedulerTokenBudget（scheduler 的预算）各管各的，两个额度互不占用。" +
      "调大：忙的时候也能继续自发推进，但一天下来更贵；调小：额度一用完就安静下来，把余额留给人的对话。" +
      "计费口径是「非缓存 token」：billable = (prompt - cached) + completion，缓存命中的 prompt 不算钱，和 schedulerTokenBudget 的口径一致；" +
      "单回合成本按排除旧行后的实测：命中缓存的回合中位约 2.5 千 billable（实测 n=3），冷启动回合约 15.7 万 billable（实测 n=1，样本偏少，只作量级参考）。" +
      "容量怎么估：(预算 - 已用) / 单回合成本，按当天实际的命中缓存比例往里套——命中缓存多的日子能撑很久，全冷启动的日子掉得很快，所以这里不给固定的回合数。" +
      "它和 heartbeatMaxPerDay 不是一个维度：maxPerDay 管次数（全局硬上限，一天最多开几轮），预算管花费（这些轮一共花掉多少 token）。全部冷启动时会先撞预算，全部命中缓存时预算基本形同虚设、真正卡住的是 maxPerDay。" +
      "更早写入的旧记录 cached_tokens = 0（缓存列是后加的），会被按 prompt + completion 全额计费，账面上的单回合成本因此高一个量级；那反映的是历史记账方式，不是现在的成本。" +
      "0 表示不限制（不是禁止 heartbeat，照常按空闲时间和 heartbeatMaxPerDay 来）。" +
      "超出预算后本次 tick 直接不启动，暂停到自然日切换（本地时区）后当天计费从 0 重新累计。" +
      "它每次 tick 判断时重新读当天用量，改完立刻生效、不用重启。" +
      "优先级：设置页/API 显式改过的值 > ctrl serve --heartbeat-budget 传进来的值 > 代码默认 2500000；flag 只在设置里还没有这项时写入，之后以设置页为准。",
  },
  {
    key: "schedulerTokenBudget",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_TOKEN_CEILING,
    fallback: () => DEFAULT_SCHEDULER_TOKEN_BUDGET,
    label: "scheduler 每日 token 预算",
    unit: "token",
    notes:
      "scheduler（自己找活干）当天累计花掉多少 token 以后就暂停自动派发，单位 token，默认 1000000。" +
      "调大：无人值守时能自己推进更多轮，但一天下来更贵；调小：额度一用完就停下来等你，余额留给人的对话。" +
      "它只算 scheduler 自己开出来的回合，和 heartbeatTokenBudget 无关，后者只管心跳。" +
      "它也只卡 scheduler 自己的对话回合：pump 直接给 focus 派 worker 是干活的路径，不按这个预算拦。" +
      "计费口径是「非缓存 token」：billable = (prompt - cached) + completion，缓存命中的 prompt 不算钱；状态条上的今日总量含缓存，所以那个数字会比预算跑得快。" +
      "单回合成本按排除旧行后的实测：命中缓存的调度回合中位约 3.7 千 billable（实测 n=19），冷启动回合约 22.7 万 billable（实测 n=2）。" +
      "容量怎么估：(预算 - 已用) / 单回合成本；命中缓存的比例一变，同样的预算能换来几十倍的差额，所以这里不给固定的回合数。" +
      "真正主控日常节奏的是 schedulerMaxAttemptsPerDay，不是这个预算：那条是「每条 focus 每天 10 次」，focus 越多当天总量越大，所以它按 focus 累加、并不封顶。预算只在极端情况下兜底，防止某一天把额度烧穿。" +
      "更早写入的旧记录 cached_tokens = 0（缓存列是后加的），会被按 prompt + completion 全额计费，账面上的单回合成本因此高一个量级；那反映的是历史记账方式，不是现在的成本。" +
      "0 表示不限制（不是禁止，照常按冷却和每天的尝试上限派发）。它每次派发判断时重新读当天用量，改完立刻生效、不用重启。" +
      "超出预算后 scheduler 暂停到自然日切换（本地时区），暂停原因会在状态接口和界面状态条上显示出来。",
  },
  {
    key: "heartbeatTickMs",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 1_000,
    max: MAX_TIMER_MS,
    fallback: () => DEFAULT_HEARTBEAT_TICK_MS,
    label: "heartbeat 巡检周期",
    unit: "毫秒",
    notes:
      "heartbeat 多久醒一次看该不该自发开一轮，单位毫秒，默认 60000（1 分钟）。" +
      "实际派发时刻由三个参数共同决定、取最严的那个（不是相加）：heartbeatTickMs 是多久看一次，heartbeatIdleMinutes 要求空闲够久（最后一次事件 + idleMinutes × 60000），heartbeatSafetyMs 要求 scheduler 上次派发已过去够久（上次派发 + safetyMs）；三个条件里最晚满足的那个才是最早能派发的时刻。" +
      "判断只在 tick 上发生，所以真正动手是「三个条件都满足之后的第一个 tick」，最坏再多等一个 tick 周期（把 tick 调大也就把这三个下界的兑现粒度调粗了）。" +
      "默认配置（tick 1 分钟、safety 5 分钟、idle 60 分钟）下通常由 idleMinutes 决定，想更快反应就把它和 idleMinutes 一起调小。" +
      "调大：更少唤醒、更省，但决定得更晚；调小：反应更快，代价是更频繁地查用量、计数器、焦点和提案（单次巡检实测0.5～2 毫秒，不包含跑起来的那个回合，1 分钟一次约 1～3 秒/天）。" +
      "上限 2147483647 不是推荐值，是 Node 定时器的 32 位上限：再大的毫秒数会溢出、几乎立刻触发，所以这一项挡在这里。想把它刹车回每小时一次就直接写 3600000（要重启），不用回退代码。" +
      "它是启动时一次性注册的 setInterval 周期，改完要重启才生效（不动态重建：重建时正在跑的回调会和新一轮叠跑，而回调里是同步 SQLite 查询，比等重启更危险）。" +
      "0 不生效（最小值 1000）；只想改「空闲多久才动手」用 heartbeatIdleMinutes，那个是立刻生效的。",
    restartRequired: true,
  },
  {
    key: "heartbeatSafetyMs",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: MAX_TIMER_MS,
    fallback: () => DEFAULT_HEARTBEAT_SAFETY_MS,
    label: "heartbeat 让位窗口",
    unit: "毫秒",
    notes:
      "scheduler 刚派发过以后，这段时间内 heartbeat 不介入，单位毫秒，默认 300000（5 分钟）。" +
      "它在这段时间里把空闲窗口让给 scheduler（避免两个自动回合抢同一段空闲、重复做同一件事），窗口过了才轮到 heartbeat 判断。" +
      "调大：scheduler 活跃时 heartbeat 更少插话，但空闲窗口被让出去更久，反应更慢；调小：heartbeat 更容易在 scheduler 之后接手，代价是可能和 scheduler 抢同一段空闲。" +
      "实际派发时刻是三道互相独立的时间下界同时满足的那一次检查，取最严、不是把三者加起来：本项管「scheduler 上次派发 + safetyMs」这条下界，heartbeatIdleMinutes 管「最后一次事件 + idleMinutes × 60000」那条下界，两条里更晚到的那条说了算；heartbeatTickMs 本身不是下界，只决定多久能看见下界被满足一次，所以真正动手的时刻是「最晚那条下界过了之后的第一个 tick」。" +
      "调大本项只会把「scheduler 之后」那条下界往后推，一旦 idleMinutes 那条更晚它就不再是决定因素，反过来也一样；两条下界从来不合并成一段更长的等待，所以调大本项也不会把 idleMinutes 的时间再算一遍。" +
      "0 表示不限制（scheduler 派发过也不挡 heartbeat，只受 tick 和 idleMinutes 约束），回退成旧行为不用改代码。" +
      "它和 tick 周期一样只在启动时读一次，改完要重启才生效。",
    restartRequired: true,
  },
  {
    key: "dreamIdleMinutes",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => DREAM_IDLE_MS / 60_000,
    label: "压缩空闲分钟数",
    unit: "分钟",
    notes:
      "主 agent 空闲多久以后才自动压缩一次记忆（把 raw 记忆整理成 live），单位分钟，默认 10。" +
      "调大：更少在活跃期打断，压缩更集中在长时间没人说话之后；调小：只要有新 raw 记忆、稍一空下来就整理。" +
      "空闲闸只看最后一次事件；raw 积压超过 3 小时（或 2 倍空闲窗口，取更长的）还会走 stale 兜底，不让 raw 永远排不上。" +
      "0 表示关闭自动压缩（手动 POST /api/compaction 与 ctrl compaction 不受影响，force 也不受）。" +
      "每轮跑完自动路径要冷却 15 分钟才会再起，raw 全是待批提案目标时不开 run 也不记账；" +
      "它每次 tick 判断时重新读，改完立刻生效、不用重启；" +
      "压缩多久醒一次是另一项 dreamTickMs，那个要重启。",
  },
  {
    key: "dreamTickMs",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 1_000,
    max: MAX_TIMER_MS,
    fallback: () => DREAM_TICK_MS,
    label: "压缩巡检周期",
    unit: "毫秒",
    notes:
      "压缩循环多久醒一次看该不该自动整理记忆，单位毫秒，默认 60000（1 分钟）。" +
      "调大：更少醒、更省，但空闲满足条件后可能要等更久才开工；调小：开工更及时，代价是更频繁地查 raw 计数和空闲时间。" +
      "它是启动时一次性注册的 setInterval 周期，改完要重启才生效（不动态重建：重建时正在跑的回调会和新一轮叠跑，而回调里是同步 SQLite 查询，比等重启更危险）。" +
      "0 不生效（最小值 1000）；只想改「空闲多久才整理」用 dreamIdleMinutes，那个是立刻生效的。",
    restartRequired: true,
  },
  {
    key: "schedulerCooldownMs",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: MAX_TIMER_MS,
    fallback: () => DEFAULT_SCHEDULER_COOLDOWN_MS,
    label: "scheduler 冷却时间",
    unit: "毫秒",
    notes:
      "同一条 focus 两次自动派发之间至少隔多久，单位毫秒，默认 60000（1 分钟）。" +
      "它是按每条 focus 分别算的：同一条 focus 刚派过又在冷却期内会再等一会儿，避免秒退秒重派；其他就绪的 focus 不受影响，同一个 tick 里照样可以并行派出。" +
      "调大：同一条 focus 不会连着推好几轮，给人留出反应时间，也更省额度；调小：焦点并行度高时推进更快，但容易出现连着自动开轮。" +
      "0 表示没有冷却，条件满足就派发。它每次派发判断时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "schedulerDebounceMs",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: MAX_TIMER_MS,
    fallback: () => DEFAULT_SCHEDULER_DEBOUNCE_MS,
    label: "scheduler 防抖窗口",
    unit: "毫秒",
    notes:
      "scheduler 收到 notify 后等多久再派发，用来把连着发生的几个事件合成一次，单位毫秒，默认 2000。" +
      "调大：一串事件只会触发一次调度，更省；调小：反应更快，但可能刚派发完又被下一个事件叫起来。" +
      "0 表示不防抖，收到 notify 立刻派发。它不是周期定时器，每次 notify 都按当前值重建计时，改完下一次 notify 就生效、不用重启。",
  },
  {
    key: "schedulerMaxAttemptsPerDay",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY,
    label: "scheduler 每条 focus 每天尝试上限",
    unit: "次",
    notes:
      "同一条 focus 一天最多被 scheduler 自动推进几次，到了就记一条 why 留在 open，第二天自动复活，默认 10 次。" +
      "调大：难题能多试几次；调小：更快放弃这一条、把接下来的机会让给别的 focus。" +
      "每条 focus 各有自己的计数，不是所有条目共享一个额度。" +
      "0 表示不限次数。它每次派发判断时重新读，改完立刻生效、不用重启。",
  },
  ...FOCUS_AUTOMATION_SPECS,
  {
    key: "schedulerTickMs",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 1_000,
    max: MAX_TIMER_MS,
    fallback: () => DEFAULT_SCHEDULER_TICK_MS,
    label: "scheduler 巡检周期",
    unit: "毫秒",
    notes:
      "scheduler 多久自己巡检一次有没有可推进的 focus，单位毫秒，默认 300000（5 分钟）。" +
      "调大：更少扫库、更省电，但事件之外的时机发现得更慢；调小：发现得快，代价是更频繁地查 focus 和依赖。" +
      "它是启动时一次性注册的 setInterval 周期，改完要重启才生效（不动态重建：重建时正在跑的回调会和新一轮叠跑，而回调里是同步 SQLite 查询，比等重启更危险）。" +
      "0 不生效（最小值 1000）。只想改「冷多长时间」用 schedulerCooldownMs，那个是立刻生效的。",
    restartRequired: true,
  },
  {
    key: "maxSearchChars",
    group: "tuning",
    block: "memory",
    tier: "basic",
    kind: "int",
    min: 200,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => MAX_SEARCH_CHARS,
    label: "search_context 结果字符上限",
    unit: "字符",
    notes:
      "search_context 单次返回的总字符预算，所有命中行加起来算，默认 2000 字符。调大：一次拿到更多原文、少翻几次页，但工具结果更长、更占上下文；调小：结果更短更省，但更容易看到“more hits withheld”的提示。0 不生效（最小值 200）。",
  },
  {
    key: "maxSearchQueries",
    group: "tuning",
    block: "memory",
    tier: "advanced",
    kind: "int",
    min: 1,
    max: SETTING_COUNT_CEILING,
    fallback: () => MAX_SEARCH_QUERIES,
    label: "search_context 批量查询上限",
    unit: "个",
    notes:
      "search_context 一次调用里最多接受几个查询词（queries 数组的长度上限），默认 4 个。调大：一次能并行检索更多说法、减少反复调用；调小：批量查询被砍掉，模型得多次调用同一个工具。最小值 1，不接受 0（至少得问一个问题）。",
  },
  {
    key: "maxPendingAttempts",
    group: "tuning",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => MAX_PENDING_ATTEMPTS,
    label: "失败 turn 自动重试次数",
    unit: "次",
    notes:
      "一条失败的 turn 最多累计尝试几次，达到这个数就不再自动重试，默认 3 次。调大：偶发失败更容易自愈，但坏请求会反复烧模型调用；调小：更快放弃，失败留在 pending 里等人工。0 表示不重试，失败一次就停。",
  },
  {
    key: "maxInboxPending",
    group: "tuning",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 1,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_MAX_INBOX_PENDING,
    label: "收件箱待消费上限",
    unit: "条",
    notes:
      "一个 turn 还在跑时还能往里塞多少条待消费消息，达到上限就回 429，默认 32 条。调大：连发消息更不容易被拒，但合并后的下一轮输入更长；调小：更早挡住刷屏，代价是运行中连发会被拒，得等这一轮结束再发。1 表示最多只排一条。",
  },
  {
    key: "noticeReportDebounceMs",
    group: "tuning",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: MAX_TIMER_MS,
    fallback: () => DEFAULT_NOTICE_REPORT_DEBOUNCE_MS,
    label: "交付汇报合并窗口",
    unit: "毫秒",
    notes:
      "Focus 终态通知写进日志后，后台等多久再把未汇报的通知合并成一轮主对话汇报，单位毫秒，默认 30000（30 秒）。窗口从第一条未汇报通知开始计时，窗口内到达的其它 Focus 终态并入同一批；同一 Focus 只报最新一条，已报过的重复 done 静默合并。调大：更容易合并成一轮、更不刷屏；调小：汇报来得更快，但一批交付可能拆成几轮。0 表示不等待，下一次空闲就汇报。已汇报游标持久保存在 memory.db，重启后不会重复汇报旧通知，也不会丢掉未汇报的那几条。",
  },
  {
    key: "pendingRetryMs",
    group: "tuning",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 1_000,
    max: MAX_TIMER_MS,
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
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 1,
    max: SETTING_ROW_CEILING,
    fallback: () => DEFAULT_LIST_LIMIT,
    label: "任务列表默认条数",
    unit: "条",
    notes:
      "GET /api/jobs 不带 limit 时返回多少条任务，也就是任务列表的默认分页大小，默认 20 条。调大：一页看得更多，但单次响应更大；调小：分页更细、要多翻几次。它的取值还会被 jobsListLimitMax 再压一次，永远不会超过那个硬上限。0 不生效（最小值 1）。",
  },
  {
    key: "jobsListLimitMax",
    group: "tuning",
    block: "jobs",
    tier: "advanced",
    kind: "int",
    min: 1,
    max: SETTING_ROW_CEILING,
    fallback: () => MAX_LIST_LIMIT,
    label: "任务列表硬上限",
    unit: "条",
    notes:
      "单个请求能要到的任务条数硬上限，?limit= 传再大也压到这个值，默认 200 条。调大：允许一次拉完整历史，响应可能很大；调小：强制分页，保护内存和带宽。它同时约束 jobsListLimit，所以要先改这个再改 jobsListLimit，否则后者会被它钳住。0 不生效（最小值 1）。",
  },
  {
    key: "sdkMaxTokens",
    group: "advanced",
    block: "model",
    tier: "advanced",
    kind: "int",
    min: 256,
    max: SDK_MAX_TOKENS_CEILING,
    fallback: () => SDK_MAX_TOKENS,
    label: "单轮输出 token 上限",
    unit: "token",
    notes:
      "durable 引擎交给 pi-ai 的模型定义里的 maxTokens，也就是单轮最多生成多少 token，默认 8192（和 server.ts 的 DEFAULT_MAX_TOKENS 是两套值）。调大：一次能写更长的回答或更大的 diff，但更慢更贵，还可能撞上模型自己的上限；调小：回答更短更快，长文件改写容易被截断。0 不生效（最小值 256）。",
  },
  {
    key: "codemodeMode",
    group: "advanced",
    block: "model",
    tier: "advanced",
    kind: "enum",
    options: ["on", "only"],
    fallback: () => "on",
    label: "codemode 模式",
    notes:
      "决定只读工具是直接声明给模型，还是只能通过 codemode 片段调用。" +
      "on（默认）：read / grep / find / ls 照旧直接声明，只是描述里多一行「怎么从片段里调」；" +
      "only：这些工具不再直接声明给模型，只能写在 codemode 片段里并发调用、只回片段自己的输出，" +
      "写工具、派发与提案类工具仍然直接声明，不进片段。" +
      "only 能把「一次请求只发一两条命令」的往返压成一次片段，代价是模型必须写对脚本；" +
      "本项每轮组装工具时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "theme",
    group: "advanced",
    block: "appearance",
    tier: "basic",
    kind: "enum",
    options: ["auto", "light", "dark"],
    fallback: () => "auto",
    label: "主题",
    notes:
      "界面配色，默认 auto，也就是跟随系统：auto 跟着操作系统的浅色/深色偏好走，系统切到深色时界面也跟着变深；light 固定浅色，dark 固定深色，系统怎么切都不动。" +
      "三个值以外写不进来（400），改完当场生效、下次打开页面也生效，不用重启 ctrl。" +
      "优先级：浏览器 localStorage 里那份 ctrl-theme 只是首屏防闪烁的缓存，打开页面时先按它上色，等服务端设置加载完再对齐成这里的值，之后一直以这里为准；" +
      "没访问过的设备本地没有缓存，会先按跟随系统画一帧、再翻到你选的主题，之后不再翻。",
  },
  {
    key: "palette",
    group: "advanced",
    block: "appearance",
    tier: "basic",
    kind: "enum",
    options: ["candy", "terracotta", "forest", "dusk"],
    fallback: () => "candy",
    label: "色系",
    notes:
      "界面色系，默认 candy，和上面的深浅色正交：深浅色决定亮暗，色系决定底子和强调色的色相，两轴各选各的、互不覆盖（暖陶也能配深色页）。" +
      "candy 是 styles.css 那套默认的中性色；terracotta 暖陶、forest 青柠森、dusk 霞紫写在 palettes.css 里，浅色和深色两套值都跟着换。" +
      "四个值以外写不进来（400），改完当场生效、下次打开页面也生效，不用重启 ctrl。" +
      "优先级：浏览器 localStorage 里那份 ctrl-palette 只是首屏防闪烁的缓存，打开页面时先按它上色，等服务端设置加载完再对齐成这里的值，之后一直以这里为准。",
  },
  {
    key: "timezone",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "string",
    fallback: () => "",
    label: "时区",
    notes:
      "用量按哪个时区切自然日，默认留空 = 跟随机器时区（ctrl 进程的 TZ，容器里通常是 UTC）。" +
      "填 IANA 时区名（如 Asia/Shanghai、America/New_York）以后，观测页的「今天/昨天」、近 N 天用量曲线，以及 heartbeat / scheduler 的每日 token 预算，都按这个时区的零点重新切分：" +
      "调成你所在的时区，跨零点那几小时的用量就落回你日历上的那一天；" +
      "留空或写错（+08:00 这种偏移写法、或者系统里不存在的名字）都不会报错，会静默回落成机器时区，日桶照旧算出来，所以改完看一眼「今天」的日期对不对。" +
      "它不改动已写入 usage 表的历史行，只影响按自然日归桶和「今日」的起点；改完下一次读取就生效，不用重启。",
  },
  {
    key: "workerBackend",
    group: "core",
    block: "jobs",
    tier: "advanced",
    kind: "enum",
    options: [...WORKER_BACKENDS],
    fallback: () => DEFAULT_WORKER_BACKEND,
    label: "focus worker 运行后端",
    notes:
      "focus 的 dispatch_subagent / dispatch_workers 把 worker 跑在哪：" +
      "inprocess（默认）在 focus-daemon 进程里直接用 pi 的 AgentSession 跑，不新起 OS 进程，也不占 job 队列槽位，" +
      "每个 worker 仍然各有自己的 git worktree、自己的 jobs/<id> 目录和 pi 会话日志，所以 worker 详情、live usage、/api/v1/jobs 都照旧能看；" +
      "job 是旧路径：每个 worker 起一个独立 pi 进程（--mode rpc），由 job runner 管并发和队列。" +
      "focus-daemon 不在 pi 后端（echo）或连不上时，即使设成 inprocess 也会自动退回 job，不会派不出去。" +
      "它在下一次派发时重新读，改完立刻生效、不用重启；已经在跑的 worker 不受影响。",
  },
  {
    key: "workerReworkContinue",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "enum",
    options: ["on", "off"],
    fallback: () => "on",
    label: "返工续用原会话",
    notes:
      "scheduler 给同一条 focus 返工时，默认 on：接着上一个 worker 的 pi 会话继续做，不换上下文。" +
      "on 的效果：这条 focus 上一个已经退出（成功、失败或被杀）的 worker 如果留下了会话，下一次派单会续用它——delegate 路径直接续做同一个 job 会话，self_edit 路径在新分支/新 worktree 上打开旧会话，于是模型还记着上一轮读过哪些文件、跑到哪一步、卡在哪里，返工不会从零重来；" +
      "tier 1 review 打回后的返工也走同一条路：在同一个 branch 上续做，改完重新验证，不新开提案。" +
      "找不到可续的会话（没写过 pi 日志、任务被归档、会话正被另一个 job 续做）时会退回今天的行为：全新 worktree、全新会话，原因写进 stderr。" +
      "off 就是完全回到以前：每次派单都是全新会话，上下文清零。它每次派单时重新读，改完下一次 scheduler 派单就生效，不用重启。",
  },
]

const BY_KEY = new Map<string, SettingSpec>(SETTING_SPECS.map((spec) => [spec.key, spec]))

export function settingSpec(key: string): SettingSpec | undefined {
  return BY_KEY.get(key)
}

export const SETTING_KEYS: readonly string[] = SETTING_SPECS.map((spec) => spec.key)
