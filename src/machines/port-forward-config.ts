import net from "node:net"
import { MACHINE_FORWARD_LABEL_MAX, MACHINE_FORWARDS_MAX, type MachineForward } from "../shared/machine-types.ts"

export const PORT_FORWARD_RESERVED_PORT = 7333

export const DEFAULT_FORWARD_TARGET_HOST = "127.0.0.1"

export type ForwardParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function validateForwardLabel(value: unknown): ForwardParseResult<string | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined }
  if (typeof value !== "string") return { ok: false, error: "label must be a string" }
  const label = value.trim()
  if (label === "") return { ok: true, value: undefined }
  if (Array.from(label).length > MACHINE_FORWARD_LABEL_MAX) {
    return { ok: false, error: `label must be ≤${MACHINE_FORWARD_LABEL_MAX} characters` }
  }
  if (/[\u0000-\u001f\u007f]/u.test(label)) return { ok: false, error: "label cannot contain control characters" }
  return { ok: true, value: label }
}

export function validateForwardTargetHost(value: unknown): ForwardParseResult<string> {
  if (value === undefined || value === null) return { ok: true, value: DEFAULT_FORWARD_TARGET_HOST }
  if (typeof value !== "string") return { ok: false, error: "targetHost must be a string" }
  const raw = value.trim()
  if (raw === "" || raw.length > 255) return { ok: false, error: "targetHost must be a non-empty string ≤255 characters" }
  if (/[\s\u0000-\u001f\u007f@/]/u.test(raw) || raw.startsWith("-")) {
    return { ok: false, error: "targetHost must be an IP or hostname without user@, scheme, whitespace or parameters" }
  }
  if (raw.startsWith("[") || raw.endsWith("]")) {
    if (!raw.startsWith("[") || !raw.endsWith("]")) return { ok: false, error: "targetHost has an invalid IPv6 bracket form" }
    const inner = raw.slice(1, -1)
    if (net.isIP(inner) !== 6) return { ok: false, error: "targetHost is not a valid IPv6 address" }
    return { ok: true, value: inner }
  }
  if (net.isIP(raw) === 4 || net.isIP(raw) === 6) return { ok: true, value: raw }
  if (raw.includes(":")) return { ok: false, error: "targetHost contains an invalid colon address" }
  if (raw.length > 253) return { ok: false, error: "targetHost must be ≤253 characters" }
  const labels = raw.split(".")
  if (labels.some((label) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u.test(label))) {
    return { ok: false, error: "targetHost must be a valid IP or hostname without whitespace or parameters" }
  }
  return { ok: true, value: raw }
}

export function validateForwardTargetPort(value: unknown): ForwardParseResult<number> {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    return { ok: false, error: "targetPort must be an integer 1–65535" }
  }
  return { ok: true, value }
}

export function validateForwardLocalPortNumber(value: number): string | undefined {
  if (!Number.isInteger(value) || value < 1 || value > 65535) return "localPort must be an integer 1–65535"
  if (value === PORT_FORWARD_RESERVED_PORT) return `localPort ${PORT_FORWARD_RESERVED_PORT} is reserved by ctrl`
  return undefined
}

export type ForwardLocalPortSpec =
  | { kind: "keep" }
  | { kind: "auto" }
  | { kind: "port"; port: number }

export function parseForwardLocalPortSpec(value: unknown): ForwardParseResult<ForwardLocalPortSpec> {
  if (value === undefined) return { ok: true, value: { kind: "keep" } }
  if (value === null) return { ok: true, value: { kind: "auto" } }
  if (typeof value === "string") {
    const text = value.trim()
    if (text === "" || text.toLowerCase() === "auto") return { ok: true, value: { kind: "auto" } }
    if (!/^\d{1,5}$/u.test(text)) return { ok: false, error: "localPort must be auto or an integer 1–65535" }
    const port = Number.parseInt(text, 10)
    const problem = validateForwardLocalPortNumber(port)
    if (problem !== undefined) return { ok: false, error: problem }
    return { ok: true, value: { kind: "port", port } }
  }
  if (typeof value !== "number") return { ok: false, error: "localPort must be auto or an integer 1–65535" }
  const problem = validateForwardLocalPortNumber(value)
  if (problem !== undefined) return { ok: false, error: problem }
  return { ok: true, value: { kind: "port", port: value } }
}

export function validateForwardAutoStart(value: unknown): ForwardParseResult<boolean> {
  if (value === undefined) return { ok: true, value: false }
  if (typeof value !== "boolean") return { ok: false, error: "autoStart must be a boolean" }
  return { ok: true, value }
}

export function formatForwardTargetHost(host: string): string {
  return net.isIP(host) === 6 ? `[${host}]` : host
}

export function formatForwardListenAddress(localPort: number): string {
  return `127.0.0.1:${localPort}`
}

export function formatForwardTargetAddress(targetHost: string, targetPort: number): string {
  return `${formatForwardTargetHost(targetHost)}:${targetPort}`
}

function storedForward(raw: unknown): MachineForward | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.id !== "string" || raw.id.trim() === "" || raw.id.length > 128) return undefined
  if (typeof raw.localPort !== "number") return undefined
  if (validateForwardLocalPortNumber(raw.localPort) !== undefined) return undefined
  const host = validateForwardTargetHost(raw.targetHost)
  if (!host.ok) return undefined
  const targetPort = validateForwardTargetPort(raw.targetPort)
  if (!targetPort.ok) return undefined
  const label = validateForwardLabel(raw.label)
  if (!label.ok) return undefined
  return {
    id: raw.id.trim(),
    ...(label.value === undefined ? {} : { label: label.value }),
    localPort: raw.localPort,
    targetHost: host.value,
    targetPort: targetPort.value,
    autoStart: raw.autoStart === true,
  }
}

export function parseStoredForwards(raw: unknown): MachineForward[] {
  let source: unknown = raw
  if (typeof raw === "string") {
    if (raw.trim() === "") return []
    try {
      source = JSON.parse(raw) as unknown
    } catch {
      return []
    }
  }
  if (!Array.isArray(source)) return []
  const seenIds = new Set<string>()
  const seenPorts = new Set<number>()
  const out: MachineForward[] = []
  for (const entry of source) {
    const forward = storedForward(entry)
    if (forward === undefined) continue
    if (seenIds.has(forward.id) || seenPorts.has(forward.localPort)) continue
    seenIds.add(forward.id)
    seenPorts.add(forward.localPort)
    out.push(forward)
    if (out.length >= MACHINE_FORWARDS_MAX) break
  }
  return out
}
