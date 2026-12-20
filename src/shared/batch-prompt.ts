export const MAIN_BATCH_TOOL_GUIDANCE =
  "Batching: emit independent tool calls together in a single turn so they run in parallel instead of spreading them across serial turns. " +
  "Group parallel read-only lookups in one turn: focus_inspect, job_status, search_context, recall, role_list, role_get, capability_list, capability_get and tool_help, " +
  "and issue independent routing and management actions together as well, including multiple focus_open, focus_message, focus_drop, answer_question, remember, role_create, role_update, role_delete, capability_create, capability_update and capability_delete calls. " +
  "Whenever one call acts on several targets, actively prefer the tool's batch parameter over repeated single-target calls: " +
  "focus_open(items), focus_inspect(focus_ids), focus_drop(focus_ids), job_status(ids), job_stop(ids), search_context(queries), " +
  "recall(patterns for grep / ids for read), remember(entries), memory_pin(ids), view_image(paths) and tool_help(names)."

export const FOCUS_CODEMODE_AND_BATCH_GUIDANCE =
  "Code Mode：多文件 read、批量 grep/find 搜索、多条 bash 命令或需要筛选/聚合大输出时，优先用 codemode 写一段 JS（tools.<name>(args)；如 tools.read / tools.grep / tools.find / tools.bash，配合 Promise.allSettled 并发）一次完成，只打印需要的结论；中间工具结果不进入上下文，可减少单步 LLM 往返。只有单文件单条命令才直接调用对应工具。" +
  "批量参数：一次处理多个子 agent 或记忆操作时，优先用批量参数：dispatch_workers({tasks:[...]})、subagent_wait({jobIds:[...]})、subagent_status({jobIds:[...]})、subagent_stop({jobIds:[...]})、recall(grep 用 patterns 数组 / read 用 ids 数组)、remember(entries 数组)。" +
  "直接调用工具（不走 codemode）时，把彼此独立的工具调用合并在同一条消息里一起发出，让它们并行执行，避免串行 LLM 往返。"

export function workerBatchAndCodemodePrompt(readOnly: boolean): string {
  const scope = readOnly
    ? "多文件 read、批量 grep/find 搜索或需要筛选/聚合大输出时"
    : "多文件 read、批量 grep/find 搜索、多条 bash 命令或需要筛选/聚合大输出时"
  const writeBatch = readOnly
    ? ""
    : "非只读场景下，多条 bash 检查与互不重叠文件的多文件 edit 也可以放进同一次 codemode 批量完成；"
  const direct = readOnly
    ? "直接调用工具（不走 codemode）时，把彼此独立的 read/grep/find 调用合并在同一条消息里一起发出，让它们并行执行，避免串行 LLM 往返。"
    : "直接调用工具（不走 codemode）时，把彼此独立的工具调用（如并行 read/grep/find，或对不同文件并行 edit）合并在同一条消息里一起发出，让它们并行执行，避免串行 LLM 往返。"
  const memory = "一次处理多个记忆操作时，优先用批量参数：recall(grep 用 patterns 数组 / read 用 ids 数组)、remember(entries 数组)。"
  return (
    `Code Mode：${scope}，优先用 codemode 写一段 JS（tools.<name>(args)，配合 Promise.allSettled 并发）一次完成，只打印需要的结论；中间工具结果不进入上下文，可减少单步 LLM 往返。只有单文件单条命令才直接调用对应工具。` +
    writeBatch +
    memory +
    direct
  )
}
