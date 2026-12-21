import { COMPONENT_SPECS, DANGEROUS_KEYS, OPENUI_PARSE_DEPTH_LIMIT, OPENUI_SOURCE_LIMIT, OPENUI_STATEMENT_LIMIT, OpenuiError } from "./openui-base.js"

const PRECEDENCE = { "||": 1, "&&": 2, "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4, "+": 5, "-": 5, "*": 6, "/": 6, "%": 6 }

function syntaxError(line, message) {
  return new OpenuiError(`第 ${line} 行：${message}`)
}

function tokenizeLine(text, line) {
  const tokens = []
  let at = 0
  while (at < text.length) {
    const char = text[at]
    if (char === " " || char === "\t") {
      at += 1
      continue
    }
    if (char === "\"" || char === "'") {
      const parsed = readString(text, at, line)
      tokens.push({ kind: "string", value: parsed.value })
      at = parsed.next
      continue
    }
    if (char >= "0" && char <= "9") {
      const match = /^[0-9]+(?:\.[0-9]+)?/.exec(text.slice(at))
      const raw = match === null ? char : match[0]
      const value = Number(raw)
      if (!Number.isFinite(value)) throw syntaxError(line, "数字无效")
      tokens.push({ kind: "number", value })
      at += raw.length
      continue
    }
    if (isIdentStart(char)) {
      let end = at + 1
      while (end < text.length && isIdentPart(text[end])) end += 1
      tokens.push({ kind: "ident", value: text.slice(at, end) })
      at = end
      continue
    }
    if (char === "$" || char === "@") {
      let end = at + 1
      if (end >= text.length || !isIdentStart(text[end])) throw syntaxError(line, `${char} 后需要名称`)
      while (end < text.length && isIdentPart(text[end])) end += 1
      const name = text.slice(at + 1, end)
      tokens.push({ kind: char === "$" ? "state" : "at", value: char === "$" ? `$${name}` : name })
      at = end
      continue
    }
    const pair = text.slice(at, at + 2)
    if (["==", "!=", "<=", ">=", "&&", "||"].includes(pair)) {
      tokens.push({ kind: "op", value: pair })
      at += 2
      continue
    }
    if ("()[]{},:?=+-*/%!.<>".includes(char)) {
      tokens.push({ kind: "op", value: char })
      at += 1
      continue
    }
    throw syntaxError(line, `无法识别的字符 ${char}`)
  }
  tokens.push({ kind: "eof", value: "" })
  return tokens
}

function readString(text, start, line) {
  const quote = text[start]
  let at = start + 1
  let value = ""
  while (at < text.length) {
    const char = text[at]
    if (char === quote) return { value, next: at + 1 }
    if (char === "\\") {
      if (at + 1 >= text.length) throw syntaxError(line, "字符串未闭合")
      const escaped = text[at + 1]
      if (escaped === "n") value += "\n"
      else if (escaped === "t") value += "\t"
      else if (escaped === "r") value += "\r"
      else if (escaped === "u") {
        const hex = text.slice(at + 2, at + 6)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw syntaxError(line, "\\u 转义无效")
        value += String.fromCharCode(Number.parseInt(hex, 16))
        at += 4
      } else value += escaped
      at += 2
      continue
    }
    value += char
    at += 1
  }
  throw syntaxError(line, "字符串未闭合")
}

function isIdentStart(char) {
  return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_"
}

function isIdentPart(char) {
  return isIdentStart(char) || (char >= "0" && char <= "9")
}

class ExprParser {
  constructor(tokens, line) {
    this.tokens = tokens
    this.line = line
    this.at = 0
  }

  peek() {
    return this.tokens[this.at]
  }

  next() {
    const token = this.peek()
    this.at += 1
    return token
  }

  matchOp(value) {
    const token = this.peek()
    if (token.kind !== "op" || token.value !== value) return false
    this.at += 1
    return true
  }

  expectOp(value) {
    if (!this.matchOp(value)) throw syntaxError(this.line, `这里需要 ${value}`)
  }

  parseExpression(minPrec, depth) {
    if (depth > OPENUI_PARSE_DEPTH_LIMIT) throw syntaxError(this.line, `嵌套超过 ${OPENUI_PARSE_DEPTH_LIMIT} 层`)
    let left = this.parseUnary(depth + 1)
    for (;;) {
      const token = this.peek()
      if (token.kind !== "op") break
      const prec = PRECEDENCE[token.value]
      if (prec === undefined || prec < minPrec) break
      this.next()
      const right = this.parseExpression(prec + 1, depth + 1)
      left = { type: "binary", op: token.value, left, right, line: this.line }
    }
    if (minPrec === 0 && this.matchOp("?")) {
      const thenBranch = this.parseExpression(0, depth + 1)
      this.expectOp(":")
      const elseBranch = this.parseExpression(0, depth + 1)
      left = { type: "ternary", test: left, then: thenBranch, else: elseBranch, line: this.line }
    }
    return left
  }

  parseUnary(depth) {
    if (depth > OPENUI_PARSE_DEPTH_LIMIT) throw syntaxError(this.line, `嵌套超过 ${OPENUI_PARSE_DEPTH_LIMIT} 层`)
    const token = this.peek()
    if (token.kind === "op" && ["!", "-", "+"].includes(token.value)) {
      this.next()
      return { type: "unary", op: token.value, arg: this.parseUnary(depth + 1), line: this.line }
    }
    return this.parsePostfix(depth)
  }

  parsePostfix(depth) {
    let node = this.parsePrimary(depth)
    for (;;) {
      if (this.matchOp(".")) {
        const property = this.next()
        if (property.kind !== "ident") throw syntaxError(this.line, "属性名无效")
        node = { type: "member", object: node, property: property.value, line: this.line }
        continue
      }
      if (this.matchOp("[")) {
        const index = this.parseExpression(0, depth + 1)
        this.expectOp("]")
        node = { type: "index", object: node, index, line: this.line }
        continue
      }
      return node
    }
  }

  parsePrimary(depth) {
    const token = this.next()
    if (token.kind === "number" || token.kind === "string") return { type: "literal", value: token.value, line: this.line }
    if (token.kind === "state") return { type: "state", name: token.value, line: this.line }
    if (token.kind === "at") {
      this.expectOp("(")
      const args = this.parseList(")", depth + 1)
      return { type: "action", name: token.value, args, line: this.line }
    }
    if (token.kind === "ident") {
      if (this.peek().kind === "op" && this.peek().value === "(") {
        this.next()
        const args = this.parseList(")", depth + 1)
        return { type: "call", name: token.value, args, line: this.line }
      }
      if (token.value === "true") return { type: "literal", value: true, line: this.line }
      if (token.value === "false") return { type: "literal", value: false, line: this.line }
      if (token.value === "null") return { type: "literal", value: null, line: this.line }
      return { type: "ref", name: token.value, line: this.line }
    }
    if (token.kind === "op" && token.value === "(") {
      const inner = this.parseExpression(0, depth + 1)
      this.expectOp(")")
      return inner
    }
    if (token.kind === "op" && token.value === "[") return this.parseArray(depth)
    if (token.kind === "op" && token.value === "{") return this.parseObject(depth)
    throw syntaxError(this.line, `表达式不完整（遇到 ${token.value || "行尾"}）`)
  }

  parseArray(depth) {
    const items = []
    while (!this.matchOp("]")) {
      if (this.peek().kind === "eof") throw syntaxError(this.line, "数组未闭合")
      items.push(this.parseExpression(0, depth + 1))
      if (!this.matchOp(",")) {
        this.expectOp("]")
        break
      }
    }
    return { type: "array", items, line: this.line }
  }

  parseObject(depth) {
    const entries = []
    while (!this.matchOp("}")) {
      const key = this.next()
      if (key.kind !== "ident" && key.kind !== "string") throw syntaxError(this.line, "对象键名无效")
      this.expectOp(":")
      entries.push([String(key.value), this.parseExpression(0, depth + 1)])
      if (!this.matchOp(",")) {
        this.expectOp("}")
        break
      }
    }
    return { type: "object", entries, line: this.line }
  }

  parseList(close, depth) {
    const items = []
    if (this.matchOp(close)) return items
    for (;;) {
      if (this.peek().kind === "eof") throw syntaxError(this.line, `缺少 ${close}`)
      items.push(this.parseExpression(0, depth + 1))
      if (this.matchOp(close)) return items
      this.expectOp(",")
    }
  }
}

function parseStatementLine(text, line) {
  const parser = new ExprParser(tokenizeLine(text, line), line)
  const name = parser.next()
  if (name.kind !== "ident" && name.kind !== "state") throw syntaxError(line, "语句需要 name = ...")
  if (DANGEROUS_KEYS.has(name.value.replace(/^\$/, ""))) throw syntaxError(line, "名称被保留")
  parser.expectOp("=")
  const ast = parser.parseExpression(0, 0)
  if (parser.peek().kind !== "eof") throw syntaxError(line, "语句末尾有多余内容")
  return { name: name.value, ast, line }
}

function lastContentLine(lines) {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim() !== "") return index
  }
  return -1
}

export function openuiParse(source, options = {}) {
  const text = String(source ?? "")
  if (text.length > OPENUI_SOURCE_LIMIT) return { ok: false, note: `UI 源超过 ${OPENUI_SOURCE_LIMIT} 字符，已按原文显示`, fatal: true }
  const streaming = options.streaming === true
  const lines = text.split(/\r?\n/)
  const last = lastContentLine(lines)
  const statements = new Map()
  const order = []
  const errors = []
  let count = 0
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim()
    if (raw === "") continue
    let parsed
    try {
      parsed = parseStatementLine(raw, index + 1)
    } catch (error) {
      const note = error instanceof Error ? error.message : `第 ${index + 1} 行语法错误`
      if (streaming && index === last) continue
      errors.push(note)
      if (!streaming) return { ok: false, note: `UI 语法有误：${note}` }
      continue
    }
    count += 1
    if (count > OPENUI_STATEMENT_LIMIT) return { ok: false, note: `UI 语句超过 ${OPENUI_STATEMENT_LIMIT} 条，已按原文显示`, fatal: true }
    if (!statements.has(parsed.name)) order.push(parsed.name)
    const kind = parsed.name.startsWith("$") ? "state" : parsed.ast.type === "call" && COMPONENT_SPECS[parsed.ast.name] ? "component" : "value"
    statements.set(parsed.name, { name: parsed.name, ast: parsed.ast, line: parsed.line, kind })
  }
  if (!streaming && errors.length > 0) return { ok: false, note: `UI 语法有误：${errors[0]}` }
  return { ok: true, program: { statements, order, errors, streaming } }
}
