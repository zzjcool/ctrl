import {
  DEFAULT_FOCUS_RESUME_MINUTES,
  DEFAULT_FOCUS_STALL_MINUTES,
  DEFAULT_FOCUS_WATCHDOG_MINUTES,
  DEFAULT_MAX_GOAL_CHILDREN,
  DEFAULT_MAX_RELAYS_PER_FOCUS,
  DEFAULT_MAX_SPLIT_FAN_OUT,
  DEFAULT_MAX_TRANSIENT_RETRIES,
  DEFAULT_MAX_WATCHDOG_RENEWALS,
} from "./defaults.ts"
import { SETTING_AMOUNT_CEILING, SETTING_COUNT_CEILING } from "./limits.ts"
import type { SettingSpec } from "./spec.ts"

export const FOCUS_AUTOMATION_SPECS: readonly SettingSpec[] = [
  {
    key: "maxRelaysPerFocus",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_MAX_RELAYS_PER_FOCUS,
    label: "focus 自动接力上限",
    unit: "轮",
    notes:
      "同一个 focus 上 worker 可以连续自动接力（报告 next）多少轮，默认 8 轮。" +
      "到了上限就熔断成 blocked 并写一条 focus_notice，把「还要不要接着做」交回给人，避免后台一轮接一轮地烧 token。" +
      "调大：长链条能自己在后台跑完；调小：更早停下来等人看一眼。" +
      "未消费修订的重派也计进这个额度，所以它同时是「修订兜底最多重派几次」的护栏。它每次推进时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "maxSplitFanOut",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 1,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_MAX_SPLIT_FAN_OUT,
    label: "focus 单次拆解上限",
    unit: "个",
    notes:
      "worker 报告 split 时一次最多能拆出多少个子任务，默认 6 个。" +
      "超过上限的拆分会被拒绝，focus 转成 blocked 并写一条 focus_notice，避免一次拆炸、把并发和额度全占住。" +
      "调大：大目标能一次铺开更多并行子项；调小：拆得更碎、更容易看清每一步。它每次拆解时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "maxGoalChildren",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 1,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_MAX_GOAL_CHILDREN,
    label: "focus 目标子任务总数上限",
    unit: "个",
    notes:
      "一个目标 focus 名下最多同时挂多少个子任务，默认 12 个，已经结束的不算。" +
      "拆分时如果现有未结束子项加上这批会超过上限，整批拆解被拒绝并停在 blocked 等人确认。" +
      "调大：目标可以分很多轮慢慢拆开；调小：逼迫先把已有的子项做完再拆新的。它每次拆解时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "focusResumeMinutes",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => DEFAULT_FOCUS_RESUME_MINUTES,
    label: "doing 闲置唤醒分钟数",
    unit: "分钟",
    notes:
      "标成 doing 的 focus 闲置多久以后允许唤醒续做，单位分钟，默认 30。" +
      "doing 的意思是「agent 自己在做」，scheduler 不会给它派 worker；上下文一切走，这条 focus 就悬着——不派活、不唤醒，只有闲置够久才会被捡回来接着做。" +
      "调大：更久才提醒一次，打扰更少、额度更省；调小：一停下来就更快续上，代价是连着唤醒、多花额度。" +
      "唤醒只开一轮对话，文本里带这条 focus 的文字、计划、当前阶段和断点，外加三个出口（接着做 / 改成 open 交回队列 / 改成 blocked 或 dropped）；它不会被派成 worker 任务，也不会自动翻状态。" +
      "冷却按 max(本项, 30) 分钟算，同一条 focus 24 小时内最多唤醒 3 次，正在被 turn 或引用它的 job 占用时一律跳过。" +
      "0 表示关闭：doing 完全不会被唤醒，行为和以前一样。它每次 tick 判断时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "focusWatchdogMinutes",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => DEFAULT_FOCUS_WATCHDOG_MINUTES,
    label: "focus 停滞看门狗分钟数",
    unit: "分钟",
    notes:
      "一条没结束的 focus 多久没有实质推进就算停滞、进台账等主对话续心跳，单位分钟，默认 30。" +
      "实质推进指 state / stage / checkpoint 真的变了：只要变了，看门狗自动归零重新起算 30 分钟，所以一场持续几小时的接力不会被当成停滞。" +
      "已经在等你回答（开着的问句）或还在等定时 signal 到点的 focus 不算停滞，不会重复催。" +
      "调大：催得更少、打扰更少；调小：停下来的 focus 更快被捡回来，代价是更频繁地花额度去确认。" +
      "0 表示关闭停滞台账：不记 due、也不催，行为和以前一样。它每次判断时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "focusStallMinutes",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => DEFAULT_FOCUS_STALL_MINUTES,
    label: "focus 卡死通知分钟数",
    unit: "分钟",
    notes:
      "focus agent 多久没有任何实质推进就发一条 stalled 系统通知，单位分钟，默认 15。" +
      "只看「是否还在推进」：actor 还在出新事件（流式文本/思考/工具结果）、step 数在涨、有工具正在执行、或者在等自己派出的 subagent/worker，都算在动，不会报。" +
      "连续这么久既没有新事件、也没有新 step、没有在跑的工具或子任务，才发一条提示；同一段停滞只报一次，等它重新动起来之后再停才会重新计数。" +
      "等服务重启后重新挂载的 focus 从挂载时刻起算，不会拿旧的更新时间误报。等人类回答的 blocked_user 不算停滞。" +
      "调大：通知更少；调小：真卡住时更快被告知。0 表示关闭卡死通知。改完立刻生效，不用重启。",
  },
  {
    key: "focusWatchdogMaxRenewals",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 1,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_MAX_WATCHDOG_RENEWALS,
    label: "focus 心跳自动续期上限",
    unit: "次",
    notes:
      "同一条 focus 最多能被自动续期几次心跳，默认 3 次，用完就把它交回给人、不再自动顺延。" +
      "每次续期把 next_check_at 往后推 focusWatchdogMinutes 分钟并记下 watchdog_note，续期次数落在 watchdog_renewals 上。" +
      "调大：长任务能在后台自己撑更久；调小：更早停下来等人看一眼，避免一条卡住的 focus 无限续命。" +
      "它每次续期时重新读，改完立刻生效、不用重启。",
  },
  {
    key: "maxTransientRetries",
    group: "core",
    block: "automation",
    tier: "advanced",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_MAX_TRANSIENT_RETRIES,
    label: "瞬时故障自动重试次数",
    unit: "次",
    notes:
      "worker 因为瞬时故障失败后自动退避重试几次，默认 2 次：第一次等 30 秒、第二次等 120 秒，再不行就正常失败升级。" +
      "瞬时故障指日志里出现 429 / rate limit / 5xx / ECONNRESET / ETIMEDOUT / ENOTFOUND / fetch failed / network error / git index.lock / stall 中止这类可以重来一次的迹象；" +
      "测试失败、编译错、权限错这类确定性失败一律不重试，直接照常结算。" +
      "重试期间 focus 停在 blocked，阻塞项是 signal transient-retry，后台到点自动解锁并经 scheduler 续用原会话重派，不打扰人；次数用完才写失败通知。" +
      "调大：网络抖动多的环境能多扛几次，后台自己恢复的机会更大；调小：更快把问题交回给人，少烧几轮额度。" +
      "0 表示关闭自动重试，所有失败都按确定性失败处理。它每次结算失败时重新读，改完立刻生效、不用重启。",
  },
]
