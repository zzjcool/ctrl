import { openSession } from "../engine/durable.ts"
import { errorMessage } from "../memory/events.ts"
import { LOG_ID } from "./agents.ts"

export const DEV_MODE_NOTICE_LEAD = "dev-mode"

export const DEV_MODE_NOTICE_MARK = "控制台的面板开关"

export const DEV_MODE_NOTICE_SURFACE =
  "你的工具面没有变化：提案一直由 proposal_action 处理（action=apply / reverify / discard），" +
  "改源码的提案一直由 scheduler 按 focus 走 self-edit 派单。"

export function devModeNotice(devMode: boolean): string {
  const panels = devMode ? "显示提案面板与自改面板" : "收起提案面板与自改面板"
  return `${DEV_MODE_NOTICE_LEAD} 已${devMode ? "开" : "关"}。它只是${DEV_MODE_NOTICE_MARK}：控制台现在${panels}。${DEV_MODE_NOTICE_SURFACE}`
}

export function appendDevModeNotice(input: { agentHome: string; devMode: boolean }): string {
  const text = devModeNotice(input.devMode)
  try {
    openSession(LOG_ID, { home: input.agentHome }).appendUserMessage(text)
  } catch (error) {
    process.stderr.write(`ctrl: ${DEV_MODE_NOTICE_LEAD} notice could not be logged: ${errorMessage(error)}\n`)
  }
  return text
}
