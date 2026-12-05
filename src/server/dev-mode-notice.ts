import { openSession } from "../engine/durable.ts"
import { errorMessage } from "../memory/events.ts"
import { LOG_ID } from "./agents.ts"

export const DEV_MODE_TOOL_NAMES = ["apply_proposal", "reverify_proposal", "self_edit"] as const

export const DEV_MODE_NOTICE_LEAD = "dev-mode"

export const DEV_MODE_NOTICE_MARK = "本轮的工具面"

export function devModeNotice(devMode: boolean): string {
  const tools = DEV_MODE_TOOL_NAMES.join(" / ")
  if (devMode) {
    return (
      `${DEV_MODE_NOTICE_LEAD} 已开，${DEV_MODE_NOTICE_MARK}多出 ${tools}：` +
      "apply_proposal 读完提案的 diff 和 checks 再合入，reverify_proposal 重跑那套闸门，" +
      "self_edit 派一个 worker 改自己的源码。"
    )
  }
  return (
    `${DEV_MODE_NOTICE_LEAD} 已关，${DEV_MODE_NOTICE_MARK}是基础那一套；` +
    `${tools} 跟着这个开关起落：要用它们的时候先把它打开。`
  )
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
