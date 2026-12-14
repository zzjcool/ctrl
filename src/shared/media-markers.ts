export const IMAGE_MARKER = /\[image:([^\[\]\r\n]+)\]/g

export function imageMarker(file: string): string {
  return `[image:${file}]`
}

export function imageMarkerPaths(text: string): string[] {
  const paths: string[] = []
  for (const match of text.matchAll(IMAGE_MARKER)) {
    const raw = (match[1] ?? "").trim()
    if (raw !== "") paths.push(raw)
  }
  return paths
}
