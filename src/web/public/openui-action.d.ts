export interface OpenuiActionValueText {
  text: string
  kind: string
  bool?: boolean
}

export interface OpenuiActionField extends OpenuiActionValueText {
  key: string
  label: string
  value: unknown
}

export interface OpenuiActionParsed {
  title: string
  context: unknown
  fields: OpenuiActionField[]
  json: string
  raw: string
  suffix: string
}

export function openuiActionValue(value: unknown, depth?: number): OpenuiActionValueText

export function openuiActionFields(context: unknown): OpenuiActionField[]

export function parseOpenuiActionMessage(text: unknown): OpenuiActionParsed | null

export function renderOpenuiActionMessage(parsed: OpenuiActionParsed | null, doc?: unknown): any
