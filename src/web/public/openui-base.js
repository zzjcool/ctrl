export const OPENUI_SOURCE_LIMIT = 32 * 1024
export const OPENUI_STATEMENT_LIMIT = 200
export const OPENUI_NODE_LIMIT = 300
export const OPENUI_DEPTH_LIMIT = 16
export const OPENUI_PARSE_DEPTH_LIMIT = 64
export const OPENUI_TABLE_ROW_LIMIT = 100
export const OPENUI_TABLE_COLUMN_LIMIT = 12
export const OPENUI_BAR_LIMIT = 20
export const OPENUI_OPTION_LIMIT = 30
export const OPENUI_ACTION_MESSAGE_LIMIT = 2000
export const OPENUI_ACTION_CONTEXT_LIMIT = 4000
export const OPENUI_ACTION_TEXT_LIMIT = 8000
export const OPENUI_ACTION_RATE_WINDOW_MS = 10000
export const OPENUI_ACTION_RATE_LIMIT = 6
export const OPENUI_COMPONENT_NAMES = [
  "Stack",
  "Row",
  "Card",
  "TextContent",
  "Metric",
  "BarChart",
  "Table",
  "Slider",
  "Toggle",
  "Select",
  "Input",
  "Button",
]
export const OPENUI_ACTION_NAMES = ["ToAssistant", "Reset", "Set", "OpenUrl"]

export const COMPONENT_SPECS = {
  Stack: { args: ["children", "row"], min: 1, stateIndex: -1, actionIndex: -1 },
  Row: { args: ["children"], min: 1, stateIndex: -1, actionIndex: -1 },
  Card: { args: ["children"], min: 1, stateIndex: -1, actionIndex: -1 },
  TextContent: { args: ["text", "style"], min: 1, stateIndex: -1, actionIndex: -1 },
  Metric: { args: ["label", "value", "unit", "note"], min: 2, stateIndex: -1, actionIndex: -1 },
  BarChart: { args: ["title", "labels", "values"], min: 3, stateIndex: -1, actionIndex: -1 },
  Table: { args: ["columns", "rows"], min: 2, stateIndex: -1, actionIndex: -1 },
  Slider: { args: ["label", "min", "max", "step", "var"], min: 5, stateIndex: 4, actionIndex: -1 },
  Toggle: { args: ["label", "var"], min: 2, stateIndex: 1, actionIndex: -1 },
  Select: { args: ["label", "options", "var"], min: 3, stateIndex: 2, actionIndex: -1 },
  Input: { args: ["label", "placeholder", "var"], min: 3, stateIndex: 2, actionIndex: -1 },
  Button: { args: ["label", "action", "variant"], min: 2, stateIndex: -1, actionIndex: 1 },
}

export const PENDING = Object.freeze({ __openui_pending: true })
export const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"])
export class OpenuiError extends Error {
  constructor(message, fatal = false) {
    super(message)
    this.fatal = fatal
  }
}

function lineError(line, message) {
  return new OpenuiError(`第 ${line} 行：${message}`)
}

