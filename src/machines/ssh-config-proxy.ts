import type { MachineProxy } from "../shared/machine-types.ts"
import { parseProxyCommand, parseProxyJump } from "./proxy.ts"

export interface ProxyDirective {
  key: string
  values: string[]
  raw: string
}

export interface ProxyFields {
  proxy?: MachineProxy
  proxyResolved?: boolean
  proxyInvalid?: boolean
  unsupported: string[]
  blocking: boolean
}

export function rawValueOf(line: string): string {
  let index = 0
  while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1
  if (index >= line.length || line[index] === "#") return ""
  while (index < line.length && line[index] !== " " && line[index] !== "\t" && line[index] !== "=") index += 1
  while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1
  if (line[index] === "=") {
    index += 1
    while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1
  }
  let quote: string | undefined
  let out = ""
  for (; index < line.length; index += 1) {
    const char = line[index] as string
    if (quote !== undefined) {
      if (char === "\\" && index + 1 < line.length) {
        out += char + (line[index + 1] as string)
        index += 1
        continue
      }
      out += char
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      out += char
      continue
    }
    if (char === "#" && (out === "" || /\s/u.test(line[index - 1] ?? ""))) break
    out += char
  }
  return out.trim()
}

function unquoteDirectiveValue(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' || first === "'") && last === first) {
      const inner = trimmed.slice(1, -1)
      if (!inner.includes(first)) return inner
    }
  }
  return trimmed
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value)
}

export function applyProxyDirective(fields: ProxyFields, directive: ProxyDirective): boolean {
  const value = directive.values[0]
  if (directive.key === "proxycommand" || directive.key === "proxyjump") {
    if (fields.proxyResolved !== true) {
      fields.proxyResolved = true
      const raw = unquoteDirectiveValue(directive.raw)
      if (raw !== "" && raw.toLowerCase() !== "none") {
        if (directive.key === "proxycommand") {
          const parsed = parseProxyCommand(raw)
          if (parsed.ok) fields.proxy = { type: "command", command: parsed.command }
          else fields.proxyInvalid = true
        } else {
          const parsed = parseProxyJump(raw)
          if (parsed.ok) fields.proxy = { type: "jump", jump: parsed.jump }
          else fields.proxyInvalid = true
        }
      }
    }
    return true
  }
  if (directive.key === "proxyusefdpass") {
    const enabled = value !== undefined && /^(yes|true|on)$/iu.test(value)
    if (enabled) {
      pushUnique(fields.unsupported, "ProxyUseFdpass")
      fields.blocking = true
    }
    return true
  }
  return false
}
