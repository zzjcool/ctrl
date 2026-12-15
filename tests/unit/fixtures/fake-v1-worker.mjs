#!/usr/bin/env node
import { appendFileSync } from "node:fs"

const mode = process.env.FAKE_V1_MODE ?? "frames"
const marker = process.env.FAKE_V1_MARKER ?? ""
const jobId = "fake-v1-worker"
let seq = 0

const event = (kind, data) => ({ v: 2, type: "event", jobId, seq: (seq += 1), kind, at: new Date().toISOString(), data })
const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const settled = (outcome, code, usage) => ({
  v: 2,
  type: "settled",
  jobId,
  outcome,
  code,
  ...(usage === undefined ? {} : { usage }),
  at: new Date().toISOString(),
})

const usageA = { calls: 1, promptTokens: 120, completionTokens: 34, cachedTokens: 64, totalTokens: 154, model: "workbuddy/deepseek-v4.1-flash" }
const usageB = { calls: 1, promptTokens: 10, completionTokens: 5, cachedTokens: 0, totalTokens: 15, model: "workbuddy/deepseek-v4.1-flash" }

if (mode === "frames") {
  emit(event("log", { text: `args: ${process.argv.slice(2).join(" ")}` }))
  emit(event("session", {}))
  emit(event("thinking", { text: "先看目录再回答。" }))
  emit(event("tool_call", { toolCallId: "call-1", toolName: "bash", args: { command: "ls" } }))
  emit(event("tool_result", { toolCallId: "call-1", toolName: "bash", result: "README.md\nsrc\n", isError: false }))
  emit(event("text", { text: "顶层有 README.md 和 src。" }))
  emit(event("turn_end", {}))
  emit(event("usage", { usage: usageA }))
  emit(event("usage", { usage: usageB }))
  emit(settled("exited", 0))
  process.exitCode = 0
} else if (mode === "settled-usage") {
  emit(event("usage", { usage: usageA }))
  emit(event("text", { text: "一句话。" }))
  emit(event("turn_end", {}))
  emit(settled("exited", 0, { calls: 2, promptTokens: 300, completionTokens: 40, cachedTokens: 128, totalTokens: 340, model: "workbuddy/deepseek-v4.1-flash" }))
  process.exitCode = 0
} else if (mode === "quiet") {
  process.on("SIGTERM", () => {
    appendFileSync(marker, "SIGTERM\n")
    process.exit(0)
  })
  emit(event("session", {}))
  emit(event("text", { text: "还在做。" }))
  emit(event("turn_end", {}))
  setInterval(() => undefined, 50)
} else if (mode === "no-settled") {
  emit(event("log", { text: "args: done" }))
  emit(event("text", { text: "我要走了。" }))
  emit(event("turn_end", {}))
  process.exitCode = 4
} else if (mode === "settled-then-fail") {
  emit(event("text", { text: "先说完成。" }))
  emit(event("turn_end", {}))
  emit(settled("exited", 0))
  process.exitCode = 3
} else if (mode === "multiline") {
  emit(event("text", { text: "## 完成\n\n- 第一项\n- 第二项" }))
  emit(event("turn_end", {}))
  emit(settled("exited", 0))
  process.exitCode = 0
} else {
  process.stderr.write(`fake-v1-worker: unknown mode ${mode}\n`)
  process.exitCode = 2
}
