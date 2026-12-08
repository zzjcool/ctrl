import { getSetting } from "../settings/settings.ts"

export function usageTimeZone(): string {
  const value = getSetting("timezone")
  return typeof value === "string" ? value.trim() : ""
}
