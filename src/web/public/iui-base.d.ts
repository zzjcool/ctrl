export const IUI_FENCE_LANG: string
export const IUI_SOURCE_LIMIT: number
export const IUI_STATEMENT_LIMIT: number
export const IUI_NODE_LIMIT: number
export const IUI_DEPTH_LIMIT: number
export const IUI_PARSE_DEPTH_LIMIT: number
export const IUI_TABLE_ROW_LIMIT: number
export const IUI_TABLE_COLUMN_LIMIT: number
export const IUI_BAR_LIMIT: number
export const IUI_OPTION_LIMIT: number
export const IUI_TEXT_LIMIT: number
export const IUI_CELL_LIMIT: number
export const IUI_LABEL_LIMIT: number
export const IUI_INPUT_LIMIT: number
export const IUI_ACTION_TEXT_LIMIT: number
export const IUI_ACTION_RATE_WINDOW_MS: number
export const IUI_ACTION_RATE_LIMIT: number
export const IUI_INVALID_NOTE: string
export const IUI_PENDING_TEXT: string
export const IUI_STREAM_TEXT: string
export function iuiClip(value: unknown, limit: number): string
export function iuiFormatNumber(value: unknown): string
export function iuiFormatValue(value: unknown, limit?: number): string
export function iuiSafeUrl(url: unknown): boolean
export function iuiIsCallable(value: unknown): boolean
