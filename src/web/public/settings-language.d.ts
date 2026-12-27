export function localizeSettings(settings: readonly any[]): void

export function createSettingsLanguage(options: any): {
  choose(value: string): void
  reset(): void
  reconcile(settings: readonly any[], adopt?: boolean): void
}

export function settingsBoundsError(setting: any, value: any): string

export function settingValuePatch(setting: any, raw: string): any
