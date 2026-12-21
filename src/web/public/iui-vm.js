import { IUI_LABEL_LIMIT, IUI_TEXT_LIMIT, iuiClip, iuiClone, iuiFormatValue, iuiIsCallable, iuiSafeUrl } from "./iui-base.js"
import { iuiSanitizeProps, iuiComponentSpec } from "./iui-catalog.js"
import { iuiBuiltinScope, iuiBind, iuiEval, iuiInvoke, iuiScope } from "./iui-eval.js"

const MAX_EACH = 200
const MAX_ITEMS = 400

function report(env, message) {
  if (Array.isArray(env.diagnostics) && env.diagnostics.length < 80) env.diagnostics.push(message)
}

function makeSetter(env, key) {
  if (!(env.setters instanceof Map)) env.setters = new Map()
  if (env.setters.has(key)) return env.setters.get(key)
  const setter = (next) => {
    let value = next
    if (iuiIsCallable(next)) {
      try {
        value = iuiInvoke(next, [env.states.get(key)])
      } catch {
        return
      }
    }
    env.states.set(key, value)
    if (typeof env.refresh === "function") env.refresh()
  }
  env.setters.set(key, setter)
  return setter
}

function safeEval(ast, scope, env, label) {
  if (ast === null || ast === undefined) return undefined
  try {
    return iuiEval(ast, scope)
  } catch (error) {
    report(env, `expression_error:${label}:${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

function runStatements(env, statements, scope) {
  for (const statement of statements) {
    if (statement.kind === "state") {
      const fallback = safeEval(statement.defaultAst, scope, env, `state:${statement.name}`)
      const key = `state:${statement.key || statement.name}`
      if (!env.states.has(key)) env.states.set(key, iuiClone(fallback))
      try {
        iuiBind(scope, statement.name, env.states.get(key))
        iuiBind(scope, statement.setter, makeSetter(env, key))
      } catch (error) {
        report(env, `statement_error:${statement.name}:${error instanceof Error ? error.message : String(error)}`)
      }
      continue
    }
    if (statement.kind === "const") {
      const value = safeEval(statement.exprAst, scope, env, statement.name)
      try {
        iuiBind(scope, statement.name, value)
      } catch (error) {
        report(env, `statement_error:${statement.name}:${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
}

function evalRawProp(prop, scope, env, component, explicit) {
  const value = prop.value
  if (value.kind === "boolean") return { ok: true, value: true }
  if (value.kind === "string") return { ok: true, value: value.value }
  if (value.ast === null || value.ast === undefined) return { ok: false }
  try {
    return { ok: true, value: iuiEval(value.ast, scope) }
  } catch (error) {
    report(env, `expression_error:${component}.${prop.name}:${error instanceof Error ? error.message : String(error)}`)
    return { ok: false }
  }
}

function evalElementProps(node, scope, env) {
  const raw = {}
  let explicitKey = ""
  for (const prop of node.props) {
    if (prop.name === "key") {
      const keyed = evalRawProp(prop, scope, env, node.name, true)
      if (keyed.ok && (typeof keyed.value === "string" || typeof keyed.value === "number")) explicitKey = String(keyed.value)
      continue
    }
    const evaluated = evalRawProp(prop, scope, env, node.name, false)
    if (evaluated.ok) raw[prop.name] = evaluated.value
  }
  const clean = iuiSanitizeProps(node.name, raw, (message) => report(env, message))
  return { clean, explicitKey }
}

function formatExprValue(value) {
  return iuiFormatValue(value, IUI_TEXT_LIMIT)
}

function inlineMarkdown(item, scope, key, env, depth) {
  if (item.type === "strong" || item.type === "em") {
    return [{ type: item.type === "strong" ? "strong" : "em", children: evalInlineItems(item.children, scope, `${key}/${item.type}`, env, depth + 1), key }]
  }
  if (item.type === "code") return [{ type: "inlineCode", text: String(item.text ?? ""), key }]
  if (item.type === "link") {
    const children = evalInlineItems(item.children, scope, `${key}/link`, env, depth + 1)
    if (!iuiSafeUrl(item.href)) return children
    return [{ type: "link", href: String(item.href).trim(), children, key }]
  }
  if (item.type === "expr") {
    const value = safeEval(item.ast, scope, env, "interpolation")
    const text = value === null || value === undefined ? "" : formatExprValue(value)
    return text === "" ? [] : [{ type: "text", text, key }]
  }
  if (item.type === "element") {
    const vnode = makeElementVnode(item, scope, key, env, depth + 1, true)
    return vnode === null ? [] : [vnode]
  }
  return []
}

function evalInlineItems(items, scope, parentKey, env, depth) {
  const out = []
  if (!Array.isArray(items) || depth > 40) return out
  let index = 0
  for (const item of items) {
    if (out.length >= MAX_ITEMS) break
    const key = `${parentKey}/${index}`
    index += 1
    if (item && item.type === "if") {
      out.push(...evalInlineIf(item, scope, key, env, depth + 1))
      continue
    }
    if (item && item.type === "each") {
      out.push(...evalInlineEach(item, scope, key, env, depth + 1))
      continue
    }
    if (item && item.type === "text") {
      if (item.text !== "") out.push({ type: "text", text: String(item.text), key })
      continue
    }
    if (item && typeof item === "object") out.push(...inlineMarkdown(item, scope, key, env, depth + 1))
  }
  return out
}

function evalCondition(cond, scope, env) {
  if (cond === null || cond === undefined) return false
  const value = safeEval(cond, scope, env, "condition")
  return Boolean(value)
}

function evalInlineIf(node, scope, key, env, depth) {
  const branches = Array.isArray(node.branches) ? node.branches : []
  for (let index = 0; index < branches.length; index += 1) {
    const branch = branches[index]
    if (!evalCondition(branch.cond, scope, env)) continue
    return evalInlineItems(branch.children, scope, `${key}/if${index}`, env, depth + 1)
  }
  return evalInlineItems(node.elseChildren ?? [], scope, `${key}/else`, env, depth + 1)
}

function evalBlockIf(node, scope, key, env, depth) {
  const branches = Array.isArray(node.branches) ? node.branches : []
  for (let index = 0; index < branches.length; index += 1) {
    const branch = branches[index]
    if (!evalCondition(branch.cond, scope, env)) continue
    return evalBlockNodes(branch.children, scope, `${key}/if${index}`, env, depth + 1)
  }
  return evalBlockNodes(node.elseChildren ?? [], scope, `${key}/else`, env, depth + 1)
}

function eachItems(node, scope, env) {
  const list = safeEval(node.list, scope, env, "each")
  return Array.isArray(list) ? list.slice(0, MAX_EACH) : []
}

function evalInlineEach(node, scope, key, env, depth) {
  const list = eachItems(node, scope, env)
  if (list.length === 0) return evalInlineItems(node.elseChildren ?? [], scope, `${key}/else`, env, depth + 1)
  const out = []
  for (let index = 0; index < list.length; index += 1) {
    const child = iuiScope(scope)
    try {
      iuiBind(child, node.item, list[index])
      if (node.indexName !== "") iuiBind(child, node.indexName, index)
    } catch {
      continue
    }
    out.push(...evalInlineItems(node.children, child, `${key}/e${index}`, env, depth + 1))
  }
  return out
}

function evalBlockEach(node, scope, key, env, depth) {
  const list = eachItems(node, scope, env)
  if (list.length === 0) return evalBlockNodes(node.elseChildren ?? [], scope, `${key}/else`, env, depth + 1)
  const out = []
  for (let index = 0; index < list.length; index += 1) {
    const child = iuiScope(scope)
    try {
      iuiBind(child, node.item, list[index])
      if (node.indexName !== "") iuiBind(child, node.indexName, index)
    } catch {
      continue
    }
    out.push(...evalBlockNodes(node.children, child, `${key}/e${index}`, env, depth + 1))
  }
  return out
}

function makeElementVnode(node, scope, key, env, depth, inline) {
  if (node === null || node === undefined || depth > 40) return null
  if (inline && node.name !== "bold" && node.name !== "code" && node.name !== "icon") {
    report(env, `inline_component:${node.name}`)
    return null
  }
  if (!inline) {
    const spec = iuiComponentSpec(node.name)
    if (spec === null) {
      report(env, `unknown_component:${node.name}`)
      return null
    }
  }
  const { clean, explicitKey } = evalElementProps(node, scope, env)
  if (clean === null) {
    report(env, `unknown_component:${node.name}`)
    return null
  }
  const uniqueKey = explicitKey === "" ? `${key}:${node.name}` : `${key}:${node.name}:${explicitKey}`
  if (inline) {
    if (node.name === "bold") {
      return { type: "strong", children: evalInlineItems(node.children, scope, `${uniqueKey}/c`, env, depth + 1), key: uniqueKey }
    }
    if (node.name === "code") {
      return { type: "inlineCode", children: evalInlineItems(node.children, scope, `${uniqueKey}/c`, env, depth + 1), key: uniqueKey }
    }
    return { type: "inlineIcon", name: clean.name ?? "info", key: uniqueKey }
  }
  const children = node.childrenMode === "inline"
    ? evalInlineItems(node.children, scope, `${uniqueKey}/c`, env, depth + 1)
    : evalBlockNodes(node.children, scope, `${uniqueKey}/c`, env, depth + 1)
  return { type: "element", name: node.name, props: clean, children, key: uniqueKey }
}

function markdownVnode(node, scope, key, env, depth) {
  if (node.type === "mdHeading") {
    return { type: "mdHeading", level: node.level, inlines: evalInlineItems(node.inlines, scope, `${key}/i`, env, depth + 1), key }
  }
  if (node.type === "mdPara") return { type: "mdPara", inlines: evalInlineItems(node.inlines, scope, `${key}/i`, env, depth + 1), key }
  if (node.type === "mdQuote") return { type: "mdQuote", inlines: evalInlineItems(node.inlines, scope, `${key}/i`, env, depth + 1), key }
  if (node.type === "mdCode") return { type: "mdCode", lang: node.lang, text: node.text, key }
  if (node.type === "mdHr") return { type: "mdHr", key }
  if (node.type === "mdList") {
    const items = []
    for (let index = 0; index < node.items.length; index += 1) {
      items.push(evalInlineItems(node.items[index], scope, `${key}/li${index}`, env, depth + 1))
    }
    return { type: "mdList", ordered: node.ordered, items, key }
  }
  return null
}

function evalBlockNodes(nodes, scope, parentKey, env, depth) {
  const out = []
  if (!Array.isArray(nodes) || depth > 40) return out
  let index = 0
  for (const node of nodes) {
    if (out.length >= MAX_ITEMS) break
    const key = `${parentKey}/${index}`
    index += 1
    if (node === null || node === undefined) continue
    if (node.type === "if") {
      out.push(...evalBlockIf(node, scope, key, env, depth + 1))
      continue
    }
    if (node.type === "each") {
      out.push(...evalBlockEach(node, scope, key, env, depth + 1))
      continue
    }
    if (node.type === "element") {
      const vnode = makeElementVnode(node, scope, key, env, depth + 1, false)
      if (vnode !== null) out.push(vnode)
      continue
    }
    if (node.type && node.type.startsWith("md")) {
      const vnode = markdownVnode(node, scope, key, env, depth + 1)
      if (vnode !== null) out.push(vnode)
    }
  }
  return out
}

export function iuiVmRender(parsed, env) {
  if (!env || !(env.states instanceof Map)) throw new Error("iuiVmRender needs states")
  env.diagnostics = []
  env.setters = env.setters instanceof Map ? env.setters : new Map()
  const base = iuiScope(iuiBuiltinScope())
  iuiBind(base, "GenUI", env.actions ?? {})
  const scope = iuiScope(base)
  runStatements(env, Array.isArray(parsed.statements) ? parsed.statements : [], scope)
  const vnodes = evalBlockNodes(parsed.nodes, scope, "r", env, 0)
  return { vnodes, diagnostics: env.diagnostics }
}

export function iuiLabel(value) {
  return iuiClip(value ?? "", IUI_LABEL_LIMIT)
}
