import type { Flags } from "../flags.ts"

export class UsageError extends Error {}

export function word(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (trimmed === "") throw new UsageError(`${label} must not be empty`)
  return trimmed
}

function seqNumber(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new UsageError(`ctrl inbox cancel needs a number, got "${raw}"`)
  return Number.parseInt(raw, 10)
}

const LIST_MODES: readonly string[] = ["focus-ls", "mem-ls", "proposals-ls", "settings-ls", "auth-login", "auth-status", "triggers-ls"]

const TARGET_LABELS: Readonly<Record<string, string>> = {
  "focus-show": "a focus id",
  "focus-done": "a focus id",
  "focus-logs": "a focus id",
  "focus-reopen": "a focus id",
  "proposals-show": "a proposal id",
  "proposals-apply": "a proposal id",
  "proposals-discard": "a proposal id",
  "settings-get": "a setting key",
  "triggers-show": "a trigger id",
  "triggers-rm": "a trigger id",
  "triggers-pause": "a trigger id",
  "triggers-resume": "a trigger id",
  "triggers-run": "a trigger id",
  "triggers-runs": "a trigger id",
}

function isGroupedMode(mode: string): boolean {
  return LIST_MODES.includes(mode) || TARGET_LABELS[mode] !== undefined || mode === "mem-search" || mode === "settings-set"
}

export function checkClientArguments(flags: Flags, positional: readonly string[]): void {
  if (flags.purge) throw new UsageError("--purge is only for agent rm")
  if (flags.redirect && flags.mode !== "focus-amend" && flags.mode !== "focus-say") {
    throw new UsageError("--redirect is only for ctrl focus amend and ctrl focus say")
  }
  if (flags.yes) throw new UsageError("--yes is only for update")
  if (flags.force) throw new UsageError("--force is only for ctrl compaction")
  if (flags.tail !== undefined && flags.mode !== "log" && flags.mode !== "attach") {
    throw new UsageError("--tail is only for ctrl log and ctrl attach")
  }
  if (flags.lines !== undefined && flags.mode !== "jobs-show") throw new UsageError("--lines is only for ctrl jobs show")
  if (flags.followUp === true && flags.mode !== "jobs-steer") {
    throw new UsageError("--follow-up is only for ctrl jobs steer")
  }
  if (flags.days !== undefined && flags.mode !== "observe") throw new UsageError("--days is only for ctrl observe")
  if (flags.output !== undefined) throw new UsageError("--out is only for ctrl backup")
  if (flags.state !== undefined && flags.mode !== "jobs-ls" && flags.mode !== "focus-ls") {
    throw new UsageError("--state is only for ctrl jobs ls and ctrl focus ls")
  }
  if (flags.unread === true && flags.mode !== "focus-ls") {
    throw new UsageError("--unread is only for ctrl focus ls")
  }
  if (flags.all === true && flags.mode !== "focus-ack") {
    throw new UsageError("--all is only for ctrl focus ack")
  }
  if (flags.idempotencyKey !== undefined && flags.mode !== "say") {
    throw new UsageError("--idempotency-key is only for ctrl say")
  }
  if (flags.mode === "triggers-add" || flags.mode === "triggers-update") return checkTriggerWriteArguments(flags, positional)
  if (flags.mode === "focus-ack") {
    checkFocusAckArguments(flags, positional)
    return
  }
  if (isGroupedMode(flags.mode)) {
    checkGrouped(flags, positional)
    return
  }
  if (flags.mode === "focus-amend" || flags.mode === "focus-say" || flags.mode === "focus-drop") {
    checkFocusWriteArguments(flags, positional)
    return
  }
  if (flags.mode === "say") {
    const text = positional.join(" ").trim()
    if (text === "") throw new UsageError("ctrl say needs a message")
    flags.text = text
    return
  }
  if (flags.mode === "jobs-steer") {
    const id = positional[0]
    if (id === undefined) throw new UsageError("ctrl jobs steer needs a job id")
    const text = positional.slice(1).join(" ").trim()
    if (text === "") throw new UsageError("ctrl jobs steer needs a non-empty text")
    flags.id = word(id, "job id")
    flags.text = text
    return
  }
  if (flags.mode === "inbox") {
    const sub = positional[0]
    if (sub === undefined) return
    if (sub !== "cancel") throw new UsageError(`unknown inbox subcommand: ${sub}`)
    const raw = positional[1]
    if (raw === undefined) throw new UsageError("ctrl inbox cancel needs a seq")
    if (positional.length > 2) throw new UsageError(`unexpected argument: ${positional[2]}`)
    flags.inboxSeq = seqNumber(raw)
    return
  }
  if (flags.mode === "jobs-show" || flags.mode === "jobs-stop") {
    const sub = flags.mode.slice("jobs-".length)
    const id = positional[0]
    if (id === undefined) throw new UsageError(`ctrl jobs ${sub} needs a job id`)
    if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`)
    flags.id = word(id, "job id")
    return
  }
  if (positional.length > 0) throw new UsageError(`unexpected argument: ${positional[0]}`)
}

function checkFocusAckArguments(flags: Flags, positional: readonly string[]): void {
  const id = positional[0]
  if (flags.all === true) {
    if (id !== undefined) throw new UsageError(`unexpected argument: ${id}`)
    return
  }
  if (id === undefined) throw new UsageError("ctrl focus ack needs a focus id or --all")
  if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`)
  flags.id = word(id, "focus id")
}

function checkGrouped(flags: Flags, positional: readonly string[]): void {
  if (LIST_MODES.includes(flags.mode)) {
    if (positional.length > 0) throw new UsageError(`unexpected argument: ${positional[0]}`)
    return
  }
  if (flags.mode === "mem-search") {
    const query = positional.join(" ").trim()
    if (query === "") throw new UsageError("ctrl mem search needs a query")
    flags.query = query
    return
  }
  if (flags.mode === "settings-set") {
    if (positional.length < 2) throw new UsageError("ctrl settings set needs a key and a value")
    if (positional.length > 2) throw new UsageError(`unexpected argument: ${positional[2]}`)
    flags.key = word(positional[0] ?? "", "setting key")
    flags.value = word(positional[1] ?? "", "setting value")
    return
  }
  const mode = flags.mode
  const label = TARGET_LABELS[mode] ?? "an id"
  const command = `${mode.split("-")[0]} ${mode.split("-")[1]}`
  const id = positional[0]
  if (id === undefined) throw new UsageError(`ctrl ${command} needs ${label}`)
  if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`)
  if (mode === "settings-get") flags.key = word(id, "setting key")
  else flags.id = word(id, "id")
}

function checkFocusWriteArguments(flags: Flags, positional: readonly string[]): void {
  const sub = flags.mode.split("-")[1] ?? ""
  const id = positional[0]
  if (id === undefined) throw new UsageError(`ctrl focus ${sub} needs a focus id`)
  const text = positional.slice(1).join(" ").trim()
  if (text === "") {
    const what = flags.mode === "focus-drop" ? "a non-empty reason" : "a non-empty text"
    throw new UsageError(`ctrl focus ${sub} needs ${what}`)
  }
  flags.id = word(id, "focus id")
  flags.text = text
}

interface TriggerOptionContext {
  take: () => string
}

const TRIGGER_KINDS = ["cron", "every", "once"] as const

const TRIGGER_OVERLAPS = ["skip", "allow"] as const

const TRIGGER_CATCH_UPS = ["skip", "once_within"] as const

const TRIGGER_GRACE_MAX_MS = 7 * 24 * 60 * 60 * 1000

export function triggerValueOptions(flags: Flags): Record<string, (ctx: TriggerOptionContext) => void> {
  return {
    "--name": ({ take }) => {
      triggerOnly(flags, "--name")
      flags.name = word(take(), "--name")
    },
    "--kind": ({ take }) => {
      triggerOnly(flags, "--kind")
      flags.kind = choiceFlag(take(), "--kind", TRIGGER_KINDS)
    },
    "--expr": ({ take }) => {
      triggerOnly(flags, "--expr")
      flags.expr = word(take(), "--expr")
    },
    "--timezone": ({ take }) => {
      triggerOnly(flags, "--timezone")
      flags.timezone = word(take(), "--timezone")
    },
    "--title": ({ take }) => {
      triggerOnly(flags, "--title")
      flags.title = word(take(), "--title")
    },
    "--goal": ({ take }) => {
      triggerOnly(flags, "--goal")
      flags.goal = word(take(), "--goal")
    },
    "--stages": ({ take }) => {
      triggerOnly(flags, "--stages")
      flags.stages = [...(flags.stages ?? []), ...stageValues(take(), "--stages")]
    },
    "--stage": ({ take }) => {
      triggerOnly(flags, "--stage")
      flags.stages = [...(flags.stages ?? []), ...stageValues(take(), "--stage")]
    },
    "--role": ({ take }) => {
      triggerOnly(flags, "--role")
      flags.role = word(take(), "--role")
    },
    "--repo": ({ take }) => {
      triggerOnly(flags, "--repo")
      flags.repo = word(take(), "--repo")
    },
    "--cwd": ({ take }) => {
      triggerOnly(flags, "--cwd")
      flags.cwd = word(take(), "--cwd")
    },
    "--token-budget": ({ take }) => {
      triggerOnly(flags, "--token-budget")
      flags.tokenBudget = positiveIntegerFlag(take(), "--token-budget")
    },
    "--max-steps": ({ take }) => {
      triggerOnly(flags, "--max-steps")
      flags.maxSteps = positiveIntegerFlag(take(), "--max-steps")
    },
    "--overlap": ({ take }) => {
      triggerOnly(flags, "--overlap")
      flags.overlap = choiceFlag(take(), "--overlap", TRIGGER_OVERLAPS)
    },
    "--catch-up": ({ take }) => {
      triggerOnly(flags, "--catch-up")
      flags.catchUp = choiceFlag(take(), "--catch-up", TRIGGER_CATCH_UPS)
    },
    "--grace-ms": ({ take }) => {
      triggerOnly(flags, "--grace-ms")
      flags.graceMs = positiveIntegerFlag(take(), "--grace-ms", TRIGGER_GRACE_MAX_MS)
    },
    "--max-runs-per-day": ({ take }) => {
      triggerOnly(flags, "--max-runs-per-day")
      flags.maxRunsPerDay = positiveIntegerFlag(take(), "--max-runs-per-day")
    },
  }
}

export function triggerFlagOptions(flags: Flags): Record<string, () => void> {
  return {
    "--notify": () => {
      setTriggerToggle(flags, "notifyFailures", true, "--notify", "--no-notify")
    },
    "--no-notify": () => {
      setTriggerToggle(flags, "notifyFailures", false, "--notify", "--no-notify")
    },
    "--enable": () => {
      setTriggerToggle(flags, "enabled", true, "--enable", "--disable")
    },
    "--disable": () => {
      setTriggerToggle(flags, "enabled", false, "--enable", "--disable")
    },
  }
}

function triggerOnly(flags: Flags, label: string): void {
  if (flags.mode !== "triggers-add" && flags.mode !== "triggers-update") {
    throw new UsageError(`${label} is only for ctrl triggers add and update`)
  }
}

function setTriggerToggle(
  flags: Flags,
  field: "notifyFailures" | "enabled",
  value: boolean,
  positive: string,
  negative: string,
): void {
  triggerOnly(flags, value ? positive : negative)
  const current = flags[field]
  if (current !== undefined && current !== value) throw new UsageError(`cannot combine ${positive} and ${negative}`)
  flags[field] = value
}

function choiceFlag<T extends string>(raw: string, label: string, choices: readonly T[]): T {
  const value = raw.trim().toLowerCase()
  if (!(choices as readonly string[]).includes(value)) {
    throw new UsageError(`${label} must be one of ${choices.join(", ")}, got "${raw}"`)
  }
  return value as T
}

function positiveIntegerFlag(raw: string, label: string, max = Number.MAX_SAFE_INTEGER): number {
  const text = raw.trim()
  if (!/^\d+$/.test(text)) throw new UsageError(`${label} must be a positive integer, got "${raw}"`)
  const value = Number.parseInt(text, 10)
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new UsageError(`${label} must be between 1 and ${max}, got ${raw}`)
  }
  return value
}

function stageValues(raw: string, label: string): string[] {
  const stages = raw
    .split(",")
    .map((stage) => stage.trim())
    .filter((stage) => stage !== "")
  if (stages.length === 0) throw new UsageError(`${label} must not be empty`)
  return stages
}

function checkTriggerWriteArguments(flags: Flags, positional: readonly string[]): void {
  if (flags.mode === "triggers-add") {
    if (positional.length > 0) throw new UsageError(`unexpected argument: ${positional[0]}`)
    requireTriggerAddFields(flags)
    checkTriggerStages(flags, "ctrl triggers add")
    return
  }
  const id = positional[0]
  if (id === undefined) throw new UsageError("ctrl triggers update needs a trigger id")
  if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`)
  flags.id = word(id, "trigger id")
  if (!hasTriggerField(flags)) throw new UsageError("ctrl triggers update needs at least one field to change")
  checkTriggerStages(flags, "ctrl triggers update")
}

function requireTriggerAddFields(flags: Flags): void {
  const missing: string[] = []
  if (flags.name === undefined) missing.push("--name")
  if (flags.kind === undefined) missing.push("--kind")
  if (flags.expr === undefined) missing.push("--expr")
  if (flags.title === undefined) missing.push("--title")
  if (flags.goal === undefined) missing.push("--goal")
  if (flags.stages === undefined || flags.stages.length === 0) missing.push("--stages")
  if (missing.length > 0) throw new UsageError(`ctrl triggers add needs ${missing.join(", ")}`)
}

function checkTriggerStages(flags: Flags, command: string): void {
  if (flags.stages === undefined) return
  if (flags.stages.length < 2 || flags.stages.length > 6) {
    throw new UsageError(`${command} --stages needs 2-6 comma-separated stages, got ${flags.stages.length}`)
  }
}

function hasTriggerField(flags: Flags): boolean {
  const values: readonly unknown[] = [
    flags.name,
    flags.kind,
    flags.expr,
    flags.timezone,
    flags.title,
    flags.goal,
    flags.stages,
    flags.role,
    flags.repo,
    flags.cwd,
    flags.tokenBudget,
    flags.maxSteps,
    flags.overlap,
    flags.catchUp,
    flags.graceMs,
    flags.maxRunsPerDay,
    flags.notifyFailures,
    flags.enabled,
  ]
  return values.some((value) => value !== undefined)
}
