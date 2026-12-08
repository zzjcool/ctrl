export function applyThemeMode(mode: unknown): "auto" | "light" | "dark"

export function applyPalette(name: unknown): "candy" | "terracotta" | "forest" | "dusk"

export function applySettingsTheme(settings: readonly { key: string; value?: unknown }[]): void
