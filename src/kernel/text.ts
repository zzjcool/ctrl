export function oneLine(text: string, max: number = Number.POSITIVE_INFINITY): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max) : flat
}
