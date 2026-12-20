import {
  DEFAULT_OBSERVE_MAX_LOOP_LAG_P99_MS,
  DEFAULT_OBSERVE_MAX_WORKER_TIMEOUT_RATE_PCT,
  DEFAULT_OBSERVE_MAX_WORKTREES,
  DEFAULT_OBSERVE_MIN_CACHE_HIT_RATE_PCT,
  DEFAULT_OBSERVE_MIN_PROMPT_TOKENS,
} from "./defaults.ts"
import {
  MAX_TIMER_MS,
  SETTING_AMOUNT_CEILING,
  SETTING_COUNT_CEILING,
  SETTING_PERCENT_CEILING,
} from "./limits.ts"
import type { SettingSpec } from "./spec.ts"

export const OBSERVE_SETTING_SPECS: readonly SettingSpec[] = [
  {
    key: "observeMaxWorktrees",
    group: "tuning",
    block: "observe",
    tier: "basic",
    kind: "int",
    min: 0,
    max: SETTING_COUNT_CEILING,
    fallback: () => DEFAULT_OBSERVE_MAX_WORKTREES,
    label: "滞留 worktree 上限",
    unit: "个",
    notes:
      "观测页「滞留 worktree」告警和每日健康体检共用的上限，默认 10 个：当前 worktree 总数超过它就标红，不超过时显示余量。" +
      "调大：能容忍更多滞留 worktree 才告警，适合并行 worker 多的机器；调小：更早提醒清理。0 表示只要有滞留 worktree 就告警。" +
      "观测页与体检每次读取时实时读这项设置，改完立刻生效、不用重启。",
  },
  {
    key: "observeMaxWorkerTimeoutRatePct",
    group: "tuning",
    block: "observe",
    tier: "basic",
    kind: "int",
    min: 0,
    max: SETTING_PERCENT_CEILING,
    fallback: () => DEFAULT_OBSERVE_MAX_WORKER_TIMEOUT_RATE_PCT,
    label: "worker 超时率上限",
    unit: "%",
    notes:
      "观测页「worker 超时率」告警和每日健康体检共用的上限，按百分比计，默认 25（即 25%）：窗口内超时率严格超过它就标红。" +
      "调大：更宽容，只有超时占比很高才告警；调小：更敏感，零星超时也会提醒。0 表示只要有超时率就告警。" +
      "观测页与体检每次读取时实时读这项设置，改完立刻生效、不用重启。",
  },
  {
    key: "observeMaxLoopLagP99Ms",
    group: "tuning",
    block: "observe",
    tier: "basic",
    kind: "int",
    min: 0,
    max: MAX_TIMER_MS,
    fallback: () => DEFAULT_OBSERVE_MAX_LOOP_LAG_P99_MS,
    label: "event loop P99 卡顿阈值",
    unit: "毫秒",
    notes:
      "观测页「event loop P99 卡顿」告警、卡顿曲线阈值线和每日健康体检共用的上限，单位毫秒，默认 500：P99 超过它就标红。" +
      "调大：容许更长的单次阻塞，告警更少；调小：对卡顿更敏感，更早发现阻塞。0 表示 P99 大于 0 就告警。" +
      "观测页与体检每次读取时实时读这项设置，改完立刻生效、不用重启。",
  },
  {
    key: "observeMinCacheHitRatePct",
    group: "tuning",
    block: "observe",
    tier: "basic",
    kind: "int",
    min: 0,
    max: SETTING_PERCENT_CEILING,
    fallback: () => DEFAULT_OBSERVE_MIN_CACHE_HIT_RATE_PCT,
    label: "提示缓存命中率下限",
    unit: "%",
    notes:
      "观测页「提示缓存命中率」告警和每日健康体检共用的最低命中率，按百分比计，默认 20（即 20%）：窗口内 prompt token 达到判定下限后才参与判定，命中率低于它就标红。" +
      "调大：要求更高命中率、更早告警；调小：更宽松，只有命中率很低才告警。" +
      "观测页与体检每次读取时实时读这项设置，改完立刻生效、不用重启。",
  },
  {
    key: "observeMinPromptTokens",
    group: "tuning",
    block: "observe",
    tier: "basic",
    kind: "int",
    min: 0,
    max: SETTING_AMOUNT_CEILING,
    fallback: () => DEFAULT_OBSERVE_MIN_PROMPT_TOKENS,
    label: "缓存命中率判定最小 prompt",
    unit: "token",
    notes:
      "观测页「提示缓存命中率」和每日健康体检判定前要求窗口内至少有多少 prompt token，单位 token，默认 20000：样本太少时命中率不参与告警与判定。" +
      "调大：样本要求更足、误报更少；调小：小流量也能较早判定。" +
      "观测页与体检每次读取时实时读这项设置，改完立刻生效、不用重启。",
  },

]
