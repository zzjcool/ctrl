import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/web/public")

const GLOBAL_NAMES = new Set([
  "globalThis",
  "window",
  "document",
  "navigator",
  "location",
  "history",
  "localStorage",
  "sessionStorage",
  "console",
  "fetch",
  "Headers",
  "Request",
  "Response",
  "AbortController",
  "AbortSignal",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "queueMicrotask",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "requestIdleCallback",
  "structuredClone",
  "performance",
  "crypto",
  "matchMedia",
  "getComputedStyle",
  "alert",
  "confirm",
  "prompt",
  "atob",
  "btoa",
  "Image",
  "Audio",
  "EventSource",
  "WebSocket",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
  "CustomEvent",
  "Event",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLDivElement",
  "HTMLCanvasElement",
  "Node",
  "NodeList",
  "Document",
  "DocumentFragment",
  "DOMParser",
  "XMLSerializer",
  "Blob",
  "File",
  "FileReader",
  "FormData",
  "URL",
  "URLSearchParams",
  "TextDecoder",
  "TextEncoder",
  "Object",
  "Array",
  "Math",
  "JSON",
  "Promise",
  "String",
  "Number",
  "Boolean",
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "Symbol",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "ArrayBuffer",
  "Uint8Array",
  "Float32Array",
  "Intl",
  "BigInt",
  "Reflect",
  "Proxy",
  "NaN",
  "Infinity",
  "undefined",
  "arguments",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURIComponent",
  "decodeURIComponent",
  "encodeURI",
  "decodeURI",
  "eval",
])

type ModuleFacts = {
  declares: Set<string>
  exports: Set<string>
  refs: Set<string>
}

function bindingNames(node: ts.Node, out: string[]) {
  if (ts.isIdentifier(node)) out.push(node.text)
  else if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    for (const element of node.elements) bindingNames(element, out)
  } else if (ts.isBindingElement(node)) bindingNames(node.name, out)
}

function isReference(node: ts.Identifier) {
  const parent = node.parent
  if (!parent) return false
  if (ts.isShorthandPropertyAssignment(parent)) return true
  if (ts.isExportSpecifier(parent)) return false
  if (ts.isImportSpecifier(parent)) return false
  return (parent as { name?: ts.Node }).name !== node
}

function collectDeclarations(node: ts.Node, out: Set<string>) {
  if (
    ts.isVariableDeclaration(node) ||
    ts.isParameter(node) ||
    ts.isBindingElement(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isPropertySignature(node) ||
    ts.isMethodSignature(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isEnumMember(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node)
  ) {
    const names: string[] = []
    if (node.name) bindingNames(node.name, names)
    for (const name of names) out.add(name)
  }
  if (ts.isImportDeclaration(node) && node.importClause) {
    const clause = node.importClause
    if (clause.name) out.add(clause.name.text)
    const bindings = clause.namedBindings
    if (bindings) {
      if (ts.isNamespaceImport(bindings)) out.add(bindings.name.text)
      else for (const spec of bindings.elements) out.add(spec.name.text)
    }
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    const names: string[] = []
    bindingNames(node.variableDeclaration.name, names)
    for (const name of names) out.add(name)
  }
}

function collectExports(node: ts.Node, out: Set<string>) {
  if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
    for (const spec of node.exportClause.elements) out.add(spec.name.text)
    return
  }
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined
  const exported = modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false
  if (!exported) return
  if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      const names: string[] = []
      bindingNames(declaration.name, names)
      for (const name of names) out.add(name)
    }
    return
  }
  const named =
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node)
  if (!named || !node.name) return
  const names: string[] = []
  bindingNames(node.name, names)
  for (const name of names) out.add(name)
}

function scanModule(name: string, source: string): ModuleFacts {
  const parsed = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const declares = new Set<string>()
  const exports = new Set<string>()
  const refs = new Set<string>()
  const visit = (node: ts.Node) => {
    collectDeclarations(node, declares)
    collectExports(node, exports)
    if (ts.isIdentifier(node) && isReference(node)) refs.add(node.text)
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return { declares, exports, refs }
}

function missingImports(sources: Map<string, string>) {
  const facts = new Map<string, ModuleFacts>()
  for (const [name, source] of sources) facts.set(name, scanModule(name, source))
  const owners = new Map<string, Set<string>>()
  for (const [name, module] of facts) {
    for (const exported of module.exports) {
      if (!owners.has(exported)) owners.set(exported, new Set())
      owners.get(exported)?.add(name)
    }
  }
  const missing: string[] = []
  for (const [name, module] of facts) {
    for (const ref of module.refs) {
      if (module.declares.has(ref)) continue
      if (GLOBAL_NAMES.has(ref)) continue
      const exporters = [...(owners.get(ref) ?? [])].filter((owner) => owner !== name)
      if (exporters.length === 0) continue
      missing.push(`${name}: ${ref} -> ${exporters.sort().join(", ")}`)
    }
  }
  return missing.sort()
}

function readPublicSources() {
  const files = readdirSync(publicDir)
    .filter((file) => file.endsWith(".js"))
    .sort()
  const sources = new Map<string, string>()
  for (const file of files) sources.set(file, readFileSync(path.join(publicDir, file), "utf8"))
  return { files, sources }
}

const FIXTURE = new Map<string, string>([
  ["source.js", "export function alpha(value) {\n  return value\n}\nexport const beta = 2\n"],
  ["broken.js", "export function useIt(value) {\n  return alpha(value) + beta\n}\n"],
  ["fixed.js", 'import { alpha, beta } from "./source.js"\nexport function useIt(value) {\n  return alpha(value) + beta\n}\n'],
  [
    "decoys.js",
    'const local = { alpha: 1, beta: 2 }\nexport function read() {\n  const alpha = local.alpha\n  document.title = String(local.beta)\n  return globalThis.alpha + alpha\n}\n',
  ],
])

test("every web module imports the exported names it uses from other modules", () => {
  assert.deepEqual(missingImports(FIXTURE), [
    "broken.js: alpha -> source.js",
    "broken.js: beta -> source.js",
  ])

  const { files, sources } = readPublicSources()
  assert.ok(files.length >= 20, `expected the public directory to be scanned, saw ${files.length} files`)
  assert.ok(sources.size === files.length)
  assert.ok(files.includes("workers.js"))
  assert.deepEqual(missingImports(sources), [])
})
