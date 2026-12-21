export const IUI_ICON_NAMES: string[]
export const IUI_CATALOG: Record<string, { kind: string; props: Record<string, unknown> }>
export function iuiComponentSpec(name: string): { kind: string; props: Record<string, unknown> } | null
export function iuiSanitizeProps(name: string, rawProps: Record<string, unknown>, report: (message: string) => void): Record<string, unknown> | null
