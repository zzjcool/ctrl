export const FOCUS_AGENT_CODING_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"] as const

export type FocusAgentCodingTool = (typeof FOCUS_AGENT_CODING_TOOLS)[number]

export const FOCUS_AGENT_READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const

export const FOCUS_AGENT_MEMORY_TOOLS = ["search_context", "recall", "remember"] as const

export const FOCUS_AGENT_CODEMODE_TOOL = "codemode"

export const FOCUS_SESSION_TOOL_MODIFIERS: readonly string[] = [
  ...FOCUS_AGENT_CODING_TOOLS.map((tool) => `+${tool}`),
  `+${FOCUS_AGENT_CODEMODE_TOOL}`,
]
