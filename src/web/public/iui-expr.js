import { t } from "./i18n.js"
export class IuiSyntaxError extends Error {
  constructor(message) {
    super(message)
    this.name = "IuiSyntaxError"
  }
}

const PUNCT = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "??", "**", "=>", "?."]
const SINGLE = "+-*/%<>!?:.,()[]{};="

function isIdentStart(char) {
  return /[A-Za-z_$]/.test(char)
}

function isIdentPart(char) {
  return /[A-Za-z0-9_$]/.test(char)
}

function readString(source, start) {
  const quote = source[start]
  let index = start + 1
  let out = ""
  while (index < source.length) {
    const char = source[index]
    if (char === quote) return { value: out, next: index + 1 }
    if (char === "\\") {
      const escaped = source[index + 1]
      index += 2
      if (escaped === undefined) break
      if (escaped === "n") out += "\n"
      else if (escaped === "t") out += "\t"
      else if (escaped === "r") out += "\r"
      else if (escaped === "u" && /^[0-9a-fA-F]{4}$/.test(source.slice(index, index + 4))) {
        out += String.fromCharCode(Number.parseInt(source.slice(index, index + 4), 16))
        index += 4
      } else out += escaped
      continue
    }
    if (char === "\n") throw new IuiSyntaxError(t("iui.strings-cannot-span-multiple-lines"))
    out += char
    index += 1
  }
  throw new IuiSyntaxError(t("iui.unterminated-string"))
}

function readTemplateRaw(source, start) {
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === "\\") {
      index += 2
      continue
    }
    if (char === "`") return { raw: source.slice(start + 1, index), next: index + 1 }
    if (char === "$" && source[index + 1] === "{") {
      const close = findMatchingBrace(source, index + 1)
      if (close < 0) throw new IuiSyntaxError(t("iui.unclosed-template-expression"))
      index = close + 1
      continue
    }
    index += 1
  }
  throw new IuiSyntaxError(t("iui.unclosed-template-string"))
}

function readNumber(source, start) {
  let index = start
  while (index < source.length && /[0-9]/.test(source[index])) index += 1
  if (source[index] === "." && /[0-9]/.test(source[index + 1] ?? "")) {
    index += 1
    while (index < source.length && /[0-9]/.test(source[index])) index += 1
  }
  if ((source[index] === "e" || source[index] === "E") && /[0-9+-]/.test(source[index + 1] ?? "")) {
    index += 2
    while (index < source.length && /[0-9]/.test(source[index])) index += 1
  }
  const raw = source.slice(start, index)
  return { value: Number(raw), next: index, raw }
}

export function tokenize(source) {
  const text = String(source ?? "")
  const tokens = []
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (/\s/.test(char)) {
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      const read = readString(text, index)
      tokens.push({ type: "str", value: read.value })
      index = read.next
      continue
    }
    if (char === "`") {
      const read = readTemplateRaw(text, index)
      tokens.push({ type: "template", raw: read.raw })
      index = read.next
      continue
    }
    if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(text[index + 1] ?? ""))) {
      const read = readNumber(text, index)
      tokens.push({ type: "num", value: read.value })
      index = read.next
      continue
    }
    if (isIdentStart(char)) {
      let end = index + 1
      while (end < text.length && isIdentPart(text[end])) end += 1
      tokens.push({ type: "ident", value: text.slice(index, end) })
      index = end
      continue
    }
    const multi = PUNCT.find((op) => text.startsWith(op, index))
    if (multi !== undefined) {
      tokens.push({ type: "punct", value: multi })
      index += multi.length
      continue
    }
    if (SINGLE.includes(char)) {
      tokens.push({ type: "punct", value: char })
      index += 1
      continue
    }
    throw new IuiSyntaxError(t("iui.unrecognized-character-0", [JSON.stringify(char)]))
  }
  tokens.push({ type: "eof", value: "" })
  return tokens
}

export function findMatchingBrace(source, openIndex) {
  let depth = 0
  let index = openIndex
  while (index < source.length) {
    const char = source[index]
    if (char === '"' || char === "'") {
      try {
        index = readString(source, index).next
      } catch {
        return -1
      }
      continue
    }
    if (char === "`") {
      try {
        index = readTemplateRaw(source, index).next
      } catch {
        return -1
      }
      continue
    }
    if (char === "{") depth += 1
    if (char === "}") {
      depth -= 1
      if (depth === 0) return index
    }
    index += 1
  }
  return -1
}

const BINARY_PRECEDENCE = new Map([
  ["??", 1],
  ["||", 2],
  ["&&", 3],
  ["==", 4],
  ["!=", 4],
  ["===", 4],
  ["!==", 4],
  ["<", 5],
  ["<=", 5],
  [">", 5],
  [">=", 5],
  ["+", 6],
  ["-", 6],
  ["*", 7],
  ["/", 7],
  ["%", 7],
  ["**", 8],
])

class ExprParser {
  constructor(tokens) {
    this.tokens = tokens
    this.index = 0
  }

  peek(offset = 0) {
    return this.tokens[this.index + offset] ?? { type: "eof", value: "" }
  }

  next() {
    const token = this.peek()
    this.index += 1
    return token
  }

  expect(value) {
    const token = this.next()
    if (token.type !== "punct" || token.value !== value) {
      throw new IuiSyntaxError(t("iui.expected-0", [value]))
    }
    return token
  }

  parseExpression(minPrecedence = 0) {
    let left = this.parseUnary()
    for (;;) {
      const token = this.peek()
      const precedence = token.type === "punct" ? BINARY_PRECEDENCE.get(token.value) : undefined
      if (precedence === undefined || precedence < minPrecedence) break
      this.next()
      const nextMin = token.value === "**" ? precedence : precedence + 1
      const right = this.parseExpression(nextMin)
      const type = token.value === "&&" || token.value === "||" || token.value === "??" ? "logical" : "binary"
      left = { type, op: token.value, left, right }
    }
    if (minPrecedence === 0 && this.peek().value === "?") {
      this.next()
      const thenBranch = this.parseExpression(0)
      this.expect(":")
      const elseBranch = this.parseExpression(0)
      left = { type: "conditional", test: left, then: thenBranch, else: elseBranch }
    }
    return left
  }

  parseUnary() {
    const token = this.peek()
    if (token.type === "punct" && (token.value === "!" || token.value === "-" || token.value === "+")) {
      this.next()
      return { type: "unary", op: token.value, argument: this.parseUnary() }
    }
    if (token.type === "ident" && token.value === "typeof") {
      this.next()
      return { type: "unary", op: "typeof", argument: this.parseUnary() }
    }
    return this.parsePostfix(this.parsePrimary())
  }

  parsePostfix(node) {
    let current = node
    for (;;) {
      const token = this.peek()
      if (token.type === "punct" && token.value === ".") {
        this.next()
        const name = this.next()
        if (name.type !== "ident") throw new IuiSyntaxError(t("iui.property-name-must-be-an-identifier"))
        current = { type: "member", object: current, property: name.value, optional: false }
        continue
      }
      if (token.type === "punct" && token.value === "?.") {
        this.next()
        const name = this.next()
        if (name.type !== "ident") throw new IuiSyntaxError(t("iui.property-name-must-be-an-identifier"))
        current = { type: "member", object: current, property: name.value, optional: true }
        continue
      }
      if (token.type === "punct" && token.value === "[") {
        this.next()
        const index = this.parseExpression(0)
        this.expect("]")
        current = { type: "member", object: current, property: index, computed: true, optional: false }
        continue
      }
      if (token.type === "punct" && token.value === "(") {
        current = { type: "call", callee: current, args: this.parseArgs() }
        continue
      }
      break
    }
    return current
  }

  parseArgs() {
    this.expect("(")
    const args = []
    while (this.peek().value !== ")") {
      if (this.peek().type === "eof") throw new IuiSyntaxError(t("iui.unclosed-parenthesis"))
      args.push(this.parseExpression(0))
      if (this.peek().value === ",") {
        this.next()
        continue
      }
      break
    }
    this.expect(")")
    return args
  }

  parseArrowParams() {
    const start = this.index
    if (this.peek().type === "ident") {
      this.next()
      if (this.peek().type === "punct" && this.peek().value === "=>") {
        this.next()
        return { params: [this.tokens[start].value], body: this.parseArrowBody() }
      }
      this.index = start
      return null
    }
    if (this.peek().value !== "(") return null
    const save = this.index
    this.next()
    const params = []
    while (this.peek().value !== ")") {
      const token = this.next()
      if (token.type !== "ident") {
        this.index = save
        return null
      }
      params.push(token.value)
      if (this.peek().value === ",") this.next()
      else break
    }
    if (this.peek().value !== ")") {
      this.index = save
      return null
    }
    this.next()
    if (this.peek().value !== "=>") {
      this.index = save
      return null
    }
    this.next()
    return { params, body: this.parseArrowBody() }
  }

  parseArrowBody() {
    if (this.peek().value !== "{") return { kind: "expr", expr: this.parseExpression(0) }
    this.next()
    const statements = []
    while (this.peek().value !== "}") {
      if (this.peek().type === "eof") throw new IuiSyntaxError(t("iui.unclosed-function-body"))
      if (this.peek().value === ";") {
        this.next()
        continue
      }
      statements.push(this.parseBlockStatement())
    }
    this.expect("}")
    return { kind: "block", statements }
  }

  parseBlockStatement() {
    const token = this.peek()
    if (token.type === "ident" && token.value === "return") {
      this.next()
      if (this.peek().value === ";" || this.peek().value === "}") return { kind: "return", expr: null }
      return { kind: "return", expr: this.parseExpression(0) }
    }
    if (token.type === "ident" && (token.value === "const" || token.value === "let" || token.value === "var")) {
      this.next()
      const name = this.next()
      if (name.type !== "ident") throw new IuiSyntaxError(t("iui.variable-name-must-be-an-identifier"))
      this.expect("=")
      return { kind: "const", name: name.value, expr: this.parseExpression(0) }
    }
    return { kind: "expr", expr: this.parseExpression(0) }
  }

  parsePrimary() {
    const token = this.peek()
    if (token.type === "num" || token.type === "str") {
      this.next()
      return { type: "literal", value: token.value }
    }
    if (token.type === "template") return this.parseTemplate()
    if (token.type === "ident") {
      const arrow = this.parseArrowParams()
      if (arrow !== null) return { type: "arrow", params: arrow.params, body: arrow.body }
      this.next()
      if (token.value === "true") return { type: "literal", value: true }
      if (token.value === "false") return { type: "literal", value: false }
      if (token.value === "null") return { type: "literal", value: null }
      if (token.value === "undefined") return { type: "literal", value: undefined }
      return { type: "identifier", name: token.value }
    }
    if (token.value === "(") {
      const arrow = this.parseArrowParams()
      if (arrow !== null) return { type: "arrow", params: arrow.params, body: arrow.body }
      this.next()
      const inner = this.parseExpression(0)
      this.expect(")")
      return inner
    }
    if (token.value === "[") return this.parseArray()
    if (token.value === "{") return this.parseObject()
    throw new IuiSyntaxError(t("iui.unexpected-symbol-0", [JSON.stringify(token.value)]))
  }

  parseTemplate() {
    const token = this.next()
    const raw = token.raw
    const parts = []
    let index = 0
    let text = ""
    while (index < raw.length) {
      const char = raw[index]
      if (char === "\\") {
        const next = raw[index + 1] ?? ""
        text += next === "n" ? "\n" : next === "t" ? "\t" : next
        index += 2
        continue
      }
      if (char === "$" && raw[index + 1] === "{") {
        if (text !== "") parts.push({ kind: "text", value: text })
        text = ""
        const close = findMatchingBrace(raw, index + 1)
        if (close < 0) throw new IuiSyntaxError(t("iui.unclosed-template-expression"))
        const inner = raw.slice(index + 2, close)
        parts.push({ kind: "expr", expr: parseExpressionSource(inner) })
        index = close + 1
        continue
      }
      text += char
      index += 1
    }
    if (text !== "") parts.push({ kind: "text", value: text })
    return { type: "template", parts }
  }

  parseArray() {
    this.expect("[")
    const items = []
    while (this.peek().value !== "]") {
      if (this.peek().type === "eof") throw new IuiSyntaxError(t("iui.unclosed-array"))
      items.push(this.parseExpression(0))
      if (this.peek().value === ",") {
        this.next()
        continue
      }
      break
    }
    this.expect("]")
    return { type: "array", items }
  }

  parseObject() {
    this.expect("{")
    const properties = []
    while (this.peek().value !== "}") {
      if (this.peek().type === "eof") throw new IuiSyntaxError(t("iui.unclosed-object"))
      const keyToken = this.next()
      if (keyToken.type !== "ident" && keyToken.type !== "str" && keyToken.type !== "num") {
        throw new IuiSyntaxError(t("iui.invalid-object-key"))
      }
      const key = String(keyToken.value)
      if (this.peek().value === ":") {
        this.next()
        properties.push({ key, value: this.parseExpression(0) })
      } else if (keyToken.type === "ident") {
        properties.push({ key, value: { type: "identifier", name: key } })
      } else {
        throw new IuiSyntaxError(t("iui.expected-a-colon-after-object-key"))
      }
      if (this.peek().value === ",") {
        this.next()
        continue
      }
      break
    }
    this.expect("}")
    return { type: "object", properties }
  }
}

export function parseExpressionSource(source) {
  const tokens = tokenize(source)
  const parser = new ExprParser(tokens)
  const ast = parser.parseExpression(0)
  if (parser.peek().type !== "eof") throw new IuiSyntaxError(t("iui.unexpected-input-0", [JSON.stringify(parser.peek().value)]))
  return ast
}

function parseHookRhs(parser) {
  let callee = null
  if (parser.peek().type === "ident" && parser.peek().value === "DIL") {
    parser.next()
    parser.expect(".")
    callee = "DIL.useState"
  }
  const name = parser.next()
  if (name.type !== "ident" || name.value !== "useState") throw new IuiSyntaxError(t("iui.unrecognized-state-declaration"))
  parser.expect("(")
  const defaultAst = parser.parseExpression(0)
  let key = ""
  if (parser.peek().value === ",") {
    parser.next()
    const options = parser.parseExpression(0)
    const keyProp = options.type === "object" ? options.properties.find((property) => property.key === "key") : undefined
    if (keyProp !== undefined && keyProp.value.type === "literal" && typeof keyProp.value.value === "string") {
      key = keyProp.value.value
    }
  }
  parser.expect(")")
  if (parser.peek().type !== "eof") throw new IuiSyntaxError(t("iui.unexpected-content-after-state-declaration"))
  return { defaultAst, key, hook: callee ?? "useState" }
}

export function parseIuiStatement(source) {
  let tokens
  try {
    tokens = tokenize(source)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  const parser = new ExprParser(tokens)
  try {
    const first = parser.peek()
    if (first.type !== "ident" || (first.value !== "const" && first.value !== "let" && first.value !== "var")) {
      return { ok: false, error: t("iui.statement-must-start-with-const") }
    }
    parser.next()
    if (parser.peek().value === "[") {
      parser.next()
      const name = parser.next()
      const comma = parser.next()
      const setter = parser.next()
      if (name.type !== "ident" || comma.value !== "," || setter.type !== "ident") {
        return { ok: false, error: t("iui.state-declaration-requires-const-name-setter") }
      }
      parser.expect("]")
      parser.expect("=")
      const rhs = parseHookRhs(parser)
      return { ok: true, kind: "state", name: name.value, setter: setter.value, defaultAst: rhs.defaultAst, key: rhs.key, hook: rhs.hook }
    }
    const name = parser.next()
    if (name.type !== "ident") return { ok: false, error: t("iui.variable-name-must-be-an-identifier") }
    parser.expect("=")
    const exprAst = parser.parseExpression(0)
    if (parser.peek().type !== "eof") return { ok: false, error: t("iui.unexpected-content-after-declaration") }
    return { ok: true, kind: "const", name: name.value, exprAst }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
