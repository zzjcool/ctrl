export interface LimitSpec {
  readonly nominal: number
  readonly hard: number
}

export type LimitKind = "char" | "count" | "bytes"

export function limitSpec(nominal: number, kind: LimitKind = "char"): LimitSpec {
  const base = Math.max(0, Math.floor(nominal))
  const buffer = kind === "count" ? Math.max(1, Math.ceil(base * 0.25)) : Math.max(8, Math.ceil(base * 0.25))
  return { nominal: base, hard: base + buffer }
}

export function charLimit(nominal: number): LimitSpec {
  return limitSpec(nominal, "char")
}

export function countLimit(nominal: number): LimitSpec {
  return limitSpec(nominal, "count")
}

export function bytesLimit(nominal: number): LimitSpec {
  return limitSpec(nominal, "bytes")
}

export interface LimitExceededInput {
  label: string
  current: number
  spec: LimitSpec
  kind?: LimitKind
  unit?: string
  englishUnit?: string
  prefix?: string
  fix: string
  detail?: string
}

const DEFAULT_UNITS: Record<LimitKind, readonly [string, string]> = {
  char: ["字", "characters"],
  count: ["项", "entries"],
  bytes: ["字节", "bytes"],
}

export function limitExceededMessage(input: LimitExceededInput): string {
  const kind = input.kind ?? "char"
  const [defaultUnit, defaultEnglish] = DEFAULT_UNITS[kind]
  const unit = input.unit ?? defaultUnit
  const english = input.englishUnit ?? defaultEnglish
  const over = input.current - input.spec.hard
  const detail = input.detail === undefined ? "" : `（${input.detail}）`
  return (
    `${input.prefix ?? ""}${input.label} 当前 ${input.current} ${unit}，超过上限` +
    `（提示上限 ${input.spec.nominal} ${unit}，实际可接受至 ${input.spec.hard} ${unit}；超出 ${over} ${unit}）` +
    `（has ${input.current} ${english}, hint max ${input.spec.nominal}, hard max ${input.spec.hard}）；` +
    `${input.fix}${detail}`
  )
}
