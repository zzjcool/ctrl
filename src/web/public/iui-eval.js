import { t } from "./i18n.js"
import { IUI_DANGEROUS_KEYS, iuiClip, iuiFormatNumber, iuiFormatValue } from "./iui-base.js"

const MAX_DEPTH = 40
const MAX_STRING = 20000
const MAX_ITEMS = 1000

export class IuiEvalError extends Error {
  constructor(message) {
    super(message)
    this.name = "IuiEvalError"
  }
}

export function iuiScope(parent = null) {
  return { vars: Object.create(null), parent }
}

export function iuiBind(scope, name, value) {
  if (typeof name !== "string" || name === "" || IUI_DANGEROUS_KEYS.has(name)) {
    throw new IuiEvalError(t("iui.invalid-variable-name"))
  }
  scope.vars[name] = value
}

export function iuiLookup(scope, name) {
  let current = scope
  while (current !== null) {
    if (Object.prototype.hasOwnProperty.call(current.vars, name)) return current.vars[name]
    current = current.parent
  }
  return undefined
}

function guardDepth(depth) {
  if (depth > MAX_DEPTH) throw new IuiEvalError(t("iui.expression-nested-too-deeply"))
}

function toNumber(value) {
  if (typeof value === "number") return value
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "string") return value.trim() === "" ? 0 : Number(value)
  if (value === null) return 0
  return Number.NaN
}

function truthy(value) {
  return Boolean(value)
}

function addValues(left, right) {
  const out = typeof left === "string" || typeof right === "string" ? String(left) + String(right) : toNumber(left) + toNumber(right)
  if (typeof out === "string" && out.length > MAX_STRING) throw new IuiEvalError(t("iui.string-too-long"))
  return out
}

function applyBinary(op, left, right) {
  if (op === "+") return addValues(left, right)
  if (op === "-") return toNumber(left) - toNumber(right)
  if (op === "*") return toNumber(left) * toNumber(right)
  if (op === "/") return toNumber(left) / toNumber(right)
  if (op === "%") return toNumber(left) % toNumber(right)
  if (op === "**") return toNumber(left) ** toNumber(right)
  if (op === "==") return left == right
  if (op === "!=") return left != right
  if (op === "===") return left === right
  if (op === "!==") return left !== right
  if (op === "<") return left < right
  if (op === "<=") return left <= right
  if (op === ">") return left > right
  if (op === ">=") return left >= right
  throw new IuiEvalError(t("iui.unknown-operator-0", [op]))
}

function callArgs(node, scope, depth) {
  const args = []
  for (const item of node.args) {
    args.push(evalNode(item, scope, depth + 1))
    if (args.length > 64) throw new IuiEvalError(t("iui.too-many-arguments"))
  }
  return args
}

function memberKey(node, scope, depth) {
  if (node.computed) return evalNode(node.property, scope, depth + 1)
  return node.property
}

function evalMember(node, scope, depth) {
  const object = evalNode(node.object, scope, depth + 1)
  const key = memberKey(node, scope, depth)
  if (object === null || object === undefined) {
    if (node.optional === true) return undefined
    return undefined
  }
  const name = String(key)
  if (IUI_DANGEROUS_KEYS.has(name)) throw new IuiEvalError(t("iui.access-to-property-0-is-forbidden", [name]))
  if (typeof object === "string") {
    if (name === "length") return object.length
    const index = Number(name)
    return Number.isInteger(index) && index >= 0 && index < object.length ? object[index] : undefined
  }
  if (Array.isArray(object)) {
    if (name === "length") return object.length
    const index = Number(name)
    return Number.isInteger(index) && index >= 0 && index < object.length ? object[index] : undefined
  }
  if (typeof object === "object") {
    if (Object.prototype.hasOwnProperty.call(object, name)) return object[name]
  }
  return undefined
}

function callClosure(closure, args, depth) {
  guardDepth(depth)
  const scope = iuiScope(closure.scope)
  const params = Array.isArray(closure.params) ? closure.params : []
  for (let index = 0; index < params.length; index += 1) iuiBind(scope, params[index], args[index])
  if (closure.body.kind === "expr") return evalNode(closure.body.expr, scope, depth + 1)
  let returned = undefined
  let didReturn = false
  for (const statement of closure.body.statements) {
    if (statement.kind === "const") {
      const value = evalNode(statement.expr, scope, depth + 1)
      iuiBind(scope, statement.name, value)
      continue
    }
    if (statement.kind === "return") {
      returned = statement.expr === null ? undefined : evalNode(statement.expr, scope, depth + 1)
      didReturn = true
      break
    }
    evalNode(statement.expr, scope, depth + 1)
  }
  return didReturn ? returned : undefined
}

function arrayMethod(object, name, args, depth) {
  if (name === "join") return object.slice(0, MAX_ITEMS).map((item) => arrayText(item)).join(args[0] === undefined ? "," : String(args[0]))
  if (name === "includes") return object.slice(0, MAX_ITEMS).includes(args[0])
  if (name === "indexOf") return object.slice(0, MAX_ITEMS).indexOf(args[0])
  if (name === "slice") return object.slice(...args.slice(0, 2))
  if (name === "concat") return object.concat(...args).slice(0, MAX_ITEMS)
  if (name === "map" || name === "filter" || name === "some" || name === "every" || name === "find") {
    const fn = args[0]
    if (typeof fn !== "function" && !(fn && fn.__iuiClosure === true)) throw new IuiEvalError(t("iui.0-requires-a-function", [name]))
    const out = []
    for (let index = 0; index < object.length && index < MAX_ITEMS; index += 1) {
      const value = callValue(fn, [object[index], index], depth + 1)
      if (name === "map") out.push(value)
      else if (name === "filter" && truthy(value)) out.push(object[index])
      else if (name === "some" && truthy(value)) return true
      else if (name === "every" && !truthy(value)) return false
      else if (name === "find" && truthy(value)) return object[index]
    }
    if (name === "some") return false
    if (name === "every") return true
    if (name === "find") return undefined
    return out
  }
  throw new IuiEvalError(t("iui.method-0-is-unavailable", [name]))
}

function stringMethod(object, name, args, depth) {
  if (name === "includes") return object.includes(String(args[0] ?? ""))
  if (name === "startsWith") return object.startsWith(String(args[0] ?? ""))
  if (name === "endsWith") return object.endsWith(String(args[0] ?? ""))
  if (name === "slice") return object.slice(...args.slice(0, 2).map(Number))
  if (name === "substring") return object.substring(...args.slice(0, 2).map(Number))
  if (name === "trim") return object.trim()
  if (name === "toLowerCase") return object.toLowerCase()
  if (name === "toUpperCase") return object.toUpperCase()
  if (name === "split") return object.split(String(args[0] ?? "")).slice(0, MAX_ITEMS)
  if (name === "replace") return object.replace(String(args[0] ?? ""), String(args[1] ?? ""))
  if (name === "repeat") return iuiClip(object.repeat(Math.min(100, Math.max(0, Number(args[0]) || 0))), MAX_STRING)
  if (name === "toString") return object
  throw new IuiEvalError(t("iui.method-0-is-unavailable", [name]))
}

function numberMethod(object, name, args) {
  if (name === "toFixed") {
    const digits = Math.min(20, Math.max(0, Math.trunc(Number(args[0]) || 0)))
    return object.toFixed(digits)
  }
  if (name === "toString") return String(object)
  throw new IuiEvalError(t("iui.method-0-is-unavailable", [name]))
}

function arrayText(value) {
  if (value === null || value === undefined) return ""
  if (typeof value === "object") return iuiFormatValue(value, 200)
  return String(value)
}

function methodCall(object, name, args, depth) {
  if (IUI_DANGEROUS_KEYS.has(name)) throw new IuiEvalError(t("iui.calling-0-is-forbidden", [name]))
  if (Array.isArray(object)) return arrayMethod(object, name, args, depth)
  if (typeof object === "string") return stringMethod(object, name, args, depth)
  if (typeof object === "number") return numberMethod(object, name, args)
  if (object !== null && typeof object === "object") {
    if (Object.prototype.hasOwnProperty.call(object, name) && typeof object[name] === "function") {
      return object[name](...args)
    }
  }
  throw new IuiEvalError(t("iui.method-0-is-unavailable", [name]))
}

function evalCall(node, scope, depth) {
  const args = callArgs(node, scope, depth)
  if (node.callee.type === "member") {
    const object = evalNode(node.callee.object, scope, depth + 1)
    const key = memberKey(node.callee, scope, depth)
    if (IUI_DANGEROUS_KEYS.has(String(key))) throw new IuiEvalError(t("iui.access-to-this-property-is-forbidden"))
    return methodCall(object, String(key), args, depth)
  }
  const callee = evalNode(node.callee, scope, depth + 1)
  return callValue(callee, args, depth)
}

export function callValue(callee, args, depth = 0) {
  guardDepth(depth)
  if (callee !== null && typeof callee === "object" && callee.__iuiClosure === true) {
    return callClosure(callee, args, depth + 1)
  }
  if (typeof callee === "function") return callee(...args)
  throw new IuiEvalError(t("iui.target-is-not-callable"))
}

function evalObject(node, scope, depth) {
  const out = {}
  for (const property of node.properties) {
    if (IUI_DANGEROUS_KEYS.has(property.key)) continue
    out[property.key] = evalNode(property.value, scope, depth + 1)
  }
  return out
}

function evalTemplate(node, scope, depth) {
  let out = ""
  for (const part of node.parts) {
    if (part.kind === "text") out += part.value
    else {
      const value = evalNode(part.expr, scope, depth + 1)
      out += value === null || value === undefined ? "" : iuiFormatValue(value, 400)
    }
    if (out.length > MAX_STRING) throw new IuiEvalError(t("iui.string-too-long"))
  }
  return out
}

function evalNode(node, scope, depth) {
  guardDepth(depth)
  if (node === null || node === undefined) return undefined
  if (node.type === "literal") return node.value
  if (node.type === "identifier") return iuiLookup(scope, node.name)
  if (node.type === "template") return evalTemplate(node, scope, depth)
  if (node.type === "array") return node.items.slice(0, MAX_ITEMS).map((item) => evalNode(item, scope, depth + 1))
  if (node.type === "object") return evalObject(node, scope, depth)
  if (node.type === "member") return evalMember(node, scope, depth)
  if (node.type === "call") return evalCall(node, scope, depth)
  if (node.type === "arrow") return { __iuiClosure: true, params: node.params, body: node.body, scope }
  if (node.type === "unary") return evalUnary(node, scope, depth)
  if (node.type === "binary") return applyBinary(node.op, evalNode(node.left, scope, depth + 1), evalNode(node.right, scope, depth + 1))
  if (node.type === "logical") return evalLogical(node, scope, depth)
  if (node.type === "conditional") {
    return evalNode(truthy(evalNode(node.test, scope, depth + 1)) ? node.then : node.else, scope, depth + 1)
  }
  throw new IuiEvalError(t("iui.unknown-expression-0", [String(node.type)]))
}

function evalUnary(node, scope, depth) {
  const value = evalNode(node.argument, scope, depth + 1)
  if (node.op === "!") return !truthy(value)
  if (node.op === "-") return -toNumber(value)
  if (node.op === "+") return toNumber(value)
  if (node.op === "typeof") return typeof value
  throw new IuiEvalError(t("iui.unknown-operator-0", [node.op]))
}

function evalLogical(node, scope, depth) {
  const left = evalNode(node.left, scope, depth + 1)
  if (node.op === "&&") return truthy(left) ? evalNode(node.right, scope, depth + 1) : left
  if (node.op === "||") return truthy(left) ? left : evalNode(node.right, scope, depth + 1)
  if (node.op === "??") return left === null || left === undefined ? evalNode(node.right, scope, depth + 1) : left
  throw new IuiEvalError(t("iui.unknown-operator-0", [node.op]))
}

export function iuiEval(ast, scope) {
  return evalNode(ast, scope, 0)
}

export function iuiInvoke(callee, args) {
  return callValue(callee, Array.isArray(args) ? args : [], 0)
}

export function iuiBuiltinScope() {
  const scope = iuiScope(null)
  iuiBind(scope, "Math", {
    round: (value) => Math.round(Number(value)),
    floor: (value) => Math.floor(Number(value)),
    ceil: (value) => Math.ceil(Number(value)),
    abs: (value) => Math.abs(Number(value)),
    min: (...values) => Math.min(...values.map(Number)),
    max: (...values) => Math.max(...values.map(Number)),
    pow: (a, b) => Number(a) ** Number(b),
    sqrt: (a) => Math.sqrt(Number(a)),
  })
  iuiBind(scope, "Number", (value) => toNumber(value))
  iuiBind(scope, "String", (value) => (value === null || value === undefined ? "" : String(value)))
  iuiBind(scope, "Boolean", (value) => truthy(value))
  iuiBind(scope, "parseInt", (value, radix) => Number.parseInt(String(value), radix === undefined ? 10 : Number(radix)))
  iuiBind(scope, "parseFloat", (value) => Number.parseFloat(String(value)))
  iuiBind(scope, "JSON", {
    stringify: (value) => {
      try {
        return iuiClip(JSON.stringify(value), MAX_STRING)
      } catch {
        return ""
      }
    },
  })
  return scope
}
