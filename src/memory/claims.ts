const COUNT_PIN = /(?:\d+|[二两三四五六七八九十百千]+)[\s\S]{0,6}?(?:条|处|个)\s*(?:契约|断言|钉子|守卫)/u

const PIN_WORD = /钉死|钉住/u

const ANY_COUNT = /[\d二两三四五六七八九十百千]/u

const CONSTRAINT_WORD = /不得|禁止|必须|不许|冻结|钉死/u

const FILE_PATH = /[\w./-]+\.(?:[cm]?[tj]sx?|css|md)(?::\d+)?/gu

const QUOTED = /"[^"\n]+"|「[^」\n]+」|`[^`\n]+`/u

const SENTENCE_END = /[。！？!?\n]+/u

export function isCountClaim(text: string): boolean {
  if (typeof text !== "string" || text === "") return false
  if (COUNT_PIN.test(text)) return true
  return PIN_WORD.test(text) && ANY_COUNT.test(text)
}

export function isConstraintClaim(text: string): boolean {
  return typeof text === "string" && CONSTRAINT_WORD.test(text)
}

export function hasAssertionEvidence(text: string): boolean {
  if (typeof text !== "string" || text === "") return false
  for (const sentence of text.split(SENTENCE_END)) {
    if ([...sentence.matchAll(FILE_PATH)].length > 0 && QUOTED.test(sentence)) return true
  }
  return false
}
