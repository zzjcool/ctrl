import { DEFAULT_FOCUS_STALL_MINUTES } from "./defaults.ts"
import { SETTING_AMOUNT_CEILING } from "./limits.ts"
import type { SettingSpec } from "./spec.ts"

export const FOCUS_AUTOMATION_SPECS: readonly SettingSpec[] = [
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
]
