export function videoChipNode(url: unknown): any

export function videoThumb(file: unknown): any

export function videoPause(doc?: unknown): number

export function previewVideoLoad(
  doc: unknown,
  body: unknown,
  url: unknown,
  name: unknown,
  leave: number,
  seq: number,
  currentSeq: number | (() => number),
): Promise<any>

export function videoAttachment(trigger: unknown): { kind: "video"; url: string } | null
