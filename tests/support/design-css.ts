export interface Violation {
  file: string
  line: number
  rule: string
  value: string
}

export interface Declaration {
  property: string
  value: string
  line: number
  ancestors: string[]
}

export function lineStarts(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") starts.push(index + 1)
  }
  return starts
}

export function lineOf(starts: number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (starts[middle] <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

export function violationText(violation: Violation): string {
  return `${violation.rule} — ${violation.file}:${violation.line}: ${violation.value}`
}

export function reportOf(violations: Violation[]): string {
  return ["DESIGN.md violations:", ...violations.map(violationText)].join("\n")
}

export function stripCssComments(source: string): string {
  let out = ""
  let index = 0
  while (index < source.length) {
    if (source[index] === "/" && source[index + 1] === "*") {
      let end = index + 2
      while (end < source.length && !(source[end] === "*" && source[end + 1] === "/")) end += 1
      const stop = Math.min(end + 2, source.length)
      out += source.slice(index, stop).replace(/[^\n]/g, " ")
      index = stop
      continue
    }
    out += source[index]
    index += 1
  }
  return out
}

export function skipString(text: string, start: number): number {
  const quote = text[start]
  let index = start + 1
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2
      continue
    }
    if (text[index] === quote) return index + 1
    index += 1
  }
  return text.length
}

export function skipParens(text: string, start: number): number {
  let depth = 0
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (char === '"' || char === "'") {
      index = skipString(text, index)
      continue
    }
    if (char === "(") depth += 1
    if (char === ")") {
      depth -= 1
      if (depth === 0) return index + 1
    }
    index += 1
  }
  return text.length
}

export function splitValues(value: string): string[] {
  const parts: string[] = []
  let current = ""
  let depth = 0
  for (const char of value) {
    if (char === "(") depth += 1
    if (char === ")") depth = Math.max(0, depth - 1)
    if (/\s/.test(char) && depth === 0) {
      if (current !== "") parts.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current !== "") parts.push(current.trim())
  return parts.filter((part) => part !== "")
}

export function scanCssDeclarations(css: string): Declaration[] {
  const text = stripCssComments(css)
  const starts = lineStarts(text)
  const declarations: Declaration[] = []
  const ancestors: string[] = []
  let statementStart = 0
  let index = 0

  const settle = (end: number): void => {
    const from = statementStart
    statementStart = end + 1
    const raw = text.slice(from, end)
    const colon = raw.indexOf(":")
    if (colon <= 0) return
    const lead = raw.length - raw.trimStart().length
    const property = raw.slice(lead, colon).trim()
    const value = raw.slice(colon + 1).trim()
    if (property === "" || value === "") return
    if (property.startsWith("@") || /\s/.test(property)) return
    declarations.push({ property, value, line: lineOf(starts, from + lead), ancestors: [...ancestors] })
  }

  while (index < text.length) {
    const char = text[index]
    if (char === '"' || char === "'") {
      index = skipString(text, index)
      continue
    }
    if (char === "(") {
      index = skipParens(text, index)
      continue
    }
    if (char === "{") {
      ancestors.push(text.slice(statementStart, index).trim())
      statementStart = index + 1
      index += 1
      continue
    }
    if (char === ";") {
      settle(index)
      index += 1
      continue
    }
    if (char === "}") {
      settle(index)
      ancestors.pop()
      index += 1
      continue
    }
    index += 1
  }
  return declarations
}

const TOKEN_SELECTOR =
  /^:root(?:\[data-palette=(?:"(?:terracotta|forest|dusk)"|terracotta|forest|dusk)\])?(?:\[data-theme=(?:"(?:light|dark)"|light|dark)\]|:not\(\[data-theme=(?:"light"|light)\]\))?$/

export function isTokenBlock(declaration: Declaration): boolean {
  const own = declaration.ancestors[declaration.ancestors.length - 1]
  if (own === undefined || own.startsWith("@")) return false
  return own.split(",").every((part) => TOKEN_SELECTOR.test(part.trim()))
}
