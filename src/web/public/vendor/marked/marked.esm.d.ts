export interface MarkedOptions {
  gfm?: boolean
  breaks?: boolean
  renderer?: Record<string, unknown>
  [key: string]: unknown
}

export declare class Marked {
  constructor(options?: MarkedOptions)
  parse(text: string, options?: MarkedOptions): string
  parseInline(text: string, options?: MarkedOptions): string
}

export declare const marked: ((text: string, options?: MarkedOptions) => string) & {
  parse: (text: string, options?: MarkedOptions) => string
}
