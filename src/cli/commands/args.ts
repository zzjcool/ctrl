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

const LIST_MODES: readonly string[] = ["focus-ls", "mem-ls", "proposals-ls", "settings-ls", "auth-login", "auth-status"]

const TARGET_LABELS: Readonly<Record<string, string>> = {
  "focus-show": "a focus id",
  "focus-done": "a focus id",
  "focus-logs": "a focus id",
  "focus-reopen": "a focus id",
  "proposals-show": "a proposal id",
  "proposals-apply": "a proposal id",
  "proposals-discard": "a proposal id",
  "settings-get": "a setting key",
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
