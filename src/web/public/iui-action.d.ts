export interface IuiActionValueText {
  text: string
  kind: string
  bool?: boolean
}

export interface IuiActionField extends IuiActionValueText {
  key: string
  label: string
  value: unknown
}

export interface IuiActionParsed {
  title: string
  context: unknown
  fields: IuiActionField[]
  json: string
  raw: string
}

export function iuiActionValue(value: unknown, depth?: number): IuiActionValueText

export function iuiActionFields(context: unknown): IuiActionField[]

export function parseIuiActionMessage(text: unknown): IuiActionParsed | null

export function renderIuiActionMessage(parsed: IuiActionParsed | null, doc?: unknown): any
