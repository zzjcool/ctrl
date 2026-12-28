import type { JsonSchema } from "../engine/types.ts"

export const FOCUS_OPEN_MACHINE_PROPERTIES: Record<string, JsonSchema> = {
  machine: {
    type: "string",
    description: "Optional machine id or exact name (or local). With a role it must be one of the role's available machines; omitted defaults to local. Legacy machinePolicy-only roles keep their default machine. The chosen machine is fixed for the Focus lifecycle.",
  },
  cwd: {
    type: "string",
    description: "Optional working directory within the selected machine's allowed roots: absolute for local, remote roots for SSH machines. Omitted uses role workdir when inside allowed roots, then machine defaultRoot. Later lifecycle updates must stay inside the same machine roots.",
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
