import {
  COMPONENT_SPECS,
  DANGEROUS_KEYS,
  OPENUI_ACTION_NAMES,
  OPENUI_ACTION_CONTEXT_LIMIT,
  OPENUI_ACTION_MESSAGE_LIMIT,
  OPENUI_ACTION_TEXT_LIMIT,
  OPENUI_DEPTH_LIMIT,
  OPENUI_NODE_LIMIT,
  OpenuiError,
  PENDING,
} from "./openui-base.js"
import { openuiParse } from "./openui-parse.js"

function createContext(program, overrides, streaming) {
  return {
    program,
    streaming,
    overrides: overrides instanceof Map ? overrides : new Map(),
    resolved: new Map(),
    statementCache: new Map(),
    activeStatements: new Set(),
    activeStates: new Set(),
    implicitDefaults: new Map(),
  }
}

function safeEval(node, ctx, keyHint) {
  try {
    return evalExpr(node, ctx, keyHint)
  } catch (error) {
    if (error instanceof OpenuiError && error.fatal) throw error
    if (ctx.streaming) return PENDING
    throw error
  }
}

function evalExpr(node, ctx, keyHint) {
  if (!node || typeof node !== "object") return PENDING
  if (node.type === "literal") return node.value
  if (node.type === "state") return resolveState(node.name, ctx)
  if (node.type === "ref") return lookupStatement(node.name, ctx)
  if (node.type === "array") return node.items.map((item) => safeEval(item, ctx))
  if (node.type === "object") {
    const out = {}
    for (const [key, valueNode] of node.entries) {
      if (DANGEROUS_KEYS.has(key)) fail(ctx, "对象键名被保留")
      out[key] = safeEval(valueNode, ctx)
    }
    return out
  }
  if (node.type === "unary") return evalUnary(node, ctx)
  if (node.type === "binary") return evalBinary(node, ctx)
  if (node.type === "ternary") return evalTernary(node, ctx)
  if (node.type === "member") return evalMember(node, ctx)
  if (node.type === "index") return evalIndex(node, ctx)
  if (node.type === "call") return evalCall(node, ctx, keyHint)
  if (node.type === "action") return evalActionNode(node, ctx)
  fail(ctx, "未知表达式")
}

function fail(ctx, message) {
  if (ctx.streaming) return PENDING
  throw new OpenuiError(message)
}

function evalUnary(node, ctx) {
  const value = safeEval(node.arg, ctx)
  if (isPending(value)) return PENDING
  if (node.op === "!") return !value
  if (node.op === "-") return -openuiNumberOf(value, ctx)
  if (node.op === "+") return openuiNumberOf(value, ctx)
  fail(ctx, `不支持的一元运算符 ${node.op}`)
}

function evalBinary(node, ctx) {
  const left = safeEval(node.left, ctx)
  if (isPending(left)) return PENDING
  if (node.op === "&&") {
    if (!truthy(left)) return left
    return safeEval(node.right, ctx)
  }
  if (node.op === "||") {
    if (truthy(left)) return left
    return safeEval(node.right, ctx)
  }
  const right = safeEval(node.right, ctx)
  if (isPending(right)) return PENDING
  return applyBinary(node.op, left, right, ctx)
}

function applyBinary(op, left, right, ctx) {
  if (op === "+" && (typeof left === "string" || typeof right === "string")) return textOf(left) + textOf(right)
  if (op === "==") return simpleEqual(left, right)
  if (op === "!=") return !simpleEqual(left, right)
  if (op === ">" || op === "<" || op === ">=" || op === "<=") {
    const a = openuiNumberOf(left, ctx)
    const b = openuiNumberOf(right, ctx)
    if (op === ">") return a > b
    if (op === "<") return a < b
    if (op === ">=") return a >= b
    return a <= b
  }
  const a = openuiNumberOf(left, ctx)
  const b = openuiNumberOf(right, ctx)
  if (op === "+") return a + b
  if (op === "-") return a - b
  if (op === "*") return a * b
  if (op === "/") {
    if (b === 0) fail(ctx, "不能除以 0")
    return a / b
  }
  if (op === "%") {
    if (b === 0) fail(ctx, "不能除以 0")
    return a % b
  }
  fail(ctx, `不支持的运算符 ${op}`)
}

function simpleEqual(left, right) {
  if (left === right) return true
  if (typeof left === "number" && typeof right === "number") return Number.isFinite(left) && Number.isFinite(right) && left === right
  return false
}

function truthy(value) {
  if (isPending(value)) return false
  return Boolean(value)
}

function evalTernary(node, ctx) {
  const test = safeEval(node.test, ctx)
  if (isPending(test)) return PENDING
  return safeEval(truthy(test) ? node.then : node.else, ctx)
}

function evalMember(node, ctx) {
  const object = safeEval(node.object, ctx)
  if (isPending(object)) return PENDING
  const property = node.property
  if (DANGEROUS_KEYS.has(property)) return fail(ctx, "属性被禁止访问")
  if (Array.isArray(object)) {
    if (/^[0-9]+$/.test(property)) return object[Number(property)]
    const picked = []
    for (const item of object) {
      if (item && typeof item === "object" && property in item) picked.push(item[property])
    }
    return picked
  }
  if (object && typeof object === "object" && Object.prototype.hasOwnProperty.call(object, property)) return object[property]
  return fail(ctx, `未知属性 ${property}`)
}

function evalIndex(node, ctx) {
  const object = safeEval(node.object, ctx)
  if (isPending(object)) return PENDING
  const index = safeEval(node.index, ctx)
  if (isPending(index)) return PENDING
  if (Array.isArray(object)) {
    if (typeof index !== "number" || !Number.isInteger(index)) return fail(ctx, "数组索引需要整数")
    if (index < 0 || index >= object.length) return fail(ctx, "数组索引越界")
    return object[index]
  }
  if (object && typeof object === "object") {
    const key = textOf(index)
    if (DANGEROUS_KEYS.has(key)) return fail(ctx, "属性被禁止访问")
    if (Object.prototype.hasOwnProperty.call(object, key)) return object[key]
  }
  return fail(ctx, "索引无效")
}

function isPending(value) {
  return value === PENDING || (value !== null && typeof value === "object" && value.__openui_pending === true)
}

export function isOpenuiPending(value) {
  return isPending(value)
}

function resolveState(name, ctx) {
  if (ctx.overrides.has(name)) return ctx.overrides.get(name)
  if (ctx.resolved.has(name)) return ctx.resolved.get(name)
  if (ctx.implicitDefaults.has(name)) return ctx.implicitDefaults.get(name)
  if (ctx.activeStates.has(name)) return fail(ctx, `循环引用：${name}`)
  const statement = ctx.program.statements.get(name)
  if (statement === undefined) {
    if (ctx.streaming) return PENDING
    throw new OpenuiError(`未声明的状态 ${name}`)
  }
  ctx.activeStates.add(name)
  let value
  try {
    value = safeEval(statement.ast, ctx)
  } finally {
    ctx.activeStates.delete(name)
  }
  ctx.resolved.set(name, value)
  return value
}

function lookupStatement(name, ctx) {
  if (ctx.statementCache.has(name)) return ctx.statementCache.get(name)
  if (name.startsWith("$")) return resolveState(name, ctx)
  if (ctx.activeStatements.has(name)) return fail(ctx, `循环引用：${name}`)
  const statement = ctx.program.statements.get(name)
  if (statement === undefined) {
    if (ctx.streaming) return PENDING
    throw new OpenuiError(`引用了不存在的标识符 ${name}`)
  }
  ctx.activeStatements.add(name)
  let value
  try {
    value = safeEval(statement.ast, ctx, name)
  } finally {
    ctx.activeStatements.delete(name)
  }
  if (value && typeof value === "object" && value.type === "component" && value.key === undefined) {
    value = { ...value, key: name }
  }
  ctx.statementCache.set(name, value)
  return value
}

function evalActionNode(node, ctx) {
  if (!OPENUI_ACTION_NAMES.includes(node.name)) {
    if (ctx.streaming) return { type: "action", name: node.name, args: node.args || [], line: node.line, valid: false }
    throw new OpenuiError(`第 ${node.line} 行：不支持的按钮动作 @${node.name}`)
  }
  return { type: "action", name: node.name, args: node.args || [], line: node.line, valid: true }
}

function evalCall(node, ctx, keyHint) {
  const spec = COMPONENT_SPECS[node.name]
  if (spec === undefined) return { type: "unknown", name: node.name, line: node.line }
  const argNodes = node.args || []
  if (argNodes.length < spec.min) fail(ctx, `组件 ${node.name} 至少需要 ${spec.min} 个参数`)
  if (argNodes.length > spec.args.length) fail(ctx, `组件 ${node.name} 最多接受 ${spec.args.length} 个参数`)
  const component = {
    type: "component",
    name: node.name,
    key: keyHint,
    line: node.line,
    args: [],
    stateName: null,
    stateValue: undefined,
    action: null,
  }
  for (let index = 0; index < argNodes.length; index += 1) {
    if (index === spec.stateIndex) {
      const raw = argNodes[index]
      if (raw === undefined || raw.type !== "state") {
        fail(ctx, `组件 ${node.name} 的参数 ${index + 1} 必须是 $状态`)
        continue
      }
      component.stateName = raw.name
      continue
    }
    if (index === spec.actionIndex) {
      const resolved = resolveActionArg(argNodes[index], ctx, node.name)
      component.action = resolved
      continue
    }
    component.args[index] = safeEval(argNodes[index], ctx)
  }
  if (spec.stateIndex >= 0) finishBinding(component, spec, ctx, node)
  return component
}

function resolveActionArg(raw, ctx, componentName) {
  if (raw === undefined) return fail(ctx, `组件 ${componentName} 缺少动作参数`)
  let action = raw
  if (raw.type === "ref") {
    const value = lookupStatement(raw.name, ctx)
    if (isPending(value)) return { type: "action", name: "", args: [], valid: false }
    action = value && value.type === "action" ? value : raw
  }
  if (action.type !== "action") return fail(ctx, `组件 ${componentName} 的动作参数必须是 @动作`)
  if (!OPENUI_ACTION_NAMES.includes(action.name)) {
    if (ctx.streaming) return { type: "action", name: action.name, args: action.args || [], line: action.line, valid: false }
    throw new OpenuiError(`第 ${action.line} 行：不支持的按钮动作 @${action.name}`)
  }
  return { type: "action", name: action.name, args: action.args || [], line: action.line, valid: true }
}

function finishBinding(component, spec, ctx) {
  const name = component.stateName
  if (name === null) return
  if (!ctx.program.statements.has(name) && !ctx.implicitDefaults.has(name)) {
    ctx.implicitDefaults.set(name, implicitDefault(component, name))
  }
  component.stateValue = resolveState(name, ctx)
  component.args[spec.stateIndex] = component.stateValue
}

function implicitDefault(component, name) {
  if (component.name === "Toggle") return false
  if (component.name === "Input") return ""
  if (component.name === "Select") {
    const options = component.args[1]
    if (Array.isArray(options) && options.length > 0) return textOf(options[0])
    return ""
  }
  if (component.name === "Slider") {
    const min = component.args[1]
    return typeof min === "number" && Number.isFinite(min) ? min : 0
  }
  return name
}

function staticLiteral(ast, ctx) {
  if (!ast) return undefined
  if (ast.type === "literal") return ast.value
  if (ast.type === "unary" && ast.op === "-" && ast.arg && ast.arg.type === "literal" && typeof ast.arg.value === "number") return -ast.arg.value
  if (ast.type === "state" && ctx.program.statements.has(ast.name)) {
    try {
      return safeEval(ast, ctx)
    } catch {
      return undefined
    }
  }
  return undefined
}

function scanImplicitStates(value, program, ctx) {
  if (Array.isArray(value)) {
    for (const item of value) scanImplicitStates(item, program, ctx)
    return
  }
  if (!value || typeof value !== "object") return
  if (value.type === "call") {
    const spec = COMPONENT_SPECS[value.name]
    const args = value.args || []
    const raw = spec && spec.stateIndex >= 0 ? args[spec.stateIndex] : undefined
    if (spec && spec.stateIndex >= 0 && raw && raw.type === "state" && !program.statements.has(raw.name) && !ctx.implicitDefaults.has(raw.name)) {
      let fallback = raw.name
      if (value.name === "Toggle") fallback = false
      else if (value.name === "Input") fallback = ""
      else if (value.name === "Select") {
        const first = staticLiteral(args[1] && args[1].type === "array" ? args[1].items && args[1].items[0] : undefined, ctx)
        fallback = first === undefined ? "" : textOf(first)
      } else if (value.name === "Slider") {
        const min = staticLiteral(args[1], ctx)
        fallback = typeof min === "number" && Number.isFinite(min) ? min : 0
      }
      ctx.implicitDefaults.set(raw.name, fallback)
    }
  }
  for (const key of Object.keys(value)) scanImplicitStates(value[key], program, ctx)
}

function defaultForState(name, program) {
  const statement = program.statements.get(name)
  if (statement === undefined) return PENDING
  const ctx = createContext(program, new Map(), true)
  try {
    return safeEval(statement.ast, ctx)
  } catch {
    return PENDING
  }
}

function inspectTree(value, depth, seen) {
  if (depth > OPENUI_DEPTH_LIMIT) throw new OpenuiError(`UI 嵌套超过 ${OPENUI_DEPTH_LIMIT} 层，已按原文显示`, true)
  if (isPending(value)) return 0
  if (Array.isArray(value)) {
    let count = 0
    for (const item of value) count += inspectTree(item, depth + 1, seen)
    return count
  }
  if (!value || typeof value !== "object") return 0
  if (value.type === "component") {
    seen.count += 1
    if (seen.count > OPENUI_NODE_LIMIT) throw new OpenuiError(`UI 节点超过 ${OPENUI_NODE_LIMIT} 个，已按原文显示`, true)
    let count = 1
    for (const arg of value.args) count += inspectTree(arg, depth + 1, seen)
    return count
  }
  let count = 0
  for (const key of Object.keys(value)) count += inspectTree(value[key], depth + 1, seen)
  return count
}

function rootNameOf(program, ctx) {
  if (program.statements.has("root")) return "root"
  for (const name of program.order) {
    const statement = program.statements.get(name)
    if (statement === undefined || !statement.ast || statement.ast.type !== "call") continue
    if (COMPONENT_SPECS[statement.ast.name] !== undefined) return name
  }
  if (ctx.streaming) return null
  throw new OpenuiError("缺少 root 组件（第一行写 root = Stack([...])）")
}

function stateDefaultsOf(program, ctx) {
  const defaults = new Map()
  for (const [name, value] of ctx.implicitDefaults) defaults.set(name, value)
  for (const name of program.order) {
    if (!name.startsWith("$")) continue
    const value = ctx.resolved.has(name) ? ctx.resolved.get(name) : defaultForState(name, program)
    if (!isPending(value)) defaults.set(name, value)
  }
  return defaults
}

function stateNamesOf(program, defaults) {
  const names = new Set(defaults.keys())
  for (const name of program.order) if (name.startsWith("$")) names.add(name)
  return names
}

export function openuiEvaluate(program, options = {}) {
  const streaming = options.streaming === true
  const provided = options.state instanceof Map ? options.state : new Map()
  const ctx = createContext(program, provided, streaming)
  try {
    for (const name of program.order) {
      const statement = program.statements.get(name)
      if (statement !== undefined && statement.ast) scanImplicitStates(statement.ast, program, ctx)
    }
    const rootName = rootNameOf(program, ctx)
    if (rootName === null) return { ok: true, root: null, program, defaults: stateDefaultsOf(program, ctx), stateNames: new Set(), streaming, pending: true }
    const root = lookupStatement(rootName, ctx)
    if (isPending(root)) return { ok: true, root: null, program, defaults: stateDefaultsOf(program, ctx), stateNames: stateNamesOf(program, ctx.implicitDefaults), streaming, pending: true }
    if (!root || root.type !== "component") {
      if (streaming) return { ok: true, root: null, program, defaults: stateDefaultsOf(program, ctx), stateNames: stateNamesOf(program, ctx.implicitDefaults), streaming, pending: true }
      throw new OpenuiError("root 必须求值为一个白名单组件")
    }
    inspectTree(root, 0, { count: 0 })
    const defaults = stateDefaultsOf(program, ctx)
    return { ok: true, root: { ...root, key: "root" }, program, defaults, stateNames: stateNamesOf(program, defaults), streaming, pending: false }
  } catch (error) {
    if (error instanceof OpenuiError && error.fatal) return { ok: false, note: error.message, fatal: true }
    if (streaming) {
      return { ok: true, root: null, program, defaults: new Map(), stateNames: new Set(), streaming: true, pending: true, note: error instanceof Error ? error.message : "" }
    }
    return { ok: false, note: error instanceof Error ? error.message : "UI 解析失败" }
  }
}

export function openuiLoad(source, options = {}) {
  const parsed = openuiParse(source, { streaming: options.streaming === true })
  if (!parsed.ok) return parsed
  return openuiEvaluate(parsed.program, options)
}

export function openuiCheck(source) {
  const loaded = openuiLoad(source, { streaming: false })
  return loaded.ok ? { ok: true } : { ok: false, note: loaded.note }
}

export function openuiNumberOf(value, ctx) {
  if (isPending(value)) return PENDING
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  if (ctx && ctx.streaming) return PENDING
  throw new OpenuiError("需要有限数字")
}

export function textOf(value) {
  if (isPending(value)) return "…"
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "—"
  if (typeof value === "boolean") return value ? "true" : "false"
  if (Array.isArray(value)) return value.map((item) => textOf(item)).join(", ")
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

export function openuiFormatNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function openuiFormatMetric(value) {
  if (isPending(value)) return "…"
  if (value === null || value === undefined) return "—"
  if (typeof value === "number") return openuiFormatNumber(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  return textOf(value)
}

export function isSafeOpenUrl(url) {
  const raw = String(url ?? "")
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    if (code < 32 || code === 127) return false
  }
  const text = raw.trim()
  if (text === "" || text.length > 2048) return false
  if (text.includes("\\")) return false
  if (text.startsWith("//")) return false
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text)
  if (scheme !== null) {
    const name = scheme[1].toLowerCase()
    return name === "http" || name === "https"
  }
  return true
}

export function plainValue(value, depth = 0) {
  if (depth > 8) throw new OpenuiError("上下文嵌套太深")
  if (isPending(value)) throw new OpenuiError("上下文尚未生成完成")
  if (value === null || value === undefined) return value === undefined ? undefined : null
  if (typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new OpenuiError("上下文包含无效数字")
    return value
  }
  if (Array.isArray(value)) return value.map((item) => plainValue(item, depth + 1))
  if (typeof value === "object") {
    if (value.type === "component" || value.type === "action" || value.type === "unknown") throw new OpenuiError("上下文只能包含普通值")
    const out = {}
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key)) throw new OpenuiError("上下文的键名被保留")
      const item = plainValue(value[key], depth + 1)
      if (item !== undefined) out[key] = item
    }
    return out
  }
  throw new OpenuiError("上下文包含不支持的值")
}

export function openuiFormatAction(message, context) {
  const text = textOf(message)
  if (text.trim() === "") return { ok: false, note: "按钮消息为空" }
  if (text.length > OPENUI_ACTION_MESSAGE_LIMIT) return { ok: false, note: `按钮消息超过 ${OPENUI_ACTION_MESSAGE_LIMIT} 字` }
  let suffix = ""
  if (context !== undefined) {
    let plain
    try {
      plain = plainValue(context)
    } catch (error) {
      return { ok: false, note: error instanceof Error ? error.message : "上下文无法序列化" }
    }
    let json
    try {
      json = JSON.stringify(plain)
    } catch {
      return { ok: false, note: "上下文无法序列化" }
    }
    if (typeof json !== "string") return { ok: false, note: "上下文无法序列化" }
    if (json.length > OPENUI_ACTION_CONTEXT_LIMIT) return { ok: false, note: "上下文超过长度限制" }
    suffix = `\n（OpenUI action：${json}）`
  }
  const full = text + suffix
  if (full.length > OPENUI_ACTION_TEXT_LIMIT) return { ok: false, note: "回传消息超过长度限制" }
  return { ok: true, text: full, message: text, context }
}

function stateSummary(state) {
  const out = {}
  if (state instanceof Map) {
    for (const [name, value] of state) {
      if (!name.startsWith("$")) continue
      try {
        const plain = plainValue(value)
        if (plain !== undefined) out[name] = plain
      } catch {
        return { ok: false, note: "状态里含有无法回传的值" }
      }
    }
  }
  return { ok: true, value: out }
}

function evaluateAssistantAction(action, ctx, state) {
  if ((action.args || []).length < 1) return { ok: false, note: "@ToAssistant 需要消息文本" }
  if ((action.args || []).length > 2) return { ok: false, note: "@ToAssistant 最多接受两个参数" }
  const message = safeEval(action.args[0], ctx)
  if (isPending(message)) return { ok: false, note: "消息尚未生成完成" }
  let context
  if (action.args.length === 2) {
    context = safeEval(action.args[1], ctx)
    if (isPending(context)) return { ok: false, note: "上下文尚未生成完成" }
  }
  const formatted = openuiFormatAction(message, context)
  if (!formatted.ok) return formatted
  const summary = stateSummary(state)
  if (!summary.ok) return summary
  const event = {
    type: "continue_conversation",
    humanFriendlyMessage: formatted.message,
    params: context === undefined ? {} : { context: plainValue(context) },
    formState: summary.value,
  }
  return { ok: true, kind: "assistant", event, text: formatted.text, message: formatted.message, context: context === undefined ? undefined : plainValue(context) }
}

function evaluateResetAction(action, ctx, state) {
  const names = (action.args || []).map((arg) => {
    if (!arg || arg.type !== "state") throw new OpenuiError("@Reset 的参数必须是 $状态")
    return arg.name
  })
  if (names.length === 0 && state instanceof Map) {
    for (const name of state.keys()) if (name.startsWith("$")) names.push(name)
  }
  for (const name of names) {
    if (!ctx.program.statements.has(name) && !(state instanceof Map && state.has(name))) throw new OpenuiError(`未知状态 ${name}`)
  }
  return { ok: true, kind: "reset", names }
}

function evaluateSetAction(action, ctx, state) {
  const args = action.args || []
  if (args.length !== 2) throw new OpenuiError("@Set 需要两个参数：$状态 和 值")
  const target = args[0]
  if (!target || target.type !== "state") throw new OpenuiError("@Set 的第一个参数必须是 $状态")
  if (!ctx.program.statements.has(target.name) && !(state instanceof Map && state.has(target.name))) throw new OpenuiError(`未知状态 ${target.name}`)
  const value = safeEval(args[1], ctx)
  if (isPending(value)) throw new OpenuiError("值尚未生成完成")
  return { ok: true, kind: "set", name: target.name, value: plainValue(value) }
}

function evaluateOpenUrlAction(action, ctx) {
  const args = action.args || []
  if (args.length !== 1) throw new OpenuiError("@OpenUrl 需要一个链接")
  const value = safeEval(args[0], ctx)
  if (isPending(value)) throw new OpenuiError("链接尚未生成完成")
  const url = textOf(value).trim()
  if (!isSafeOpenUrl(url)) throw new OpenuiError("链接被拒绝：仅支持 http/https 或相对地址")
  return { ok: true, kind: "open", url }
}

export function openuiEvaluateAction(program, action, state) {
  if (!program || !action || typeof action !== "object") return { ok: false, note: "动作无效" }
  const ctx = createContext(program, state instanceof Map ? state : new Map(), false)
  try {
    if (!OPENUI_ACTION_NAMES.includes(action.name)) return { ok: false, note: "不支持的按钮动作" }
    if (action.name === "ToAssistant") return evaluateAssistantAction(action, ctx, state)
    if (action.name === "Reset") return evaluateResetAction(action, ctx, state)
    if (action.name === "Set") return evaluateSetAction(action, ctx, state)
    return evaluateOpenUrlAction(action, ctx)
  } catch (error) {
    return { ok: false, note: error instanceof Error ? error.message : "动作执行失败" }
  }
}
