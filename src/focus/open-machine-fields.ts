import type { JsonSchema } from "../engine/types.ts"

export const FOCUS_OPEN_MACHINE_PROPERTIES: Record<string, JsonSchema> = {
  machine: {
    type: "string",
    description: "Optional machine id or exact name (or local). Remote focus requires a role with machinePolicy allowing the machine and a trusted host key; omitted uses the role default machine, then local.",
  },
  cwd: {
    type: "string",
    description: "Optional working directory (absolute on the bound machine). For remote machines it must exist inside the machine roots; omitted uses the role workdir or machine defaultRoot.",
  },
}

function readOptionalText(item: Record<string, unknown>, key: string): { value?: string; error?: string } {
  const raw = item[key]
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "string") return { error: `${key} must be a string` }
  const value = raw.trim()
  if (value === "") return { error: `${key} must be a non-empty string` }
  return { value }
}

export function parseOpenMachineFields(
  item: Record<string, unknown>,
): { ok: true; fields: { machine?: string; cwd?: string } } | { ok: false; error: string } {
  const machine = readOptionalText(item, "machine")
  if (machine.error !== undefined) return { ok: false, error: machine.error }
  const cwd = readOptionalText(item, "cwd")
  if (cwd.error !== undefined) return { ok: false, error: cwd.error }
  return {
    ok: true,
    fields: {
      ...(machine.value === undefined ? {} : { machine: machine.value }),
      ...(cwd.value === undefined ? {} : { cwd: cwd.value }),
    },
  }
}
