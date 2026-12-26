import { DEFAULT_PORT } from "../server/server.ts"
import { AGENT_COMMANDS_DOC, COMPACTION_DOC, SERVE_OPTIONS_DOC } from "./usage-serve.ts"

export const USAGE = `ctrl — one named agent, one log, one workspace.

Usage:
  ctrl [serve] [options]
  ctrl status [--json]
  ctrl log [--tail <n>] [--json]
  ctrl attach [--tail <n>] [--json]
  ctrl observe [--days <n>] [--json]
  ctrl say <text> [--idempotency-key <key>] [--json]
  ctrl abort [--json]
  ctrl inbox [--json]
  ctrl inbox cancel <seq> [--json]
  ctrl counts [--json]
  ctrl jobs ls [--state <state>] [--json]
  ctrl jobs show <id> [--lines <n>] [--json]
  ctrl jobs stop <id> [--json]
  ctrl jobs steer <id> <text> [--follow-up] [--json]
  ctrl focus ls [--state <state>] [--unread] [--json]
  ctrl focus show <id> [--json]
  ctrl focus done <id> [--json]
  ctrl focus amend <id> [--redirect] <text> [--json]
  ctrl focus say <id> <text> [--redirect] [--json]
  ctrl focus logs <id> [--json]
  ctrl focus drop <id> <reason> [--json]
  ctrl focus reopen <id> [--json]
  ctrl focus ack <id> [--json]
  ctrl focus ack --all [--json]
  ctrl mem search <query> [--json]
  ctrl mem ls [--json]
  ctrl proposals ls [--json]
  ctrl proposals show <id> [--json]
  ctrl proposals apply <id> [--json]
  ctrl proposals discard <id> [--json]
  ctrl settings ls [--json]
  ctrl settings get <key> [--json]
  ctrl settings set <key> <value> [--json]
  ctrl triggers ls [--json]
  ctrl triggers show <id> [--json]
  ctrl triggers add --name <name> --kind <cron|every|once> --expr <expr> --title <title> --goal <goal> --stages "a,b" [options] [--json]
  ctrl triggers update <id> [options] [--json]
  ctrl triggers rm <id> [--json]
  ctrl triggers pause <id> [--json]
  ctrl triggers resume <id> [--json]
  ctrl triggers run <id> [--json]
  ctrl triggers runs <id> [--json]
  ctrl doctor [--json]
  ctrl auth login [--json]
  ctrl auth status [--json]
  ctrl agent list [--root <dir>] [--json]
  ctrl agent new <name> [--model <id>] [--root <dir>] [--json]
  ctrl agent rm <name> [--root <dir>] [--purge]
  ctrl compaction [--force] [--json] [--agent <name>] [--root <dir>]
  ctrl backup [--out <file>] [--json] [--agent <name>] [--root <dir>]
  ctrl restore <archive> [--force] [--json] [--agent <name>] [--root <dir>]
  ctrl data status [--json] [--root <dir>]
  ctrl data migrate [--dry-run] [--json] [--root <dir>]
  ctrl update [--yes] [--json]
  ctrl --help | --version

Server commands — they talk HTTP to a ctrl that is already running:
  status             model, turn state, open focus and running jobs in one breath
  log                the conversation tail, one line per event (--tail <n>, default 20)
  attach             follow the event stream and print what lands; Ctrl-C ends it
                     (--tail <n> prints the last n events first, --json writes one
                     JSON object per line, exit 1 when the stream cannot be opened)
  observe            the observe readout as one summary — verdict, cost, workers,
                     scheduler, memory, latency, disk and anomalies (--days <n> sets
                     the window the readout covers, default 14, at most 90; exit 1
                     when the verdict says fail)
  say <text>         hand the agent a message, the same queue the composer fills
                     (--idempotency-key <key> makes a resend land on the same seq)
  abort              stop the turn that is running now; messages queued behind it stay
  inbox              what still waits to be consumed (seq, time, text)
  inbox cancel <seq> drop one message that has not been consumed yet
  counts             focus, workers, open changes and memories, as the panel's rail shows them

Jobs commands:
  ls                 every job with its state, elapsed time and task (--state filters one)
  show <id>          one job plus the tail of its output (--lines <n>, default 40)
  stop <id>          stop a queued or running job
  steer <id> <text>  add an instruction to a running worker (--follow-up waits for its
                     current run to end; without it the instruction cuts into the run)

Focus commands:
  ls                 every open focus item, id and state first (--state filters one state;
                     --unread lists only delivered items no one has acknowledged yet)
  show <id>          one focus item with what blocks it, its jobs and its delivery ledger
  done <id>          mark a focus item done, the same DELETE the panel sends
  amend <id> <text>  add a requirement to a focus item, or overturn it with --redirect;
                     the same POST the panel's 补充需求 sends
  say <id> <text>    send a message straight to the focus actor, or overturn it with
                     --redirect (--json prints the ack and item)
  logs <id>          the actor state and persisted message stream of one focus
  drop <id> <reason> drop a focus item with the reason that settles it
  reopen <id>        reopen a settled focus item so it can run again
  ack <id>           mark one delivered focus item as read
  ack --all          mark every unread delivery as read

Memory commands:
  search <query>     what the agent remembers about a phrase, newest hit first
  ls                 the newest memories with their id, kind, state and text

Proposal commands:
  ls                 every self-edit proposal with its state and diffstat
  show <id>          one proposal, its metadata and its diff
  apply <id>         merge the proposal; ctrl restarts itself afterwards
  discard <id>       throw the proposal away without touching the branch

Settings commands:
  ls                 every setting with its current value, marked when it was set
  get <key>          one setting with its fallback, range or options
  set <key> <value>  write one setting; integer settings go out as JSON numbers

Trigger commands:
  ls                 every trigger with name, kind and expr, timezone, next run, last
                     status, enabled state and id (--json prints the response unchanged)
  show <id>          one trigger's schedule, template, policy, usage and recent runs
  add                create a trigger from flags; --name, --kind, --expr, --title,
                     --goal and --stages are required
  update <id>        PATCH only the fields whose flags are given
  rm <id>            delete a trigger and its run history; created focus items stay
  pause <id>         disable the trigger without clearing its next run time
  resume <id>        re-enable the trigger and recompute the next run
  run <id>           run the trigger now; prints outcome, focus or skip reason
  runs <id>          recent run history for one trigger

  Trigger flags (add/update):
    --name <name>    display name (1-120 characters)
    --kind <kind>    cron, every or once
    --expr <expr>    cron expression, "every N s|m|h|d", or once ISO/local datetime
    --timezone <tz>  IANA timezone; omitted inherits the server setting
    --title <text>   Focus title for created runs
    --goal <text>    Focus goal for created runs
    --stages "a,b"   comma-separated stage names (2-6; --stage may be repeated)
    --role <ref>     role reference for created Focus actors
    --repo <path>    repository for created Focus actors
    --cwd <path>     working directory for created Focus actors
    --token-budget <n>   positive token budget per run
    --max-steps <n>      positive step limit per run
    --overlap <mode>     skip or allow a run while a Focus is still live
    --catch-up <mode>    skip or once_within missed slots
    --grace-ms <n>       catch-up grace window, 1..604800000 ms
    --max-runs-per-day <n>  positive daily created-run limit
    --notify / --no-notify  notify on failures (default on)
    --enable / --disable    enabled state (default on)

  Examples:
    ctrl triggers add --name daily --kind cron --expr "0 9 * * *" --timezone Asia/Shanghai \\
      --title "Daily check" --goal "Check open items and summarize" --stages "check,report"
    ctrl triggers add --name heartbeat --kind every --expr "every 30m" \\
      --title "Pulse" --goal "Review progress" --stages "review,update"
    ctrl triggers update trg-123 --expr "*/15 * * * *" --timezone UTC --disable
    ctrl triggers run trg-123
    ctrl triggers runs trg-123 --json

Backup commands:
  backup             pack agent.json, sessions/, memory.db, store.sqlite, media/
                     and config.json into <root>/backups/<agent>-<stamp>.tar.gz;
                     sqlite files are snapshotted with VACUUM INTO, durable/ stays out
  restore <archive>  put an archive's contents back as the agent home after the
                     events parse and every database passes integrity_check; it
                     refuses while a writer holds the home, and replaces a home
                     that is not empty only with --force

Data commands:
  status             show the resolved data root, layout directories and which ones
                     must persist across a single volume mount (cache/tmp rebuildable)
  migrate            move legacy media-thumbs into cache/ and legacy focus daemon logs
                     into logs/ (idempotent, refuses while a server holds an agent lock;
                     --dry-run prints the plan without touching files)

Doctor command:
  doctor             the read-only diagnostic snapshot: workers, flakes, prompt
                     cache, git hygiene, loop lag, slow ops and event reads

Auth command:
  login              print a one-time pairing link, wait for a signed-in browser to
                     approve it, then write the long-term token to <data root>/auth-token
                     (default ~/.ctrl/auth-token)
  status             whether this server wants a token, and whether this one
                     is accepted (exit 1 when it is required and this one is not)

Where the server commands point:
  --host <addr>      the server to talk to (default $CTRL_HOST, else 127.0.0.1)
  --port <n>         its port (default $CTRL_PORT, else ${DEFAULT_PORT})
  CTRL_TOKEN         bearer token; failing that <data root>/auth-token（默认 ~/.ctrl/auth-token，
                     兼容 ~/.ctrl/token）; with neither the request goes out anonymous
  --json             print the endpoint's response unchanged, instead of a summary

${SERVE_OPTIONS_DOC}${AGENT_COMMANDS_DOC}${COMPACTION_DOC}`
